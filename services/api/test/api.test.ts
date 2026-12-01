import { describe, expect, it } from 'vitest';
import type { InMemoryFactoringRegistry } from '../src/adapters/fra-registry.js';
import type { MockLoanCore } from '../src/adapters/loan-core.js';
import type { MockPaymentProvider } from '../src/adapters/payments.js';
import { makeEgyptianIban } from '../src/lib/iban.js';
import { byInternalId, setup, StubForecast } from './helpers.js';

const json = { 'content-type': 'application/json', 'x-actor': 'officer@tadfuq.test' };
const actor = (who = 'officer@tadfuq.test') => ({ 'x-actor': who });

describe('invoice & data hub', () => {
  it('pulls ETA documents, splits receivables from payables and sets due dates', async () => {
    const { deps, smeId } = await setup();
    const all = deps.store.invoices.bySme(smeId);
    expect(all.filter((i) => i.direction === 'payable')).toHaveLength(2);
    const inv = byInternalId(deps, smeId, 'INV-2026-101');
    expect(inv.direction).toBe('receivable');
    expect(inv.dueDateSource).toBe('eta_payment_terms');
    expect(inv.dueDate).toBe('2027-01-05');                    // issued 2026-11-06 + 60 days
    expect(inv.totalPiastres).toBe(45_000_000);
  });

  it('re-syncing updates rather than duplicates', async () => {
    const { app, smeId, deps } = await setup();
    const before = deps.store.invoices.all().length;
    const res = await app.inject({ method: 'POST', url: `/smes/${smeId}/invoices/sync`, headers: json, payload: { from: '2025-10-01', to: '2026-11-26' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().created).toBe(0);
    expect(deps.store.invoices.all().length).toBe(before);
  });
});

describe('factoring flow', () => {
  it('offers, SME accepts and freezes on the FRA registry, analyst approves, books and pays out', async () => {
    const { app, deps, smeId } = await setup();
    const ids = ['INV-2026-101', 'INV-2026-102', 'INV-2026-103'].map((n) => byInternalId(deps, smeId, n).id);

    const offerRes = await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: json, payload: { invoiceIds: ids } });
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

    const acceptRes = await app.inject({ method: 'POST', url: `/factoring/${offer.id}/accept`, headers: actor('owner@sme') });
    expect(acceptRes.statusCode).toBe(200);
    const accepted = acceptRes.json();
    expect(accepted.status).toBe('accepted');
    expect(accepted.registryFreezeRefs).toHaveLength(2);
    // Nothing is booked or paid until an analyst approves (maker-checker on payouts).
    expect((deps.loanCore as MockLoanCore).booked).toHaveLength(0);
    expect((deps.payments as MockPaymentProvider).submitted).toHaveLength(0);

    const queue = (await app.inject({ method: 'GET', url: '/ops/factoring?status=accepted' })).json();
    expect(queue.map((r: { id: string }) => r.id)).toEqual([offer.id]);
    expect(queue[0].items[0].assessment.grade).toBe('A');
    expect(queue[0].sme.legalName).toMatch(/Nile Snacks/);

    const approveRes = await app.inject({ method: 'POST', url: `/factoring/${offer.id}/approve`, headers: json, payload: { note: 'Buyer history clean' } });
    expect(approveRes.statusCode).toBe(200);
    const done = approveRes.json();
    expect(done.status).toBe('disbursed');
    expect(done.decidedBy).toBe('officer@tadfuq.test');
    expect((deps.loanCore as MockLoanCore).booked[0].principalPiastres).toBe(offer.advancePiastres);
    const transfer = (deps.payments as MockPaymentProvider).submitted[0];
    expect(transfer.debit).toEqual({ kind: 'tadfuq_credit_line', lineId: 'BANK-LINE-1' });
    expect(transfer.amountPiastres).toBe(offer.advancePiastres - offer.discountPiastres - offer.feePiastres);

    // The same invoice cannot be financed twice: the registry now shows it frozen.
    const again = await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: json, payload: { invoiceIds: [ids[0]] } });
    expect(again.statusCode).toBe(422);
    expect(again.json().declined[0].reasons.join(' ')).toMatch(/already financed/);
  });

  it('does not let the person who accepted the offer approve it', async () => {
    const { app, deps, smeId } = await setup();
    const inv = byInternalId(deps, smeId, 'INV-2026-101');
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: json, payload: { invoiceIds: [inv.id] } })).json();
    await app.inject({ method: 'POST', url: `/factoring/${offer.id}/accept`, headers: actor('owner@sme') });
    const res = await app.inject({ method: 'POST', url: `/factoring/${offer.id}/approve`, headers: actor('owner@sme') });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/Maker-checker/);
    expect((deps.payments as MockPaymentProvider).submitted).toHaveLength(0);
  });

  it('releases the registry freeze when an analyst declines', async () => {
    const { app, deps, smeId } = await setup();
    const inv = byInternalId(deps, smeId, 'INV-2026-101');
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: json, payload: { invoiceIds: [inv.id] } })).json();
    await app.inject({ method: 'POST', url: `/factoring/${offer.id}/accept`, headers: actor('owner@sme') });
    expect((await deps.registry.check(inv.etaUuid)).alreadyFinanced).toBe(true);
    const res = await app.inject({ method: 'POST', url: `/factoring/${offer.id}/reject`, headers: json, payload: { note: 'Buyer dispute reported' } });
    expect(res.json().status).toBe('declined');
    expect((await deps.registry.check(inv.etaUuid)).alreadyFinanced).toBe(false);
    const audit = (await app.inject({ method: 'GET', url: `/ops/factoring/${offer.id}` })).json().audit;
    expect(audit.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(['factoring.accepted', 'factoring.declined']));
  });

  it('cancels an accepted offer if another factor financed the invoice meanwhile', async () => {
    const { app, deps, smeId } = await setup();
    const inv = byInternalId(deps, smeId, 'INV-2026-101');
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: json, payload: { invoiceIds: [inv.id] } })).json();
    (deps.registry as InMemoryFactoringRegistry).markFinancedElsewhere(inv.etaUuid);
    const res = await app.inject({ method: 'POST', url: `/factoring/${offer.id}/accept`, headers: actor() });
    expect(res.statusCode).toBe(409);
    expect((deps.payments as MockPaymentProvider).submitted).toHaveLength(0);
  });

  it('settles and releases the registry freeze when the buyer pays', async () => {
    const { app, deps, smeId } = await setup();
    const inv = byInternalId(deps, smeId, 'INV-2026-101');
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: json, payload: { invoiceIds: [inv.id] } })).json();
    await app.inject({ method: 'POST', url: `/factoring/${offer.id}/accept`, headers: actor('owner@sme') });
    await app.inject({ method: 'POST', url: `/factoring/${offer.id}/approve`, headers: actor() });
    await app.inject({ method: 'POST', url: `/invoices/${inv.id}/paid`, headers: json, payload: { paidAt: '2027-01-07' } });
    expect((await app.inject({ method: 'GET', url: `/factoring/${offer.id}` })).json().status).toBe('settled');
    expect((await deps.registry.check(inv.etaUuid)).alreadyFinanced).toBe(false);
  });
});

describe('supplier payments', () => {
  const supplier = { taxRegistrationNo: '400000001', legalName: 'Packaging Supplies (demo)', iban: makeEgyptianIban('0003000100000000123456789'), accountName: 'Packaging Supplies' };

  it('verifies and screens suppliers, then needs two approvals above the threshold', async () => {
    const { app, deps, smeId } = await setup();
    const s = (await app.inject({ method: 'POST', url: `/smes/${smeId}/suppliers`, headers: json, payload: supplier })).json();
    expect([s.verification, s.screening]).toEqual(['verified', 'clear']);

    const created = await app.inject({ method: 'POST', url: `/smes/${smeId}/supplier-payments`, headers: json,
      payload: { supplierId: s.id, amount: 250_000, scheduledFor: '2026-11-28', mode: 'own_funds', etaInvoiceUuid: 'demo-SUP-2026-501' } });
    const { payment } = created.json();
    expect(payment.approvalsRequired).toBe(2);

    const first = await app.inject({ method: 'POST', url: `/supplier-payments/${payment.id}/approve`, headers: actor('cfo@sme') });
    expect(first.json().status).toBe('pending_approval');
    const dup = await app.inject({ method: 'POST', url: `/supplier-payments/${payment.id}/approve`, headers: actor('cfo@sme') });
    expect(dup.statusCode).toBe(409);
    const second = await app.inject({ method: 'POST', url: `/supplier-payments/${payment.id}/approve`, headers: actor('ceo@sme') });
    expect(second.json().status).toBe('submitted');
    // Own-funds payments are debited from the SME's own account by the bank: Tadfuq holds no client money.
    expect((deps.payments as MockPaymentProvider).submitted[0].debit).toEqual({ kind: 'sme_account', smeId });
  });

  it('blocks payments to a supplier that fails sanctions screening', async () => {
    const { app, smeId } = await setup();
    const s = (await app.inject({ method: 'POST', url: `/smes/${smeId}/suppliers`, headers: json,
      payload: { ...supplier, taxRegistrationNo: '499999999', legalName: 'Sanctioned Trading Ltd' } })).json();
    expect(s.screening).toBe('hit');
    const res = await app.inject({ method: 'POST', url: `/smes/${smeId}/supplier-payments`, headers: json,
      payload: { supplierId: s.id, amount: 1_000, scheduledFor: '2026-11-28', mode: 'own_funds' } });
    expect(res.statusCode).toBe(422);
  });

  it('finances a supplier invoice (reverse factoring) and pays from the bank line', async () => {
    const { app, deps, smeId } = await setup();
    const s = (await app.inject({ method: 'POST', url: `/smes/${smeId}/suppliers`, headers: json, payload: supplier })).json();
    const res = await app.inject({ method: 'POST', url: `/smes/${smeId}/supplier-payments`, headers: json,
      payload: { supplierId: s.id, amount: 250_000, scheduledFor: '2026-11-28', mode: 'supplier_finance',
        etaInvoiceUuid: 'demo-SUP-2026-501', repaymentDate: '2027-01-25' } });
    expect(res.statusCode).toBe(201);
    const { payment, financing } = res.json();
    expect(financing.kind).toBe('supplier_finance');
    expect(financing.discount).toBeGreaterThan(0);
    for (const who of ['cfo@sme', 'ceo@sme']) {
      await app.inject({ method: 'POST', url: `/supplier-payments/${payment.id}/approve`, headers: actor(who) });
    }
    expect((deps.payments as MockPaymentProvider).submitted[0].debit).toEqual({ kind: 'tadfuq_credit_line', lineId: 'BANK-LINE-1' });
    expect(deps.store.factoring.get(financing.id)!.status).toBe('disbursed');
  });

  it('quotes supplier finance without booking or freezing anything', async () => {
    const { app, deps, smeId } = await setup({ demo: true });
    const [s] = (await app.inject({ method: 'GET', url: `/smes/${smeId}/suppliers` })).json();
    expect(s.legalName).toMatch(/Packaging/);
    const res = await app.inject({ method: 'POST', url: `/smes/${smeId}/supplier-payments/quote`, headers: json,
      payload: { supplierId: s.id, amount: 250_000, etaInvoiceUuid: 'demo-SUP-2026-501', repaymentDate: '2027-01-25' } });
    expect(res.statusCode).toBe(200);
    const q = res.json();
    expect(q.eligible).toBe(true);
    expect(q.repayment).toBe(250_000 + q.discount + q.fee);
    expect((deps.loanCore as MockLoanCore).booked).toHaveLength(0);
    expect((await deps.registry.check('demo-SUP-2026-501')).alreadyFinanced).toBe(false);
  });
});

describe('cash-flow manager', () => {
  it('sends open items and buyer history to the forecast service and links candidates to invoices', async () => {
    const { app, deps, smeId } = await setup();
    const res = await app.inject({ method: 'POST', url: `/smes/${smeId}/cashflow/forecast`, headers: json,
      payload: { openingBalance: 150_000, minBuffer: 50_000, recurringOutflows: [{ name: 'Salaries', amount: 180_000, day_of_month: 25 }] } });
    expect(res.statusCode).toBe(200);
    const sent = (deps.forecast as StubForecast).last!;
    expect(sent.receivables.map((r) => r.amount).sort()).toEqual([300_000, 430_000, 70_000, 80_000].sort());
    expect(sent.payables).toHaveLength(2);
    expect(sent.history.some((h) => h.paid_date)).toBe(true);
    expect(res.json().financing_candidates[0].internalId).toBeDefined();
  });
});

describe('cash-flow after financing', () => {
  it('counts the payout today and only the reserve when the buyer pays', async () => {
    const { app, deps, smeId } = await setup();
    const inv = byInternalId(deps, smeId, 'INV-2026-101');
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: json, payload: { invoiceIds: [inv.id] } })).json();
    await app.inject({ method: 'POST', url: `/factoring/${offer.id}/accept`, headers: actor('owner@sme') });
    await app.inject({ method: 'POST', url: `/factoring/${offer.id}/approve`, headers: actor() });
    await app.inject({ method: 'POST', url: `/smes/${smeId}/cashflow/forecast`, headers: json, payload: { openingBalance: 150_000, minBuffer: 50_000 } });
    const sent = (deps.forecast as StubForecast).last!;
    expect(sent.scheduled_inflows).toEqual([expect.objectContaining({ amount: offer.payout, due_date: '2026-11-26' })]);
    expect(sent.receivables.find((r) => r.id === `reserve:${inv.id}`)!.amount).toBe(430_000 - 387_000);
    expect(sent.receivables.some((r) => r.id === inv.id)).toBe(false);

    const listed = (await app.inject({ method: 'GET', url: `/smes/${smeId}/invoices?direction=receivable` })).json();
    const row = listed.find((i: { id: string }) => i.id === inv.id);
    expect(row.netAmount).toBe(430_000);
    expect(row.financing.status).toBe('disbursed');
  });

  it('moves a financed supplier bill to its repayment date, with the cost added', async () => {
    const { app, deps, smeId } = await setup({ demo: true });
    const [s] = (await app.inject({ method: 'GET', url: `/smes/${smeId}/suppliers` })).json();
    const { financing } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/supplier-payments`, headers: json,
      payload: { supplierId: s.id, amount: 250_000, scheduledFor: '2026-11-28', mode: 'supplier_finance', etaInvoiceUuid: 'demo-SUP-2026-501', repaymentDate: '2027-01-25' } })).json();
    await app.inject({ method: 'POST', url: `/smes/${smeId}/cashflow/forecast`, headers: json, payload: { openingBalance: 150_000, minBuffer: 50_000 } });
    const bill = (deps.forecast as StubForecast).last!.payables.filter((p) => p.amount > 200_000);
    expect(bill).toHaveLength(1);
    expect(bill[0]).toMatchObject({ due_date: '2027-01-25', amount: 250_000 + financing.discount + financing.fee });
  });
});

describe('demo deployment', () => {
  it('resets to the seeded demo on request', async () => {
    const { app, deps, smeId } = await setup({ demo: true });
    const inv = byInternalId(deps, smeId, 'INV-2026-101');
    await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: json, payload: { invoiceIds: [inv.id] } });
    expect((await app.inject({ method: 'POST', url: '/demo/reset', headers: actor() })).statusCode).toBe(200);
    const [sme] = (await app.inject({ method: 'GET', url: '/smes' })).json();
    expect(sme.legalName).toMatch(/Nile Snacks/);
    expect(deps.store.factoring.all()).toHaveLength(0);
    expect(deps.store.suppliers.all()).toHaveLength(1);
  });

  it('has no reset endpoint outside demo mode', async () => {
    const { app } = await setup();
    expect((await app.inject({ method: 'POST', url: '/demo/reset' })).statusCode).toBe(404);
  });
});

describe('audit trail', () => {
  it('attributes every action to an actor', async () => {
    const { app, deps, smeId } = await setup();
    const inv = byInternalId(deps, smeId, 'INV-2026-101');
    await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/quote`, headers: json, payload: { invoiceIds: [inv.id] } });
    const log = (await app.inject({ method: 'GET', url: '/audit' })).json();
    expect(log.find((e: { action: string }) => e.action === 'credit.assessed').actor).toBe('officer@tadfuq.test');
  });
});
