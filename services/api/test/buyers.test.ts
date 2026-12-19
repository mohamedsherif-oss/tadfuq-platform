import { describe, expect, it } from 'vitest';
import type { MockEmail } from '../src/adapters/email.js';
import type { MockESignature } from '../src/adapters/esign.js';
import type { MockSms } from '../src/adapters/sms.js';
import { factoringDailyRun, sendNotices } from '../src/jobs/handlers.js';
import { addDays } from '../src/lib/dates.js';
import { byInternalId, cust, payOutBatch, setup, signOffer, staff } from './helpers.js';

const buyerUser = (subject: string, phone: string) => ({ 'content-type': 'application/json', 'x-actor': subject, 'x-realm': 'customers', 'x-phone': phone, 'x-name': 'Hany Salem' });
const AP = buyerUser('kc-delta-ap', '+201223334445');
const OPS = staff('ops@tadfuq.test', 'operations');

/** Delta Hypermarkets registered on the Buyer Portal, invited by the demo SME. */
async function registeredBuyer() {
  const ctx = await setup();
  const { app, deps, smeId } = ctx;
  const inv = await byInternalId(deps, smeId, 'INV-2026-101');
  const buyerId = inv.counterpartyId;
  const invited = await app.inject({ method: 'POST', url: `/smes/${smeId}/buyers/${buyerId}/invite`, headers: cust(smeId),
    payload: { fullName: 'Hany Salem', phone: '+201223334445', email: 'ap@delta.test' } });
  expect(invited.json()).toMatchObject({ role: 'buyer_admin', status: 'invited' });
  const me = (await app.inject({ method: 'GET', url: '/me', headers: AP })).json();
  expect(me.buyers).toEqual([expect.objectContaining({ counterpartyId: buyerId, roles: ['buyer_admin'], status: 'invited' })]);
  const start = (await app.inject({ method: 'POST', url: `/buyer/${buyerId}/terms/start`, headers: AP })).json();
  expect(start.terms.payTo.iban).toMatch(/^EG\d{27}$/);
  const signed = await app.inject({ method: 'POST', url: `/buyer/${buyerId}/terms/sign`, headers: AP,
    payload: { sessionId: start.sessionId, code: (deps.esign as MockESignature).lastCode } });
  expect(signed.json().status).toBe('pending_verification');
  const ok = await app.inject({ method: 'POST', url: `/buyers/${buyerId}/verify`, headers: OPS, payload: { decision: 'approve', note: 'Signatory authority checked against the CR' } });
  expect(ok.json().status).toBe('registered');
  return { ...ctx, inv, buyerId };
}

describe('Buyer Portal registration', () => {
  it('invited by the SME, terms signed by the buyer admin, verified by Tadfuq', async () => {
    const { app, deps, smeId, buyerId } = await registeredBuyer();
    expect((deps.sms as MockSms).sent.some((m) => m.to === '+201223334445' && /Buyer Portal/.test(m.text))).toBe(true);
    // An SME can only invite buyers it has invoiced; staff see registered buyers.
    const other = (await deps.store.counterparties.byTaxNo('300000002'))!;
    await deps.store.counterparties.put({ ...other, id: deps.store.newId(), taxRegistrationNo: '399999999', legalName: 'Stranger Co' });
    const stranger = (await deps.store.counterparties.byTaxNo('399999999'))!;
    expect((await app.inject({ method: 'POST', url: `/smes/${smeId}/buyers/${stranger.id}/invite`, headers: cust(smeId), payload: { fullName: 'X Y Z', phone: '+201000000001' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/buyers?status=registered', headers: OPS })).json().map((b: { id: string }) => b.id)).toContain(buyerId);
    // A second user added by the admin can confirm but not sign terms.
    await app.inject({ method: 'POST', url: `/buyer/${buyerId}/users`, headers: AP, payload: { fullName: 'Mona Adel', phone: '+201223330000', role: 'buyer_approver' } });
    const approver = buyerUser('kc-delta-2', '+201223330000');
    await app.inject({ method: 'GET', url: '/me', headers: approver });
    expect((await app.inject({ method: 'POST', url: `/buyer/${buyerId}/terms/start`, headers: approver })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/buyer/${buyerId}/worklist`, headers: approver })).statusCode).toBe(200);
    // SME users are not buyer users.
    expect((await app.inject({ method: 'GET', url: `/buyer/${buyerId}`, headers: cust(smeId) })).statusCode).toBe(403);
  });
});

describe('route 1: buyer confirms and pays Tadfuq', () => {
  it('waits for the buyer, then signs, pays out, and the buyer pays Tadfuq the invoice', async () => {
    const { app, deps, smeId, inv, buyerId } = await registeredBuyer();
    const { offer, assessments } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id], route: 'buyer_direct' } })).json();
    expect(offer.collectionRoute).toBe('buyer_direct');
    expect(assessments[0].advanceRateBps).toBe(9_500);
    expect(Date.parse(offer.offerExpiresAt) - Date.now()).toBeGreaterThan(4 * 86_400_000);       // buyer has 5 days
    expect((await app.inject({ method: 'POST', url: `/factoring/${offer.id}/sign/start`, headers: cust(smeId, 'sig@sme.test', 'signatory') })).json().message).toMatch(/Waiting for the buyer/);

    const work = (await app.inject({ method: 'GET', url: `/buyer/${buyerId}/worklist`, headers: AP })).json();
    expect(work.toConfirm).toEqual([expect.objectContaining({ requestId: offer.id, invoiceNumber: 'INV-2026-101', amountPiastres: 43_000_000 })]);
    await app.inject({ method: 'POST', url: `/buyer/${buyerId}/invoices/${inv.id}/answer`, headers: AP, payload: { requestId: offer.id, answer: 'confirmed' } });
    expect((deps.sms as MockSms).sent.some((m) => /confirmed every invoice/.test(m.text))).toBe(false);   // the demo SME has no users with phones yet
    const signed = await signOffer(app, deps, smeId, offer.id);
    expect(signed.body).toContain('"status":"accepted"');
    await payOutBatch(app);

    const due = (await app.inject({ method: 'GET', url: `/buyer/${buyerId}/worklist`, headers: AP })).json().toPay;
    expect(due).toEqual([expect.objectContaining({ reference: offer.reference, status: 'due', amountPiastres: 43_000_000, dueDate: inv.dueDate })]);
    expect(due[0].payTo.iban).toBe(deps.config.collectionAccount.iban);
    await app.inject({ method: 'POST', url: '/collections/import', headers: staff('finance@tadfuq.test', 'finance'),
      payload: { lines: [{ bankRef: 'DELTA-1', valueDate: inv.dueDate, amount: 430_000, narrative: `Delta Hypermarkets ${offer.reference}` }] } });
    expect((await app.inject({ method: 'GET', url: `/buyer/${buyerId}/worklist`, headers: AP })).json().toPay[0].status).toBe('paid');
    expect((await deps.store.factoring.get(offer.id))!.status).toBe('settled');
  });

  it('closes the offer when the buyer disputes an invoice', async () => {
    const { app, deps, smeId, inv, buyerId } = await registeredBuyer();
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id], route: 'buyer_direct' } })).json();
    expect((await app.inject({ method: 'POST', url: `/buyer/${buyerId}/invoices/${inv.id}/answer`, headers: AP, payload: { requestId: offer.id, answer: 'disputed' } })).statusCode).toBe(422);
    await app.inject({ method: 'POST', url: `/buyer/${buyerId}/invoices/${inv.id}/answer`, headers: AP, payload: { requestId: offer.id, answer: 'disputed', note: '20 cartons short' } });
    expect((await deps.store.factoring.get(offer.id))!.status).toBe('declined');
    expect((await app.inject({ method: 'POST', url: `/factoring/${offer.id}/sign/start`, headers: cust(smeId, 'sig@sme.test', 'signatory') })).statusCode).toBe(409);
  });
});

describe('notices of assignment', () => {
  it('route 2 notified: needs a contact, then the notice goes by SMS and email at payout, once', async () => {
    const { app, deps, smeId } = await setup();
    const inv = await byInternalId(deps, smeId, 'INV-2026-102');
    expect((await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id], route: 'notified' } })).json().message).toMatch(/Add contact details for Cairo Retail Chain/);
    await app.inject({ method: 'PUT', url: `/smes/${smeId}/buyers/${inv.counterpartyId}/contact`, headers: cust(smeId), payload: { name: 'AP', email: 'ap@crc.test', phone: '+201112220000' } });
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id], route: 'notified' } })).json();
    await signOffer(app, deps, smeId, offer.id);
    await payOutBatch(app);
    expect(await sendNotices(deps)).toEqual({ sent: 1, awaitingCourier: 0 });
    expect(await sendNotices(deps)).toEqual({ sent: 0, awaitingCourier: 0 });
    const mail = (deps.email as MockEmail).sent.at(-1)!;
    expect(mail).toMatchObject({ to: 'ap@crc.test' });
    expect(mail.text).toContain(deps.config.collectionAccount.iban);
    expect(mail.text).toContain(offer.reference);
    expect(mail.text).toMatch(/السداد للمورد لا يبرئ الذمة/);
    const [n] = await deps.store.notices.byRequest(offer.id);
    expect(n).toMatchObject({ reason: 'payout', channels: ['sms', 'email'], status: 'sent' });
    expect(n.documentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('at default the buyer of an undisclosed advance is notified, also by courier; a registered buyer acknowledges in the portal', async () => {
    const { app, deps, smeId, inv, buyerId, clock } = await registeredBuyer();
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id] } })).json();
    await signOffer(app, deps, smeId, offer.id);
    await payOutBatch(app);
    expect(await sendNotices(deps)).toEqual({ sent: 0, awaitingCourier: 0 });                 // undisclosed: nothing at payout
    expect((await app.inject({ method: 'GET', url: `/buyer/${buyerId}/worklist`, headers: AP })).json().toPay).toEqual([]);

    clock.today = addDays(inv.dueDate, 90);
    await factoringDailyRun(deps);
    expect(await sendNotices(deps)).toEqual({ sent: 1, awaitingCourier: 0 });
    const [n] = (await app.inject({ method: 'GET', url: `/buyer/${buyerId}/notices`, headers: AP })).json();
    expect(n).toMatchObject({ reason: 'default', channels: ['portal', 'sms', 'courier'] });
    expect((await app.inject({ method: 'GET', url: `/buyer/${buyerId}/worklist`, headers: AP })).json().toPay[0]).toMatchObject({ reference: offer.reference, status: 'overdue' });
    expect((await app.inject({ method: 'POST', url: `/buyer/${buyerId}/notices/${n.id}/acknowledge`, headers: AP })).json().status).toBe('acknowledged');

    const courier = (await app.inject({ method: 'GET', url: '/notices/awaiting-courier', headers: OPS })).json();
    expect(courier.map((x: { id: string }) => x.id)).toEqual([n.id]);
    await app.inject({ method: 'POST', url: `/notices/${n.id}/courier`, headers: OPS, payload: { courierRef: 'EGYPOST-RR123456EG' } });
    expect((await app.inject({ method: 'GET', url: '/notices/awaiting-courier', headers: OPS })).json()).toEqual([]);
  });
});
