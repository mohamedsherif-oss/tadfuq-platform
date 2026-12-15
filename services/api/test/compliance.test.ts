import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { complianceDaily, complianceReports } from '../src/jobs/handlers.js';
import { addDays } from '../src/lib/dates.js';
import { UNDER_REVIEW } from '../src/modules/compliance/aml-service.js';
import { byInternalId, cust, payOutBatch, setup, signOffer, staff, TODAY } from './helpers.js';

const C1 = staff('mlro@tadfuq.test', 'compliance');
const C2 = staff('compliance2@tadfuq.test', 'compliance');
const FIN = staff('finance1@tadfuq.test', 'finance');
type Ctx = Awaited<ReturnType<typeof setup>>;
const sent = (ctx: Ctx) => (ctx.deps.sms as unknown as { sent: { to: string; text: string }[] }).sent;
const approve = (ctx: Ctx, id: string, h = C2) => ctx.app.inject({ method: 'POST', url: `/approvals/${id}/decide`, headers: h, payload: { decision: 'approve' } });
const offer = (ctx: Ctx, internalId = 'INV-2026-101') => byInternalId(ctx.deps, ctx.smeId, internalId).then((inv) =>
  ctx.app.inject({ method: 'POST', url: `/smes/${ctx.smeId}/factoring/offers`, headers: cust(ctx.smeId), payload: { invoiceIds: [inv.id] } }));

async function owner(ctx: Ctx, over: Partial<{ fullName: string; nationality: string; pep: boolean; shareBps: number }> = {}) {
  await ctx.deps.store.owners.put({ id: ctx.deps.store.newId(), smeId: ctx.smeId, fullName: 'Ahmed Hassan', nationality: 'EG', idType: 'national_id', idNumberEnc: 'x',
    idLast4: '1234', dateOfBirth: '1980-01-01', shareBps: 10_000, roles: ['shareholder'], pep: false, reviewStatus: 'verified', createdAt: TODAY, ...over });
}

async function paidOut(ctx: Ctx, internalId = 'INV-2026-101') {
  const o = (await offer(ctx, internalId)).json().offer;
  await signOffer(ctx.app, ctx.deps, ctx.smeId, o.id);
  await payOutBatch(ctx.app);
  return (await ctx.deps.store.factoring.get(o.id))!;
}

describe('AML/CFT', () => {
  it('rates a company with a PEP owner high and holds new business until two people approve EDD', async () => {
    const ctx = await setup();
    await owner(ctx, { pep: true });
    const p = (await ctx.app.inject({ method: 'POST', url: `/compliance/aml/profiles/${ctx.smeId}/rate`, headers: C1 })).json();
    expect(p).toMatchObject({ level: 'high', status: 'edd_required', policyVersion: 'aml-v0.1' });
    expect(p.factors.map((f: { factor: string }) => f.factor)).toContain('A politically exposed person among the owners');

    const held = await offer(ctx);
    expect(held.json().message).toBe(UNDER_REVIEW);                                    // nothing that tips the customer off
    expect(held.body).not.toMatch(/AML|PEP|politically|suspicious/i);
    expect((await ctx.app.inject({ method: 'GET', url: `/compliance/aml/profiles/${ctx.smeId}`, headers: cust(ctx.smeId) })).statusCode).toBe(403);

    const bad = await ctx.app.inject({ method: 'POST', url: `/compliance/aml/profiles/${ctx.smeId}/edd`, headers: C1,
      payload: { sourceOfFunds: 'Sales of snack foods to retail chains', beneficialOwnersVerified: false } });
    expect(bad.statusCode).toBe(422);
    const prop = (await ctx.app.inject({ method: 'POST', url: `/compliance/aml/profiles/${ctx.smeId}/edd`, headers: C1,
      payload: { sourceOfFunds: 'Sales of snack foods to retail chains', beneficialOwnersVerified: true, siteVisit: 'Factory visited 10 Dec' } })).json();
    expect((await approve(ctx, prop.id, C1)).json().error).toBe('four_eyes');
    expect((await approve(ctx, prop.id, FIN)).statusCode).toBe(403);
    expect((await approve(ctx, prop.id)).statusCode).toBe(200);
    expect((await ctx.deps.store.amlProfiles.get(ctx.smeId))!).toMatchObject({ status: 'ok', edd: { approvedBy: 'compliance2@tadfuq.test' } });
    expect((await offer(ctx)).statusCode).toBe(201);
  });

  it('holds a company at once on a sanctions hit and keeps the critical alert for a case', async () => {
    const ctx = await setup();
    await owner(ctx, { fullName: 'Sanctioned Person' });
    const run = await complianceDaily(ctx.deps);
    expect(run.screening.hits).toBe(1);
    expect((await ctx.deps.store.amlProfiles.get(ctx.smeId))!.status).toBe('prohibited');
    const [alert] = (await ctx.app.inject({ method: 'GET', url: '/compliance/aml/alerts?status=open', headers: staff('ops@t', 'operations') })).json();
    expect(alert).toMatchObject({ rule: 'sanctions_hit', severity: 'critical' });
    expect((await ctx.app.inject({ method: 'POST', url: `/compliance/aml/alerts/${alert.id}/close`, headers: C1, payload: { reason: 'Looks like a false positive' } })).statusCode).toBe(409);
    expect((await offer(ctx)).json().message).toBe(UNDER_REVIEW);
    expect((await complianceDaily(ctx.deps)).screening.hits).toBe(0);                  // raised once
  });

  it('monitors repayments: third-party payer, large overpayment, quick repayment and unidentified money', async () => {
    const ctx = await setup();
    const req = await paidOut(ctx);
    const imp = (lines: Record<string, unknown>[]) => ctx.app.inject({ method: 'POST', url: '/collections/import', headers: FIN, payload: { lines } });
    await imp([
      { bankRef: 'R1', valueDate: addDays(TODAY, 3), amount: req.advancePiastres / 100 + 60_000, narrative: `Repayment ${req.reference}`, payerName: 'Mostafa Ibrahim Trading' },
      { bankRef: 'U1', valueDate: TODAY, amount: 1_500_000, narrative: 'Transfer', payerName: 'Unknown Holdings' },
    ]);
    const r = await complianceDaily(ctx.deps);
    expect(r.monitoring.alerts).toBe(4);
    const rules = (await ctx.deps.store.amlAlerts.all()).map((a) => a.rule).sort();
    expect(rules).toEqual(['large_overpayment', 'large_unidentified', 'quick_repayment', 'third_party_payer']);
    expect((await complianceDaily(ctx.deps)).monitoring.alerts).toBe(0);
  });

  it('works alerts into a case; an STR approved by a second officer can freeze the company, and unfreezing takes two again', async () => {
    const ctx = await setup();
    const req = await paidOut(ctx);
    await ctx.app.inject({ method: 'POST', url: '/collections/import', headers: FIN,
      payload: { lines: [{ bankRef: 'R1', valueDate: TODAY, amount: 10_000, narrative: `Part ${req.reference}`, payerName: 'Someone Else Entirely' }] } });
    await complianceDaily(ctx.deps);
    const [a] = await ctx.deps.store.amlAlerts.all();
    expect((await ctx.app.inject({ method: 'POST', url: '/compliance/aml/cases', headers: staff('ops@t', 'operations'), payload: { alertIds: [a.id], note: 'Check payer' } })).statusCode).toBe(403);
    const c = (await ctx.app.inject({ method: 'POST', url: '/compliance/aml/cases', headers: C1, payload: { alertIds: [a.id], note: 'Payer unrelated to the SME or its buyer' } })).json();
    expect(c.ref).toMatch(/^CASE-/);
    expect((await ctx.deps.store.amlAlerts.get(a.id))!.status).toBe('in_case');
    expect((await ctx.deps.store.amlProfiles.get(ctx.smeId))!.factors.some((f) => f.factor === 'Open AML case')).toBe(true);

    const str = (await ctx.app.inject({ method: 'POST', url: `/compliance/aml/cases/${c.id}/str`, headers: C1,
      payload: { grounds: 'Repayment by an unrelated third party with no explanation from the SME.', freeze: true } })).json();
    expect((await approve(ctx, str.id)).statusCode).toBe(200);
    const filed = (await ctx.app.inject({ method: 'GET', url: `/compliance/aml/cases/${c.id}`, headers: C1 })).json();
    expect(filed).toMatchObject({ status: 'str_filed', str: { freeze: true, approvedBy: 'compliance2@tadfuq.test' } });
    expect((await ctx.deps.store.amlProfiles.get(ctx.smeId))!.status).toBe('frozen');
    await ctx.app.inject({ method: 'POST', url: `/compliance/aml/cases/${c.id}/str-reference`, headers: C1, payload: { emlcuRef: 'EMLCU-2026-0001' } });

    // A frozen company gets no new offers and its queued advances are not paid out.
    expect((await offer(ctx, 'INV-2026-102')).json().message).toBe(UNDER_REVIEW);
    const audit = (await ctx.deps.store.audit.all()).map((e) => e.action);
    expect(audit).toEqual(expect.arrayContaining(['aml.case_opened', 'aml.str_approved', 'aml.str_reference']));

    const un = (await ctx.app.inject({ method: 'POST', url: `/compliance/aml/profiles/${ctx.smeId}/freeze`, headers: C1, payload: { freeze: false, reason: 'EMLCU raised no objection' } })).json();
    await approve(ctx, un.id);
    // Unfrozen, but a filed STR makes the company high risk: it now needs enhanced due diligence.
    const after = (await ctx.deps.store.amlProfiles.get(ctx.smeId))!;
    expect(after).toMatchObject({ status: 'edd_required', level: 'high' });
    expect(after.frozen).toBeUndefined();
  });

  it('holds payouts of a company frozen after signing', async () => {
    const ctx = await setup();
    const o = (await offer(ctx)).json().offer;
    await signOffer(ctx.app, ctx.deps, ctx.smeId, o.id);
    const f = (await ctx.app.inject({ method: 'POST', url: `/compliance/aml/profiles/${ctx.smeId}/freeze`, headers: C1, payload: { freeze: true, reason: 'Adverse media about the owners' } })).json();
    await approve(ctx, f.id);
    const prep = await ctx.app.inject({ method: 'POST', url: '/payout-batches', headers: { ...FIN, 'idempotency-key': randomUUID() } });
    expect(prep.statusCode).toBe(409);
    expect(prep.json().message).toContain('Held by compliance');
  });
});

describe('complaints', () => {
  it('acknowledges at once, keeps internal notes private, answers, escalates on reopening and flags lateness once', async () => {
    const ctx = await setup();
    const { app, smeId } = ctx;
    const c = (await app.inject({ method: 'POST', url: `/smes/${smeId}/complaints`, headers: cust(smeId, 'v@sme', 'viewer'),
      payload: { category: 'fees_charges', title: 'Fee higher than shown', description: 'The fee on TQ-1234 was more than the offer said.', lang: 'ar', relatedReference: 'TQ-1234' } })).json();
    expect(c).toMatchObject({ status: 'open', level: 1 });
    expect(c.ref).toMatch(/^CMP-/);
    expect(sent(ctx).at(-1)!.text).toContain(c.ref);
    expect(sent(ctx).at(-1)!.text).toContain('استلمنا');

    await app.inject({ method: 'POST', url: `/complaints/${c.id}/notes`, headers: C1, payload: { text: 'Fee rounding issue in v0.2', toCustomer: false } });
    await app.inject({ method: 'POST', url: `/complaints/${c.id}/notes`, headers: C1, payload: { text: 'We are checking the fee and will reply soon.', toCustomer: true } });
    const mine = (await app.inject({ method: 'GET', url: `/smes/${smeId}/complaints`, headers: cust(smeId) })).json()[0];
    expect(mine.events.map((e: { kind: string }) => e.kind)).toEqual(['received', 'acknowledged', 'response']);
    expect(JSON.stringify(mine)).not.toContain('rounding');
    expect((await app.inject({ method: 'GET', url: '/complaints', headers: cust(smeId) })).statusCode).toBe(403);

    await app.inject({ method: 'POST', url: `/complaints/${c.id}/resolve`, headers: C1, payload: { outcome: 'upheld', response: 'The fee was wrong; we refunded EGP 100.', remedy: 'Refund EGP 100' } });
    const re = (await app.inject({ method: 'POST', url: `/smes/${smeId}/complaints/${c.id}/reopen`, headers: cust(smeId), payload: { reason: 'Refund not received' } })).json();
    expect(re).toMatchObject({ status: 'reopened', level: 2 });

    ctx.clock.today = addDays(TODAY, 40);
    expect((await complianceDaily(ctx.deps)).complaints.overdue).toBe(1);
    expect((await complianceDaily(ctx.deps)).complaints.overdue).toBe(0);
    expect((await app.inject({ method: 'GET', url: '/complaints', headers: staff('ro@t', 'readonly') })).json()[0].overdue).toBe(true);
  });
});

describe('regulatory reports', () => {
  it('generates the FRA portfolio report, needs a second person to approve it, then freezes it', async () => {
    const ctx = await setup();
    const { app } = ctx;
    const req = await paidOut(ctx);
    expect((await app.inject({ method: 'POST', url: '/compliance/reports', headers: C1, payload: { type: 'fra_portfolio', period: '2026-Q4' } })).statusCode).toBe(422);
    const r = (await app.inject({ method: 'POST', url: '/compliance/reports', headers: C1, payload: { type: 'fra_portfolio', period: '2026-11' } })).json();
    expect(r.data.activity).toMatchObject({ advancesPaidOut: 1, amountPaidOut: req.advancePiastres / 100 });
    expect(r.data.book.byGrade).toEqual({ [Object.keys(r.data.book.byGrade)[0]]: req.advancePiastres / 100 });
    const csv = (await app.inject({ method: 'GET', url: `/compliance/reports/${r.id}/csv`, headers: C1 })).body;
    expect(csv).toContain('activity.advancesPaidOut,1');

    const a = (await app.inject({ method: 'POST', url: `/compliance/reports/${r.id}/submit-for-approval`, headers: C1 })).json();
    expect((await app.inject({ method: 'POST', url: `/compliance/reports/${r.id}/submitted`, headers: C1, payload: { submissionRef: 'FRA-1' } })).statusCode).toBe(409);
    expect((await approve(ctx, a.id, C1)).json().error).toBe('four_eyes');
    expect((await approve(ctx, a.id)).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/compliance/reports', headers: C1, payload: { type: 'fra_portfolio', period: '2026-11' } })).statusCode).toBe(409);
    const done = (await app.inject({ method: 'POST', url: `/compliance/reports/${r.id}/submitted`, headers: C1, payload: { submissionRef: 'FRA-2026-11-001' } })).json();
    expect(done).toMatchObject({ status: 'submitted', approvedBy: 'compliance2@tadfuq.test', hash: r.hash });
  });

  it('drafts last month and the quarter on the first of the month', async () => {
    const ctx = await setup();
    ctx.clock.today = '2027-01-01';
    expect((await complianceReports(ctx.deps)).drafted).toEqual(['RPT-FRA_PORTFOLIO-2026-12', 'RPT-FRA_COMPLAINTS-2026-Q4', 'RPT-AML_SUMMARY-2026-Q4']);
  });
});

describe('data protection', () => {
  it('records consents, answers an access request with an export, and refuses erasure while records must be kept', async () => {
    const ctx = await setup();
    const { app, deps, smeId } = ctx;
    await deps.store.companyUsers.put({ id: deps.store.newId(), smeId, subject: 'owner@sme.test', phone: '+201001234567', fullName: 'Owner Name', role: 'owner', status: 'active', createdAt: TODAY, updatedAt: TODAY });
    const me = cust(smeId);
    expect((await app.inject({ method: 'POST', url: '/me/consents', headers: me, payload: { purpose: 'privacy_notice', granted: true, version: 'old' } })).statusCode).toBe(422);
    await app.inject({ method: 'POST', url: '/me/consents', headers: me, payload: { purpose: 'privacy_notice', granted: true, version: 'privacy-v1' } });
    await app.inject({ method: 'POST', url: '/me/consents', headers: me, payload: { purpose: 'marketing', granted: true, version: 'privacy-v1' } });
    await app.inject({ method: 'POST', url: '/me/consents', headers: me, payload: { purpose: 'marketing', granted: false, version: 'privacy-v1' } });
    const cons = (await app.inject({ method: 'GET', url: '/me/consents', headers: me })).json();
    expect(cons.privacyNotice.accepted).toBe(true);
    expect(cons.current.find((c: { purpose: string }) => c.purpose === 'marketing').granted).toBe(false);

    const acc = (await app.inject({ method: 'POST', url: '/me/data-requests', headers: me, payload: { type: 'access', details: 'Everything you hold about me' } })).json();
    expect(acc.ref).toMatch(/^DSR-/);
    await app.inject({ method: 'POST', url: `/compliance/data-requests/${acc.id}/complete`, headers: C1, payload: { response: 'Your data is ready to download.' } });
    const exp = (await app.inject({ method: 'GET', url: `/me/data-requests/${acc.id}/export`, headers: me })).json();
    expect(exp.profiles[0]).toMatchObject({ kind: 'company_user', fullName: 'Owner Name', role: 'owner' });
    expect(exp.consents).toHaveLength(3);
    expect((await app.inject({ method: 'GET', url: `/me/data-requests/${acc.id}/export`, headers: cust(smeId, 'someone@else') })).statusCode).toBe(404);

    await paidOut(ctx);
    const er = (await app.inject({ method: 'POST', url: '/me/data-requests', headers: me, payload: { type: 'erasure', details: 'Delete me' } })).json();
    const d = (await app.inject({ method: 'POST', url: `/compliance/data-requests/${er.id}/erasure`, headers: C1 })).json();
    expect(d.status).toBe('refused');
    expect(d.response).toContain('anti-money-laundering');
  });

  it('erases a person with no records to keep, after a second approval', async () => {
    const ctx = await setup();
    const { app, deps, smeId } = ctx;
    const other = await deps.store.smes.put({ ...(await deps.store.smes.get(smeId))!, id: deps.store.newId(), taxRegistrationNo: '322222222' });
    await deps.store.companyUsers.put({ id: deps.store.newId(), smeId: other.id, subject: 'leaver@x.test', phone: '+201009998887', fullName: 'Leaving User', role: 'viewer', status: 'active', createdAt: TODAY, updatedAt: TODAY });
    const h = cust(other.id, 'leaver@x.test', 'viewer');
    const er = (await app.inject({ method: 'POST', url: '/me/data-requests', headers: h, payload: { type: 'erasure', details: 'I left the company' } })).json();
    const d = (await app.inject({ method: 'POST', url: `/compliance/data-requests/${er.id}/erasure`, headers: C1 })).json();
    expect(d.request.status).toBe('erasure_pending_approval');
    await approve(ctx, d.approvalId);
    const [u] = await deps.store.companyUsers.bySme(other.id);
    expect(u).toMatchObject({ fullName: 'Erased user', phone: '+200000000000', status: 'removed' });
    expect((await app.inject({ method: 'GET', url: '/me/data-requests', headers: h })).json()[0].status).toBe('completed');
  });

  it('runs the 72-hour breach clock and the outsourcing register', async () => {
    const ctx = await setup();
    const { app } = ctx;
    const b = (await app.inject({ method: 'POST', url: '/compliance/breaches', headers: C1, payload: {
      discoveredAt: new Date(Date.now() - 80 * 3_600_000).toISOString(), description: 'A staff laptop with an export was stolen',
      dataCategories: ['names', 'mobile numbers'], recordsAffected: 120, containment: 'Disk encrypted; remote wipe sent' } })).json();
    expect(b.ref).toMatch(/^BRC-/);
    expect((await app.inject({ method: 'GET', url: '/compliance/breaches', headers: C1 })).json()[0].notificationOverdue).toBe(true);
    expect((await complianceDaily(ctx.deps)).privacy.overdueBreaches).toBe(1);
    expect((await app.inject({ method: 'POST', url: `/compliance/breaches/${b.id}`, headers: C1, payload: { close: true } })).statusCode).toBe(422);
    await app.inject({ method: 'POST', url: `/compliance/breaches/${b.id}`, headers: C1, payload: { pdpcRef: 'PDPC-2026-77', customersNotified: true } });
    expect((await app.inject({ method: 'POST', url: `/compliance/breaches/${b.id}`, headers: C1, payload: { close: true, lessons: 'No exports to laptops' } })).json().status).toBe('closed');

    const res0 = (await app.inject({ method: 'GET', url: '/compliance/data-residency', headers: FIN })).json();
    expect(res0.violations).toEqual([]);
    expect(res0.unnotified.length).toBeGreaterThan(0);                                 // critical vendors not yet notified to the FRA
    const v = (await app.inject({ method: 'POST', url: '/compliance/vendors', headers: C1, payload: {
      name: 'Global Mail SaaS', service: 'Email delivery', dataCategories: ['email addresses'], storesCustomerData: true, location: { country: 'IE' }, critical: false } })).json();
    await approve(ctx, v.id);
    const res = (await app.inject({ method: 'GET', url: '/compliance/data-residency', headers: FIN })).json();
    expect(res.violations).toEqual([expect.objectContaining({ vendor: 'Global Mail SaaS', problem: expect.stringContaining('Decree 139') })]);
  });
});
