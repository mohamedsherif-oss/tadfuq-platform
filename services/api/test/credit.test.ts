import { describe, expect, it } from 'vitest';
import type { MockSms } from '../src/adapters/sms.js';
import { checkReviewsDue } from '../src/jobs/handlers.js';
import { addDays } from '../src/lib/dates.js';
import { submittedApplicant } from './applicant.js';
import { byInternalId, cust, setup, staff, TODAY } from './helpers.js';

const OFFICER = staff('officer@tadfuq.test', 'credit');
const HEAD = staff('head@tadfuq.test', 'head_of_credit');

describe('initial credit review', () => {
  it('gathers I-Score and bank data, then approves with two people and opens the facility', async () => {
    const { app, deps, smeId, owner, url } = await submittedApplicant('512345678');
    expect((await app.inject({ method: 'POST', url: url('/credit-reviews'), headers: owner })).statusCode).toBe(403);

    const review = (await app.inject({ method: 'POST', url: url('/credit-reviews'), headers: OFFICER })).json();
    expect(review).toMatchObject({ kind: 'initial', status: 'draft', recommendation: 'approve', hardStops: [], policyVersion: 'rules-v0.2', ruleLimit: 3_000_000 });
    expect(review.inputs.bureau).toMatchObject({ found: true, score: 760, band: 'A' });
    expect(review.inputs.bank).toMatchObject({ monthsCovered: 6, avgMonthlyInflowPiastres: 90_000_000, returnedCheques: 0, inflowCoverage: 0.9 });
    expect(review.scoreBreakdown).toHaveProperty('bank');

    const propose = (body: object, who = OFFICER) => app.inject({ method: 'POST', url: `/credit-reviews/${review.id}/propose`, headers: who, payload: body });
    expect((await propose({ decision: 'approve', limit: 3_500_000, note: 'Strong buyer base' })).json().message).toMatch(/at most EGP 3,000,000/);
    const { approvalId } = (await propose({ decision: 'approve', limit: 2_000_000, note: 'Strong buyer base, clean bureau' })).json();
    expect((await propose({ decision: 'approve', limit: 2_000_000, note: 'again!' })).statusCode).toBe(409);

    const decide = (who: Record<string, string>, decision = 'approve') => app.inject({ method: 'POST', url: `/approvals/${approvalId}/decide`, headers: who, payload: { decision, reason: 'n/a' } });
    expect((await decide(staff('officer@tadfuq.test', 'head_of_credit'))).json().error).toBe('four_eyes');
    expect((await decide(staff('other@tadfuq.test', 'credit'))).statusCode).toBe(403);
    expect((await decide(HEAD)).json().status).toBe('approved');

    const sme = (await deps.store.smes.get(smeId))!;
    expect(sme).toMatchObject({ status: 'active', kycStatus: 'verified', facility: { status: 'active', limitPiastres: 200_000_000, reviewId: review.id, reviewDueOn: addDays(TODAY, 365) } });
    expect((deps.sms as MockSms).sent.at(-1)!.text).toMatch(/approved with a financing limit of EGP 2,000,000/);
    expect((await app.inject({ method: 'GET', url: url('/facility'), headers: owner })).json()).toMatchObject({ status: 'active', limit: 2_000_000, used: 0, available: 2_000_000 });

    // Financing works now, priced with the review's company score.
    const inv = (await deps.store.invoices.bySme(smeId)).find((i) => i.dueDate > addDays(TODAY, 30))!;
    const offer = (await app.inject({ method: 'POST', url: url('/factoring/offers'), headers: owner, payload: { invoiceIds: [inv.id] } })).json();
    expect(offer.declined).toEqual([]);
    expect(offer.offer).toBeTruthy();
    expect(offer.assessments[0].inputs.seller).toMatchObject({ fromReview: review.id, score: review.sellerScore });
    expect((await app.inject({ method: 'GET', url: '/audit', headers: staff('a@t', 'compliance') })).json().some((e: { action: string }) => e.action === 'credit_review.approved')).toBe(true);
  });

  it('cannot approve through a hard stop; a decline closes the application', async () => {
    const { app, deps, smeId, url } = await submittedApplicant('512349990');           // bureau: written off
    const review = (await app.inject({ method: 'POST', url: url('/credit-reviews'), headers: OFFICER })).json();
    expect(review.recommendation).toBe('decline');
    expect(review.hardStops.join()).toMatch(/written-off/);
    expect((await app.inject({ method: 'POST', url: `/credit-reviews/${review.id}/propose`, headers: OFFICER,
      payload: { decision: 'approve', limit: 1_000_000, note: 'Try anyway' } })).json().message).toMatch(/cannot be approved/);
    const { approvalId } = (await app.inject({ method: 'POST', url: `/credit-reviews/${review.id}/propose`, headers: OFFICER,
      payload: { decision: 'decline', note: 'Written-off account at I-Score' } })).json();
    await app.inject({ method: 'POST', url: `/approvals/${approvalId}/decide`, headers: HEAD, payload: { decision: 'approve' } });
    expect((await deps.store.smes.get(smeId))!).toMatchObject({ status: 'declined', decisionNote: 'Written-off account at I-Score' });
    expect((deps.sms as MockSms).sent.at(-1)!.text).toMatch(/could not approve/);
  });

  it('flags returned cheques on the statements and stops at three', async () => {
    const { app, url } = await submittedApplicant('512345671', { returnedCheques: 3 });
    const review = (await app.inject({ method: 'POST', url: url('/credit-reviews'), headers: OFFICER })).json();
    expect(review.hardStops.join()).toMatch(/3 returned cheques on the bank statements/);
  });

  it('lets the head of credit send a proposal back for a new review', async () => {
    const { app, deps, smeId, url } = await submittedApplicant('512345672');
    const review = (await app.inject({ method: 'POST', url: url('/credit-reviews'), headers: OFFICER })).json();
    const { approvalId } = (await app.inject({ method: 'POST', url: `/credit-reviews/${review.id}/propose`, headers: OFFICER,
      payload: { decision: 'approve', limit: 3_000_000, note: 'Full rule limit' } })).json();
    expect((await app.inject({ method: 'POST', url: url('/credit-reviews'), headers: OFFICER })).statusCode).toBe(409);   // one waiting already
    await app.inject({ method: 'POST', url: `/approvals/${approvalId}/decide`, headers: HEAD, payload: { decision: 'reject', reason: 'Start at EGP 1.5m' } });
    expect((await app.inject({ method: 'GET', url: `/credit-reviews/${review.id}`, headers: OFFICER })).json().status).toBe('rejected');
    expect((await deps.store.smes.get(smeId))!.status).toBe('in_review');
    expect((await app.inject({ method: 'POST', url: url('/credit-reviews'), headers: OFFICER })).statusCode).toBe(201);
  });
});

describe('annual review', () => {
  it('gives notice once, pauses financing after the date, and reopens it on approval', async () => {
    const { app, deps, smeId } = await setup();
    const sme = (await deps.store.smes.get(smeId))!;
    sme.facility = { ...sme.facility!, reviewDueOn: addDays(TODAY, 20) };
    await deps.store.smes.put(sme);
    await deps.store.companyUsers.put({ id: deps.store.newId(), smeId, subject: 'kc-o', phone: '+201001110000', fullName: 'Owner', role: 'owner', status: 'active', createdAt: TODAY, updatedAt: TODAY });
    expect(await checkReviewsDue(deps)).toEqual({ noticed: 1, expired: 0 });
    expect(await checkReviewsDue(deps)).toEqual({ noticed: 0, expired: 0 });                 // once only
    expect((await app.inject({ method: 'GET', url: '/credit/reviews-due', headers: OFFICER })).json()[0]).toMatchObject({ smeId, reviewDueOn: addDays(TODAY, 20) });

    sme.facility = { ...sme.facility!, reviewDueOn: addDays(TODAY, -1) };
    await deps.store.smes.put(sme);
    expect(await checkReviewsDue(deps)).toEqual({ noticed: 0, expired: 1 });
    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    const blocked = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id] } })).json();
    expect(blocked.declined[0].reasons.join()).toMatch(/annual credit review is overdue/);

    const review = (await app.inject({ method: 'POST', url: `/smes/${smeId}/credit-reviews`, headers: OFFICER, payload: { kind: 'annual' } })).json();
    expect(review.kind).toBe('annual');
    expect(review.flags.join(' | ')).toMatch(/commercial register extract.*bank statements/);
    const { approvalId } = (await app.inject({ method: 'POST', url: `/credit-reviews/${review.id}/propose`, headers: OFFICER,
      payload: { decision: 'approve', limit: Math.min(review.ruleLimit, 1_000_000), note: 'Renewed; documents to follow' } })).json();
    await app.inject({ method: 'POST', url: `/approvals/${approvalId}/decide`, headers: HEAD, payload: { decision: 'approve' } });
    expect((await deps.store.smes.get(smeId))!.facility).toMatchObject({ status: 'active', reviewDueOn: addDays(TODAY, 365) });
    expect((await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id] } })).json().offer).toBeTruthy();
  });
});

describe('buyers and collection routes', () => {
  it('offers route 1 only for registered buyers, at a higher advance', async () => {
    const { app, deps, smeId } = await setup();
    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    const offer = (route: string) => app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id], route } });
    expect((await offer('buyer_direct')).json().declined[0].reasons.join()).toMatch(/not registered on the Buyer Portal/);
    const buyer = (await deps.store.counterparties.get(inv.counterpartyId))!;
    await deps.store.counterparties.put({ ...buyer, buyerPortalStatus: 'registered' });
    const direct = (await offer('buyer_direct')).json();
    const normal = (await offer('notified')).json();
    expect(direct.offer.collectionRoute).toBe('buyer_direct');
    expect(direct.assessments[0].advanceRateBps).toBeGreaterThan(normal.assessments[0].advanceRateBps);
    expect(direct.assessments[0].annualRateBps).toBeLessThan(normal.assessments[0].annualRateBps);
  });

  it('pulls a missing buyer bureau band once, and blocks a written-off buyer', async () => {
    const { deps } = await setup({ seed: false });
    const { FactoringService } = await import('../src/modules/factoring/factoring-service.js');
    const { InvoiceService } = await import('../src/modules/invoices/invoice-service.js');
    const svc = new FactoringService(deps.store, new InvoiceService(deps.store, deps.eta), deps.registry, deps.loanCore, deps.payments, deps.config.credit, 'L', deps.bureau);
    const fresh = { id: deps.store.newId(), taxRegistrationNo: '300000005', legalName: 'New Buyer', blocked: false, defaultPaymentTermsDays: 60 };
    const bad = { id: deps.store.newId(), taxRegistrationNo: '300009990', legalName: 'Bad Buyer', blocked: false, defaultPaymentTermsDays: 60 };
    const a = await svc.refreshBuyerBureau(fresh, 'officer@t');
    expect(a).toMatchObject({ iscoreBand: 'B', blocked: false });
    await svc.refreshBuyerBureau(a, 'officer@t');                                                 // cached: no second pull
    expect((deps.bureau as unknown as { calls: unknown[] }).calls).toHaveLength(1);
    expect((await svc.refreshBuyerBureau(bad, 'officer@t')).blocked).toBe(true);
    expect((await deps.store.bureauReports.latest('buyer', bad.id))!.summary.writtenOff).toBe(true);
  });
});
