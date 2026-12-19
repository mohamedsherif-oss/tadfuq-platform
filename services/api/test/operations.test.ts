import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { MockESignature } from '../src/adapters/esign.js';
import type { MockInsurer } from '../src/adapters/insurance.js';
import type { MockLoanCore } from '../src/adapters/loan-core.js';
import type { MockPaymentProvider } from '../src/adapters/payments.js';
import type { MockSms } from '../src/adapters/sms.js';
import { factoringDailyRun } from '../src/jobs/handlers.js';
import { addDays } from '../src/lib/dates.js';
import { byInternalId, cust, payOutBatch, setup, signOffer, staff, TODAY } from './helpers.js';

const FIN = staff('finance@tadfuq.test', 'finance');

/** The demo SME finances INV-2026-101 (EGP 450k, net 430k, due in 40 days) on a route and it is paid out. */
async function financed(route: 'undisclosed' | 'notified' = 'undisclosed') {
  const ctx = await setup();
  const { app, deps, smeId } = ctx;
  await deps.store.companyUsers.put({ id: deps.store.newId(), smeId, subject: 'kc-o', phone: '+201001110000', fullName: 'Owner', role: 'owner', status: 'active', createdAt: TODAY, updatedAt: TODAY });
  const inv = await byInternalId(deps, smeId, 'INV-2026-101');
  if (route === 'notified') {
    await app.inject({ method: 'PUT', url: `/smes/${smeId}/buyers/${inv.counterpartyId}/contact`, headers: cust(smeId),
      payload: { name: 'Accounts payable', email: 'ap@delta.test', phone: '+201223334445' } });
  }
  const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id], route } })).json();
  expect((await signOffer(app, deps, smeId, offer.id)).statusCode).toBe(200);
  await payOutBatch(app);
  const view = async () => (await app.inject({ method: 'GET', url: `/factoring/${offer.id}`, headers: cust(smeId) })).json();
  const pay = (bankRef: string, valueDate: string, amount: number, narrative: string) => app.inject({ method: 'POST', url: '/collections/import', headers: FIN,
    payload: { lines: [{ bankRef, valueDate, amount, narrative }] } });
  return { ...ctx, inv, offer, view, pay };
}

describe('signing', () => {
  it('needs the signing code from the e-signature provider and shows the terms first', async () => {
    const { app, deps, smeId } = await setup();
    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id] } })).json();
    const h = cust(smeId, 'sig@sme.test', 'signatory');
    const start = (await app.inject({ method: 'POST', url: `/factoring/${offer.id}/sign/start`, headers: h })).json();
    expect(start.terms).toMatchObject({ reference: offer.reference, recourse: true, lateInterestMonthlyBps: 300, payoutPiastres: offer.advancePiastres - offer.discountPiastres - offer.feePiastres });
    expect(start.documentHash).toMatch(/^[0-9a-f]{64}$/);
    const code = (deps.esign as MockESignature).lastCode!;
    const wrong = await app.inject({ method: 'POST', url: `/factoring/${offer.id}/accept`, headers: { ...h, 'idempotency-key': randomUUID() }, payload: { sessionId: start.sessionId, code: code === '111111' ? '222222' : '111111' } });
    expect(wrong.json().error).toBe('wrong_code');
    expect((await deps.store.factoring.get(offer.id))!.status).toBe('offered');
  });

  it('puts a rejected batch back in the queue', async () => {
    const { app, deps, smeId } = await setup();
    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id] } })).json();
    await signOffer(app, deps, smeId, offer.id);
    const prep = (await app.inject({ method: 'POST', url: '/payout-batches', headers: { ...staff('f1@t', 'finance'), 'idempotency-key': randomUUID() } })).json();
    expect((await deps.store.factoring.get(offer.id))!.status).toBe('in_batch');
    expect((await app.inject({ method: 'POST', url: `/approvals/${prep.approvalId}/decide`, headers: staff('f1@t', 'finance'), payload: { decision: 'approve' } })).json().error).toBe('four_eyes');
    await app.inject({ method: 'POST', url: `/approvals/${prep.approvalId}/decide`, headers: staff('f2@t', 'finance'), payload: { decision: 'reject', reason: 'Bank holiday tomorrow' } });
    expect((await deps.store.factoring.get(offer.id))!.status).toBe('accepted');
    expect((deps.payments as MockPaymentProvider).submitted).toHaveLength(0);
  });
});

describe('payout and insurance', () => {
  it('books, pays, declares to the insurer and tells the SME; route 2 notified flags the notice to the buyer', async () => {
    const { deps, offer, view } = await financed('notified');
    const v = await view();
    expect(v).toMatchObject({ status: 'disbursed', noticeDue: true, dueDate: '2027-01-05', insurance: { coveredPiastres: offer.advancePiastres } });
    expect((deps.insurer as MockInsurer).covers).toHaveLength(1);
    expect(v.position.ledger.map((e: { kind: string }) => e.kind)).toEqual(['advance']);
    expect((deps.sms as MockSms).sent.at(-1)!.text).toContain(offer.reference);
  });
});

describe('collections', () => {
  it('route 2 notified: the buyer pays the whole invoice to Tadfuq; the balance goes back to the SME in the next batch', async () => {
    const { app, deps, offer, view, inv } = await financed('notified');
    const res = (await (await financedPay(app, 'BNK-100', '2027-01-04', 430_000, `Delta Hypermarkets payment INV-2026-101`)).json());
    expect(res).toEqual({ imported: 1, matched: 1, unmatched: 0 });
    const v = await view();
    expect(v.status).toBe('settled');
    expect(v.position).toMatchObject({ totalDue: 0, rebateDue: 430_000 - offer.advancePiastres / 100 });
    expect((await deps.store.invoices.get(inv.id))!.paidAt).toBe('2027-01-04');      // the buyer's record improves
    expect((await deps.registry.check(inv.etaUuid)).alreadyFinanced).toBe(false);

    const batch = await payOutBatch(app);
    expect(batch.items).toEqual([expect.objectContaining({ kind: 'rebate', amountPiastres: 43_000_000 - offer.advancePiastres })]);
    expect((await view()).position).toMatchObject({ rebateDue: 0, rebatesPaid: 430_000 - offer.advancePiastres / 100 });
    // Importing the same bank line again changes nothing.
    expect((await financedPay(app, 'BNK-100', '2027-01-04', 430_000, 'again')).json().imported).toBe(0);
  });

  it('matches by hand with two people when the payer gave no reference', async () => {
    const { app, offer, view } = await financed();
    await financedPay(app, 'BNK-7', '2027-01-03', 10_000, 'Transfer from Nile Snacks');
    const [line] = (await app.inject({ method: 'GET', url: '/collections/unmatched', headers: FIN })).json();
    const prop = await app.inject({ method: 'POST', url: `/collections/${line.id}/match`, headers: staff('ops@t', 'operations'), payload: { requestId: offer.id, note: 'Called the SME: part repayment' } });
    expect(prop.statusCode).toBe(202);
    expect((await app.inject({ method: 'POST', url: `/approvals/${prop.json().id}/decide`, headers: staff('ops@t', 'admin'), payload: { decision: 'approve' } })).json().error).toBe('four_eyes');
    await app.inject({ method: 'POST', url: `/approvals/${prop.json().id}/decide`, headers: FIN, payload: { decision: 'approve' } });
    expect((await view()).position).toMatchObject({ repaid: 10_000, totalDue: offer.advancePiastres / 100 - 10_000 });
  });

  it('reads the collection account CSV export', async () => {
    const { app, offer, view } = await financed();
    const csv = `Date,Reference,Description,Credit,Payer\n2027-01-05,FT-1,"Repayment ${offer.reference.replace('-', ' ')}","${(offer.advancePiastres / 100).toLocaleString('en')}",Nile Snacks\n`;
    const r = await app.inject({ method: 'POST', url: '/collections/import', headers: FIN, payload: { csvBase64: Buffer.from(csv).toString('base64') } });
    expect(r.json()).toEqual({ imported: 1, matched: 1, unmatched: 0 });
    expect((await view()).status).toBe('settled');
  });
});

describe('late payment, dilution, default, write-off', () => {
  it('charges 3% a month from the due date, late interest first', async () => {
    const { app, deps, offer, view, clock } = await financed();
    clock.today = '2027-01-15';                                                       // 10 days after the due date
    expect((await factoringDailyRun(deps)).interestEntries).toBe(10);
    expect((await factoringDailyRun(deps)).interestEntries).toBe(0);                  // safe to run twice
    const daily = Math.round((offer.advancePiastres * 300) / 10_000 / 30);
    expect((await view()).position.lateInterestOutstanding).toBe((daily * 10) / 100);
    await financedPay(app, 'B-2', '2027-01-15', 50_000, `Part payment ${offer.reference}`);
    const p = (await view()).position;
    expect(p.lateInterestOutstanding).toBe(0);
    expect(p.repaid).toBe(50_000 - (daily * 10) / 100);
  });

  it('turns a credit note on a financed invoice into an early repayment, then late interest on it', async () => {
    const { deps, inv, offer, view, clock } = await financed();
    await deps.store.invoices.put({ ...inv, id: deps.store.newId(), etaUuid: 'cn-after-financing', internalId: 'CN-2026-900', docType: 'C',
      totalPiastres: 5_000_000, issuedAt: '2026-11-29T10:00:00Z', referencesUuid: inv.etaUuid, paidAt: undefined });
    clock.today = '2026-11-30';
    expect((await factoringDailyRun(deps)).dilutions).toBe(1);
    expect((await factoringDailyRun(deps)).dilutions).toBe(0);
    expect((await view()).position.dilution).toBe(50_000);
    expect((deps.sms as MockSms).sent.at(-1)!.text).toMatch(/credit note of EGP 50,000.00.*5 business days/);
    // 29 Nov (Sun) + 5 Egyptian business days (Fri and Sat off) = Sun 6 Dec; late from the 7th.
    clock.today = '2026-12-09';
    const run = await factoringDailyRun(deps);
    expect(run.interestEntries).toBe(3);
    expect((await view()).position.lateInterestOutstanding).toBe((Math.round((5_000_000 * 300) / 10_000 / 30) * 3) / 100);
    expect(offer.advancePiastres).toBeGreaterThan(5_000_000);
  });

  it('defaults at 90 days: other advances fall due, financing stops, the insurer is claimed; then two people write it off and recoveries are recorded', async () => {
    const { app, deps, smeId, offer, clock } = await financed();
    // A second advance, on another invoice, still current.
    const other = await byInternalId(deps, smeId, 'INV-2026-102');
    const o2 = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [other.id] } })).json().offer;
    await signOffer(app, deps, smeId, o2.id);
    await payOutBatch(app);

    clock.today = addDays('2027-01-05', 90);
    expect((await factoringDailyRun(deps)).defaults).toBe(1);
    const a1 = (await deps.store.factoring.get(offer.id))!;
    const a2 = (await deps.store.factoring.get(o2.id))!;
    expect(a1).toMatchObject({ status: 'defaulted', noticeDue: true, insurance: { claimStatus: 'submitted' } });
    expect(a2).toMatchObject({ status: 'disbursed', noticeDue: true });
    expect(a2.acceleratedAt).toBeTruthy();
    expect(a2.dueDate! <= clock.today).toBe(true);                                    // due now
    expect((await deps.store.smes.get(smeId))!.facility!.status).toBe('suspended');
    expect((deps.insurer as MockInsurer).claims).toHaveLength(1);

    expect((await app.inject({ method: 'POST', url: `/factoring/${o2.id}/write-off`, headers: staff('c@t', 'credit'), payload: { reason: 'Not in default yet, should fail' } })).statusCode).toBe(409);
    const prop = (await app.inject({ method: 'POST', url: `/factoring/${offer.id}/write-off`, headers: staff('c@t', 'credit'), payload: { reason: 'Buyer insolvent; legal action opened' } })).json();
    expect((await app.inject({ method: 'POST', url: `/approvals/${prop.id}/decide`, headers: staff('f@t', 'finance'), payload: { decision: 'approve' } })).statusCode).toBe(403);
    await app.inject({ method: 'POST', url: `/approvals/${prop.id}/decide`, headers: staff('head@t', 'head_of_credit'), payload: { decision: 'approve' } });
    expect((await deps.store.factoring.get(offer.id))!.status).toBe('written_off');
    expect((deps.loanCore as MockLoanCore).writeOffs).toHaveLength(1);

    await financedPay(app, 'REC-1', clock.today, 100_000, `Recovery ${offer.reference}`);
    const v = (await app.inject({ method: 'GET', url: `/factoring/${offer.id}`, headers: staff('a@t', 'admin') })).json();
    expect(v.position).toMatchObject({ recovered: 100_000, principalOutstanding: 0 });
    expect(v.position.writtenOff).toBe(offer.advancePiastres / 100);
    expect((deps.loanCore as MockLoanCore).recoveries).toHaveLength(1);
  });
});

function financedPay(app: Awaited<ReturnType<typeof setup>>['app'], bankRef: string, valueDate: string, amount: number, narrative: string) {
  return app.inject({ method: 'POST', url: '/collections/import', headers: FIN, payload: { lines: [{ bankRef, valueDate, amount, narrative }] } });
}
