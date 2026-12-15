import { describe, expect, it } from 'vitest';
import type { InMemoryFactoringRegistry } from '../src/adapters/fra-registry.js';
import type { MockLoanCore } from '../src/adapters/loan-core.js';
import type { MockPaymentProvider } from '../src/adapters/payments.js';
import { makeEgyptianIban } from '../src/lib/iban.js';
import { byInternalId, cust, payOutBatch, setup, signMandate, signOffer, staff, StubForecast, TODAY } from './helpers.js';

describe('invoice & data hub', () => {
  it('pulls ETA documents, splits receivables from payables and sets due dates', async () => {
    const { deps, smeId } = await setup();
    const all = await deps.store.invoices.bySme(smeId);
    expect(all.filter((i) => i.direction === 'payable')).toHaveLength(2);
    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    expect(inv.direction).toBe('receivable');
    expect(inv.dueDateSource).toBe('eta_payment_terms');
    expect(inv.dueDate).toBe('2027-01-05');                    // issued 2026-11-06 + 60 days
    expect(inv.totalPiastres).toBe(45_000_000);
  });

  it('re-syncing updates rather than duplicates', async () => {
    const { app, smeId, deps } = await setup();
    const before = (await deps.store.invoices.all()).length;
    const res = await app.inject({ method: 'POST', url: `/smes/${smeId}/invoices/sync`, headers: cust(smeId), payload: { from: '2025-10-01', to: '2026-11-26' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().created).toBe(0);
    expect((await deps.store.invoices.all()).length).toBe(before);
  });
});

describe('factoring flow', () => {
  it('offers, signs, freezes on the FRA registry, then books and pays out in an approved batch', async () => {
    const { app, deps, smeId } = await setup();
    const invs = await Promise.all(['INV-2026-101', 'INV-2026-102', 'INV-2026-103'].map((n) => byInternalId(deps, smeId, n)));
    const ids = invs.map((i) => i.id);

    const offerRes = await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: ids } });
    expect(offerRes.statusCode).toBe(201);
    const { offer, declined, assessments } = offerRes.json();

    // The kiosk distributor has an invoice ~80 days overdue, so its new invoice is declined.
    expect(declined).toHaveLength(1);
    expect(declined[0].reasons.join(' ')).toMatch(/overdue/);
    const hyper = assessments.find((a: { invoiceId: string }) => a.invoiceId === ids[0]);
    expect(hyper.grade).toBe('A');
    expect(hyper.netAmount).toBe(430_000);                     // 450k minus the 20k credit note
    expect(hyper.advance).toBe(387_000);                       // 90% advance
    expect(offer.invoiceIds).toHaveLength(2);

    const acceptRes = await signOffer(app, deps, smeId, offer.id);
    expect(acceptRes.statusCode).toBe(200);
    const signed = acceptRes.json();
    expect(signed.status).toBe('accepted');
    expect(signed.registryFreezeRefs).toHaveLength(2);
    expect(signed.agreement).toMatchObject({ signedBy: 'signatory@sme.test', version: 'assignment-v1' });
    expect((deps.payments as MockPaymentProvider).submitted).toHaveLength(0);     // nothing paid before the batch is approved

    const batch = await payOutBatch(app);
    expect(batch.items).toHaveLength(1);
    const done = (await app.inject({ method: 'GET', url: `/factoring/${offer.id}`, headers: cust(smeId) })).json();
    expect(done.status).toBe('disbursed');
    expect(done.position).toMatchObject({ advance: offer.advancePiastres / 100, totalDue: offer.advancePiastres / 100 });
    expect((deps.loanCore as MockLoanCore).booked[0].principalPiastres).toBe(offer.advancePiastres);
    const transfer = (deps.payments as MockPaymentProvider).submitted[0];
    const [line] = await deps.store.fundingLines.all();
    expect(transfer.debit).toEqual({ kind: 'tadfuq_credit_line', lineId: line.id });                  // funded by the demo bank line
    expect((await deps.store.factoring.get(offer.id))!.fundingLineId).toBe(line.id);
    expect(transfer.amountPiastres).toBe(offer.advancePiastres - offer.discountPiastres - offer.feePiastres);

    // The same invoice cannot be financed twice: the registry now shows it frozen.
    const again = await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [ids[0]] } });
    expect(again.statusCode).toBe(422);
    expect(again.json().declined[0].reasons.join(' ')).toMatch(/already financed/);
  });

  it('cancels an accepted offer if another factor financed the invoice meanwhile', async () => {
    const { app, deps, smeId } = await setup();
    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id] } })).json();
    (deps.registry as InMemoryFactoringRegistry).markFinancedElsewhere(inv.etaUuid);
    const res = await signOffer(app, deps, smeId, offer.id);
    expect(res.statusCode).toBe(409);
    expect((deps.payments as MockPaymentProvider).submitted).toHaveLength(0);
  });

  it('settles and releases the registry freeze when the repayment reaches the collection account', async () => {
    const { app, deps, smeId } = await setup();
    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id] } })).json();
    await signOffer(app, deps, smeId, offer.id);
    await payOutBatch(app);
    const imp = await app.inject({ method: 'POST', url: '/collections/import', headers: staff('finance@tadfuq.test', 'finance'),
      payload: { lines: [{ bankRef: 'B-1', valueDate: '2027-01-07', amount: offer.advancePiastres / 100, narrative: `Repayment ${offer.reference}` }] } });
    expect(imp.json()).toEqual({ imported: 1, matched: 1, unmatched: 0 });
    expect((await app.inject({ method: 'GET', url: `/factoring/${offer.id}`, headers: cust(smeId) })).json().status).toBe('settled');
    expect((await deps.registry.check(inv.etaUuid)).alreadyFinanced).toBe(false);
  });
});

describe('supplier payments', () => {
  const supplier = { taxRegistrationNo: '400000001', legalName: 'Packaging Supplies (demo)', iban: makeEgyptianIban('0003000100000000123456789'), accountName: 'Packaging Supplies' };

  it('verifies and screens suppliers, then needs two approvals above the threshold', async () => {
    const { app, deps, smeId } = await setup();
    await signMandate(app, deps, smeId);
    const s = (await app.inject({ method: 'POST', url: `/smes/${smeId}/suppliers`, headers: cust(smeId), payload: supplier })).json();
    expect([s.verification, s.screening]).toEqual(['verified', 'clear']);

    const created = await app.inject({ method: 'POST', url: `/smes/${smeId}/supplier-payments`, headers: cust(smeId),
      payload: { supplierId: s.id, amount: 250_000, scheduledFor: TODAY, mode: 'own_funds', etaInvoiceUuid: 'demo-SUP-2026-501' } });
    const { payment } = created.json();
    expect(payment.approvalsRequired).toBe(2);

    const first = await app.inject({ method: 'POST', url: `/supplier-payments/${payment.id}/approve`, headers: cust(smeId, 'cfo@sme') });
    expect(first.json().status).toBe('pending_approval');
    const dup = await app.inject({ method: 'POST', url: `/supplier-payments/${payment.id}/approve`, headers: cust(smeId, 'cfo@sme') });
    expect(dup.statusCode).toBe(409);
    const second = await app.inject({ method: 'POST', url: `/supplier-payments/${payment.id}/approve`, headers: cust(smeId, 'ceo@sme') });
    expect(second.json().status).toBe('submitted');
    // Own-funds payments are debited from the SME's own account by the bank: Tadfuq holds no client money.
    expect((deps.payments as MockPaymentProvider).submitted[0].debit).toEqual({ kind: 'sme_account', smeId });
  });

  it('blocks payments to a supplier that fails sanctions screening', async () => {
    const { app, smeId } = await setup();
    const s = (await app.inject({ method: 'POST', url: `/smes/${smeId}/suppliers`, headers: cust(smeId),
      payload: { ...supplier, taxRegistrationNo: '499999999', legalName: 'Sanctioned Trading Ltd' } })).json();
    expect(s.screening).toBe('hit');
    const res = await app.inject({ method: 'POST', url: `/smes/${smeId}/supplier-payments`, headers: cust(smeId),
      payload: { supplierId: s.id, amount: 1_000, scheduledFor: TODAY, mode: 'own_funds' } });
    expect(res.statusCode).toBe(422);
  });

  it('finances a supplier invoice (reverse factoring) and pays from the bank line', async () => {
    const { app, deps, smeId } = await setup();
    deps.config.payments.supplierFinanceEnabled = true;                    // Release 3 product, off by default
    const s = (await app.inject({ method: 'POST', url: `/smes/${smeId}/suppliers`, headers: cust(smeId), payload: supplier })).json();
    const res = await app.inject({ method: 'POST', url: `/smes/${smeId}/supplier-payments`, headers: cust(smeId),
      payload: { supplierId: s.id, amount: 250_000, scheduledFor: TODAY, mode: 'supplier_finance',
        etaInvoiceUuid: 'demo-SUP-2026-501', repaymentDate: '2027-01-25' } });
    expect(res.statusCode).toBe(201);
    const { payment, financing } = res.json();
    expect(financing.kind).toBe('supplier_finance');
    expect(financing.discount).toBeGreaterThan(0);
    for (const who of ['cfo@sme', 'ceo@sme']) {
      await app.inject({ method: 'POST', url: `/supplier-payments/${payment.id}/approve`, headers: cust(smeId, who) });
    }
    expect((deps.payments as MockPaymentProvider).submitted[0].debit).toEqual({ kind: 'tadfuq_credit_line', lineId: 'BANK-LINE-1' });
    expect((await deps.store.factoring.get(financing.id))!.status).toBe('disbursed');
  });
});

describe('cash-flow manager', () => {
  it('sends open items and buyer history to the forecast service and links candidates to invoices', async () => {
    const { app, deps, smeId } = await setup();
    const res = await app.inject({ method: 'POST', url: `/smes/${smeId}/cashflow/forecast`, headers: cust(smeId),
      payload: { openingBalance: 150_000, minBuffer: 50_000, recurringOutflows: [{ name: 'Salaries', amount: 180_000, day_of_month: 25 }] } });
    expect(res.statusCode).toBe(200);
    const sent = (deps.forecast as StubForecast).last!;
    expect(sent.receivables.map((r) => r.amount).sort()).toEqual([300_000, 430_000, 70_000, 80_000].sort());
    expect(sent.payables).toHaveLength(2);
    expect(sent.history.some((h) => h.paid_date)).toBe(true);
    expect(res.json().financing_candidates[0].internalId).toBeDefined();
  });
});

describe('audit trail', () => {
  it('attributes every action to an actor', async () => {
    const { app, deps, smeId } = await setup();
    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/quote`, headers: cust(smeId), payload: { invoiceIds: [inv.id] } });
    const log = (await app.inject({ method: 'GET', url: '/audit', headers: staff('auditor@tadfuq.test', 'compliance') })).json();
    expect(log.find((e: { action: string }) => e.action === 'credit.assessed').actor).toBe('owner@sme.test');
  });
});
