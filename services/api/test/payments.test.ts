import { describe, expect, it } from 'vitest';
import type { MockESignature } from '../src/adapters/esign.js';
import type { MockPaymentProvider } from '../src/adapters/payments.js';
import { cashflowDaily, runSupplierPayments } from '../src/jobs/handlers.js';
import { addDays } from '../src/lib/dates.js';
import { makeEgyptianIban } from '../src/lib/iban.js';
import { byInternalId, cust, payOutBatch, setup, signMandate, signOffer, staff, StubForecast, TODAY } from './helpers.js';

const SUPPLIER = { taxRegistrationNo: '400000001', legalName: 'Packaging Supplies (demo)', iban: makeEgyptianIban('0003000100000000123456789'), accountName: 'Packaging Supplies' };
const OWNER = (smeId: string) => cust(smeId);                                   // owner@sme.test, the maker below
const CFO = (smeId: string) => cust(smeId, 'cfo@sme', 'signatory');
const CEO = (smeId: string) => cust(smeId, 'ceo@sme', 'owner');
type Ctx = Awaited<ReturnType<typeof setup>>;
const sent = (deps: Ctx['deps']) => (deps.sms as unknown as { sent: { to: string; text: string }[] }).sent;

async function withSupplier(ctx: Ctx, mandate = true) {
  const { app, deps, smeId } = ctx;
  await deps.store.companyUsers.put({ id: deps.store.newId(), smeId, subject: 'owner@sme.test', phone: '+201001234567', fullName: 'Owner', role: 'owner', status: 'active', createdAt: TODAY, updatedAt: TODAY });
  if (mandate) await signMandate(app, deps, smeId, 500_000);
  const s = (await app.inject({ method: 'POST', url: `/smes/${smeId}/suppliers`, headers: OWNER(smeId), payload: SUPPLIER })).json();
  return s;
}
const pay = (ctx: Ctx, payload: Record<string, unknown>) => ctx.app.inject({ method: 'POST', url: `/smes/${ctx.smeId}/supplier-payments`, headers: OWNER(ctx.smeId), payload });
const approve = (ctx: Ctx, id: string, h: Record<string, string>) => ctx.app.inject({ method: 'POST', url: `/supplier-payments/${id}/approve`, headers: h });

describe('debit mandate', () => {
  it('is needed for own-funds payments, is e-signed, and caps what can be paid in a day', async () => {
    const ctx = await setup();
    const { app, deps, smeId } = ctx;
    const s = await withSupplier(ctx, false);
    expect(s.account).not.toContain(SUPPLIER.iban.slice(4, 20));                // IBANs are masked in responses
    expect((await pay(ctx, { supplierId: s.id, amount: 10_000, scheduledFor: TODAY, mode: 'own_funds' })).json().message).toContain('debit mandate');

    // A viewer cannot sign; a wrong code fails; the right one activates it at the bank.
    expect((await app.inject({ method: 'POST', url: `/smes/${smeId}/payment-mandate/start`, headers: cust(smeId, 'v@sme', 'viewer'), payload: { dailyLimit: 1_000 } })).statusCode).toBe(403);
    const start = (await app.inject({ method: 'POST', url: `/smes/${smeId}/payment-mandate/start`, headers: OWNER(smeId), payload: { dailyLimit: 300_000 } })).json();
    expect(start.text.termsAr).toHaveLength(3);
    const code = (deps.esign as MockESignature).lastCode!;
    const wrong = await app.inject({ method: 'POST', url: `/smes/${smeId}/payment-mandate/sign`, headers: OWNER(smeId), payload: { mandateId: start.mandateId, code: code === '111111' ? '222222' : '111111' } });
    expect(wrong.json().error).toBe('wrong_code');
    const signed = (await app.inject({ method: 'POST', url: `/smes/${smeId}/payment-mandate/sign`, headers: OWNER(smeId), payload: { mandateId: start.mandateId, code } })).json();
    expect(signed).toMatchObject({ status: 'active', dailyLimit: 300_000 });
    expect([...(deps.payments as MockPaymentProvider).mandates.values()]).toEqual(['active']);

    expect((await pay(ctx, { supplierId: s.id, amount: 200_000, scheduledFor: TODAY, mode: 'own_funds' })).statusCode).toBe(201);
    const over = await pay(ctx, { supplierId: s.id, amount: 150_000, scheduledFor: TODAY, mode: 'own_funds' });
    expect(over.json().message).toContain('daily limit');
    expect((await pay(ctx, { supplierId: s.id, amount: 150_000, scheduledFor: addDays(TODAY, 1), mode: 'own_funds' })).statusCode).toBe(201);
  });

  it('sends approved payments back for approval when the mandate is revoked', async () => {
    const ctx = await setup();
    const s = await withSupplier(ctx);
    const { payment } = (await pay(ctx, { supplierId: s.id, amount: 5_000, scheduledFor: addDays(TODAY, 3), mode: 'own_funds' })).json();
    expect((await approve(ctx, payment.id, CFO(ctx.smeId))).json().status).toBe('approved');
    const r = (await ctx.app.inject({ method: 'POST', url: `/smes/${ctx.smeId}/payment-mandate/revoke`, headers: OWNER(ctx.smeId) })).json();
    expect(r.paymentsBackToApproval).toBe(1);
    expect((await ctx.deps.store.supplierPayments.get(payment.id))!).toMatchObject({ status: 'pending_approval', approvals: [] });
    expect((await ctx.app.inject({ method: 'GET', url: `/smes/${ctx.smeId}/payment-mandate`, headers: OWNER(ctx.smeId) })).json().mandate).toBeNull();
  });
});

describe('supplier payments', () => {
  it('never lets the maker approve, waits for the payment date, and follows it until paid', async () => {
    const ctx = await setup();
    const { deps, smeId, clock } = ctx;
    const s = await withSupplier(ctx);
    const inv = await byInternalId(deps, smeId, 'SUP-2026-501');
    const day = addDays(TODAY, 2);
    const { payment } = (await pay(ctx, { supplierId: s.id, amount: 250_000, scheduledFor: day, mode: 'own_funds', etaInvoiceUuid: inv.etaUuid })).json();
    expect(payment.reference).toMatch(/^SP-[0-9A-F]{8}$/);
    expect((await approve(ctx, payment.id, OWNER(smeId))).json().error).toBe('four_eyes');
    await approve(ctx, payment.id, CFO(smeId));
    expect((await approve(ctx, payment.id, CEO(smeId))).json().status).toBe('approved');   // two approvers at EGP 100k and above
    expect(await runSupplierPayments(deps)).toEqual({ submitted: 0, paid: 0, failed: 0 });  // not yet its date

    clock.today = day;
    expect(await runSupplierPayments(deps)).toMatchObject({ submitted: 1 });
    const mock = deps.payments as MockPaymentProvider;
    expect(mock.submitted[0]).toMatchObject({ reference: payment.reference, debit: { kind: 'sme_account', smeId }, amountPiastres: 250_000 * 100, executionDate: day });

    const p = (await deps.store.supplierPayments.get(payment.id))!;
    mock.settle(p.providerRef!);
    expect(await runSupplierPayments(deps)).toMatchObject({ paid: 1 });
    expect((await deps.store.invoices.get(inv.id))!.paidAt).toBe(day);                 // the whole invoice is covered
    expect(sent(deps).at(-1)!.text).toContain('was paid');
    const listed = (await ctx.app.inject({ method: 'GET', url: `/smes/${smeId}/supplier-payments?status=paid`, headers: cust(smeId, 'v@sme', 'viewer') })).json();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ supplierName: SUPPLIER.legalName, paidAt: day });
    expect(JSON.stringify(listed)).not.toContain(SUPPLIER.iban);
  });

  it('reports a payment the bank fails', async () => {
    const ctx = await setup();
    const s = await withSupplier(ctx);
    const { payment } = (await pay(ctx, { supplierId: s.id, amount: 5_000, scheduledFor: TODAY, mode: 'own_funds' })).json();
    expect((await approve(ctx, payment.id, CFO(ctx.smeId))).json().status).toBe('submitted');
    (ctx.deps.payments as MockPaymentProvider).fail((await ctx.deps.store.supplierPayments.get(payment.id))!.providerRef!);
    expect(await runSupplierPayments(ctx.deps)).toMatchObject({ failed: 1 });
    expect(sent(ctx.deps).at(-1)!.text).toContain('failed');
  });

  it('shows payables with what is scheduled, and refuses paying more than is left', async () => {
    const ctx = await setup();
    const s = await withSupplier(ctx);
    const inv = await byInternalId(ctx.deps, ctx.smeId, 'SUP-2026-501');
    await pay(ctx, { supplierId: s.id, amount: 100_000, scheduledFor: TODAY, mode: 'own_funds', etaInvoiceUuid: inv.etaUuid });
    const payables = (await ctx.app.inject({ method: 'GET', url: `/smes/${ctx.smeId}/payables`, headers: OWNER(ctx.smeId) })).json();
    expect(payables.find((p: { etaUuid: string }) => p.etaUuid === inv.etaUuid)).toMatchObject({ net: 250_000, scheduled: 100_000, open: 150_000, supplierId: s.id, supplierPayable: true });
    const over = await pay(ctx, { supplierId: s.id, amount: 160_000, scheduledFor: TODAY, mode: 'own_funds', etaInvoiceUuid: inv.etaUuid });
    expect(over.json().message).toContain('More than is left');
  });

  it('lets the SME cancel before sending, and keeps supplier finance off until Release 3', async () => {
    const ctx = await setup();
    const s = await withSupplier(ctx);
    const { payment } = (await pay(ctx, { supplierId: s.id, amount: 5_000, scheduledFor: addDays(TODAY, 1), mode: 'own_funds' })).json();
    const del = await ctx.app.inject({ method: 'DELETE', url: `/smes/${ctx.smeId}/suppliers/${s.id}`, headers: OWNER(ctx.smeId) });
    expect(del.statusCode).toBe(409);
    const c = await ctx.app.inject({ method: 'POST', url: `/smes/${ctx.smeId}/supplier-payments/${payment.id}/cancel`, headers: OWNER(ctx.smeId), payload: { reason: 'Paid by cheque' } });
    expect(c.json().status).toBe('cancelled');
    expect((await approve(ctx, payment.id, CFO(ctx.smeId))).statusCode).toBe(409);
    expect((await ctx.app.inject({ method: 'DELETE', url: `/smes/${ctx.smeId}/suppliers/${s.id}`, headers: OWNER(ctx.smeId) })).statusCode).toBe(200);
    const fin = await pay(ctx, { supplierId: s.id, amount: 5_000, scheduledFor: TODAY, mode: 'supplier_finance', etaInvoiceUuid: 'x', repaymentDate: addDays(TODAY, 60) });
    expect(fin.statusCode).toBe(404);                                                   // removed supplier
  });
});

describe('supplier account changes', () => {
  it('need a second company user, and reset approvals already given', async () => {
    const ctx = await setup();
    const { app, smeId } = ctx;
    const s = await withSupplier(ctx);
    const { payment } = (await pay(ctx, { supplierId: s.id, amount: 5_000, scheduledFor: addDays(TODAY, 3), mode: 'own_funds' })).json();
    await approve(ctx, payment.id, CFO(smeId));
    const newIban = makeEgyptianIban('0003000100000000987654321');
    const req = await app.inject({ method: 'PUT', url: `/smes/${smeId}/suppliers/${s.id}/account`, headers: OWNER(smeId), payload: { iban: newIban, accountName: 'Packaging Supplies' } });
    expect(req.json().pendingChange.verification).toBe('verified');
    expect(req.body).not.toContain(newIban);
    expect(sent(ctx.deps).at(-1)!.text).toContain('new bank account');
    // Payments to this supplier wait until the change is decided.
    const { payment: p2 } = (await pay(ctx, { supplierId: s.id, amount: 1_000, scheduledFor: TODAY, mode: 'own_funds' })).json();
    expect((await approve(ctx, p2.id, CFO(smeId))).statusCode).toBe(409);

    const self = await app.inject({ method: 'POST', url: `/smes/${smeId}/suppliers/${s.id}/account/decide`, headers: OWNER(smeId), payload: { approve: true } });
    expect(self.json().error).toBe('four_eyes');
    const ok = await app.inject({ method: 'POST', url: `/smes/${smeId}/suppliers/${s.id}/account/decide`, headers: cust(smeId, 'fm@sme', 'finance_manager'), payload: { approve: true } });
    expect(ok.json().paymentsBackToApproval).toBe(2);
    expect((await ctx.deps.store.suppliers.get(s.id))!.iban).toBe(newIban);
    expect((await ctx.deps.store.supplierPayments.get(payment.id))!.approvals).toEqual([]);
  });
});

describe('screening review', () => {
  it('holds a supplier with a screening hit until two compliance officers decide', async () => {
    const ctx = await setup();
    const { app, deps, smeId } = ctx;
    await withSupplier(ctx);
    const s = (await app.inject({ method: 'POST', url: `/smes/${smeId}/suppliers`, headers: OWNER(smeId),
      payload: { ...SUPPLIER, taxRegistrationNo: '499999999', legalName: 'Sanctioned-name Trading' } })).json();
    expect(s).toMatchObject({ screening: 'hit', status: 'screening_review', payable: false });
    expect((await pay(ctx, { supplierId: s.id, amount: 1_000, scheduledFor: TODAY, mode: 'own_funds' })).json().message).toContain('referred to compliance');

    const queue = (await app.inject({ method: 'GET', url: '/compliance/screening', headers: staff('c1@tadfuq.test', 'compliance') })).json();
    expect(queue.map((q: { id: string }) => q.id)).toEqual([s.id]);
    expect((await app.inject({ method: 'GET', url: '/compliance/screening', headers: staff('f@tadfuq.test', 'finance') })).statusCode).toBe(403);
    const prop = (await app.inject({ method: 'POST', url: `/compliance/suppliers/${s.id}/screening`, headers: staff('c1@tadfuq.test', 'compliance'),
      payload: { decision: 'clear', note: 'Name match only; different tax number and address' } })).json();
    expect((await app.inject({ method: 'POST', url: `/approvals/${prop.id}/decide`, headers: staff('c1@tadfuq.test', 'compliance'), payload: { decision: 'approve' } })).json().error).toBe('four_eyes');
    expect((await app.inject({ method: 'POST', url: `/approvals/${prop.id}/decide`, headers: staff('c2@tadfuq.test', 'compliance'), payload: { decision: 'approve' } })).statusCode).toBe(200);
    expect((await deps.store.suppliers.get(s.id))!).toMatchObject({ status: 'active', screening: 'clear' });
    expect((await pay(ctx, { supplierId: s.id, amount: 1_000, scheduledFor: TODAY, mode: 'own_funds' })).statusCode).toBe(201);
  });
});

describe('cash flow in the portal', () => {
  const settings = { openingBalance: 150_000, balanceAsOf: TODAY, minBuffer: 50_000, recurringOutflows: [{ name: 'Salaries', amount: 180_000, day_of_month: 25 }] };

  it('saves the inputs, runs from them, stores the result and shows it', async () => {
    const ctx = await setup();
    const { app, deps, smeId } = ctx;
    expect((await app.inject({ method: 'POST', url: `/smes/${smeId}/cashflow/forecast`, headers: OWNER(smeId) })).json().message).toContain('bank balance');
    expect((await app.inject({ method: 'PUT', url: `/smes/${smeId}/cashflow/settings`, headers: cust(smeId, 'v@sme', 'viewer'), payload: settings })).statusCode).toBe(403);
    const saved = (await app.inject({ method: 'PUT', url: `/smes/${smeId}/cashflow/settings`, headers: OWNER(smeId), payload: settings })).json();
    expect(saved).toMatchObject({ openingBalance: 150_000, horizonDays: 90, alerts: true });

    const f = (await app.inject({ method: 'POST', url: `/smes/${smeId}/cashflow/forecast`, headers: OWNER(smeId) })).json();
    expect(f.summary).toMatchObject({ openingBalance: 150_000, staleBalance: false, gaps: 1 });
    expect(f.financing_candidates[0]).toMatchObject({ financeable: true });
    expect((deps.forecast as StubForecast).last!.recurring_outflows).toEqual([{ name: 'Salaries', amount: 180_000, day_of_month: 25 }]);

    const view = (await app.inject({ method: 'GET', url: `/smes/${smeId}/cashflow`, headers: cust(smeId, 'v@sme', 'viewer') })).json();
    expect(view.latest.id).toBe(f.id);
    expect(view.settings.recurringOutflows[0].amount).toBe(180_000);
  });

  it('counts scheduled supplier payments and Tadfuq advances', async () => {
    const ctx = await setup();
    const { app, deps, smeId } = ctx;
    const s = await withSupplier(ctx);
    const sup = await byInternalId(deps, smeId, 'SUP-2026-501');
    await pay(ctx, { supplierId: s.id, amount: 100_000, scheduledFor: addDays(TODAY, 5), mode: 'own_funds', etaInvoiceUuid: sup.etaUuid });

    // INV-2026-101 is financed on the undisclosed route and paid out.
    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: OWNER(smeId), payload: { invoiceIds: [inv.id] } })).json();
    await signOffer(app, deps, smeId, offer.id);
    await payOutBatch(app);

    await app.inject({ method: 'PUT', url: `/smes/${smeId}/cashflow/settings`, headers: OWNER(smeId), payload: { ...settings, balanceAsOf: addDays(TODAY, -10) } });
    const f = (await app.inject({ method: 'POST', url: `/smes/${smeId}/cashflow/forecast`, headers: OWNER(smeId) })).json();
    const sent2 = (deps.forecast as StubForecast).last!;
    expect(sent2.payables.find((p) => p.id === sup.id)!.amount).toBe(150_000);                // 250k less the 100k being paid
    expect(sent2.payables.find((p) => p.id.startsWith('payment:'))).toMatchObject({ amount: 100_000, due_date: addDays(TODAY, 5) });
    expect(sent2.payables.find((p) => p.id === `repay:${offer.id}`)!.amount).toBe(offer.advance);   // the SME repays Tadfuq at the due date
    expect(sent2.receivables.some((r) => r.id === inv.id)).toBe(true);                              // it still collects from the buyer
    expect(f.summary.staleBalance).toBe(true);
    expect(f.notes.join(' ')).toContain('scheduled supplier payment');
    // A financed invoice is not offered again as a financing candidate.
    expect(f.financing_candidates.find((c: { receivable_id: string }) => c.receivable_id === inv.id)?.financeable ?? false).toBe(false);
  });

  it('alerts the owner once per gap, and says so when the forecast is down', async () => {
    const ctx = await setup();
    const { app, deps, smeId } = ctx;
    await deps.store.companyUsers.put({ id: deps.store.newId(), smeId, subject: 'owner@sme.test', phone: '+201001234567', fullName: 'Owner', role: 'owner', status: 'active', createdAt: TODAY, updatedAt: TODAY });
    await app.inject({ method: 'PUT', url: `/smes/${smeId}/cashflow/settings`, headers: OWNER(smeId), payload: settings });
    expect(await cashflowDaily(deps)).toEqual({ forecasts: 1, alerts: 1, failed: 0 });
    const msg = sent(deps).filter((m) => m.to === '+201001234567').at(-1)!.text;
    expect(msg).toContain('150,000 below your buffer from 2026-12-10');
    expect(msg).toContain('تدفق');
    expect(await cashflowDaily(deps)).toEqual({ forecasts: 1, alerts: 0, failed: 0 });
    expect((await app.inject({ method: 'GET', url: `/smes/${smeId}/cashflow`, headers: OWNER(smeId) })).json().alerts).toHaveLength(1);

    (deps.forecast as StubForecast).forecast = async () => { throw new Error('down'); };
    const down = await app.inject({ method: 'POST', url: `/smes/${smeId}/cashflow/forecast`, headers: OWNER(smeId) });
    expect([down.statusCode, down.json().error]).toEqual([503, 'forecast_unavailable']);
    expect(await cashflowDaily(deps)).toEqual({ forecasts: 0, alerts: 0, failed: 1 });
  });
});
