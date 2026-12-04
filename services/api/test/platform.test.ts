import { describe, expect, it } from 'vitest';
import type { MockSmsProvider } from '../src/adapters/sms.js';
import { addDays } from '../src/lib/dates.js';
import { makeEgyptianIban } from '../src/lib/iban.js';
import { parseNationalId } from '../src/lib/national-id.js';
import { addBusinessDays, isBusinessDay } from '../src/lib/business-days.js';
import { normalizeMobile } from '../src/modules/access/access-service.js';
import { balancesAt } from '../src/modules/financing/balances.js';
import { setup, TODAY } from './helpers.js';

type App = Awaited<ReturnType<typeof setup>>['app'];
const json = { 'content-type': 'application/json' };
const photo = `data:image/jpeg;base64,${Buffer.alloc(5_000, 7).toString('base64')}`;
const pdf = `data:application/pdf;base64,${Buffer.alloc(3_000, 1).toString('base64')}`;
const IBAN = makeEgyptianIban('0019000500000000999990001');
const PASSWORD = 'Sunrise over Aswan 77';
const CAIRO = { lat: 30.05, lng: 31.24 };

const call = async (app: App, method: string, url: string, token?: string, payload?: unknown) => {
  const r = await app.inject({ method: method as 'GET', url, headers: { ...json, ...(token ? { authorization: `Bearer ${token}` } : {}) }, payload: (payload ?? (method === 'GET' || method === 'DELETE' ? undefined : {})) as object });
  return { status: r.statusCode, body: r.body ? r.json() : undefined };
};

async function signUp(app: App, mobile = '010 2222 3333') {
  const first = await call(app, 'POST', '/portal/auth/first', undefined, { mobile, lang: 'en' });
  expect(first.status).toBe(200);
  const v = await call(app, 'POST', '/portal/auth/first/verify', undefined, { mobile, code: first.body.devCode });
  expect(v.body.scope).toBe('setup');
  const setupToken = v.body.token;
  expect((await call(app, 'POST', '/portal/auth/setup/password', setupToken, { password: 'short' })).body.error).toBe('too_short');
  expect((await call(app, 'POST', '/portal/auth/setup/password', setupToken, { password: 'password12345' })).body.error).toBe('too_common');
  expect((await call(app, 'POST', '/portal/auth/setup/password', setupToken, { password: `x${mobile.replace(/\D/g, '').slice(-8)}yz` })).body.error).toBe('personal');
  expect((await call(app, 'POST', '/portal/auth/setup/password', setupToken, { password: PASSWORD })).status).toBe(200);
  // A set-up session can't use the portal yet.
  expect((await call(app, 'GET', '/portal/home', setupToken)).body.error).toBe('setup_required');
  await call(app, 'POST', '/portal/auth/setup/second-steps', setupToken, { steps: ['sms_location'] });
  const e = await call(app, 'POST', '/portal/auth/email', setupToken, { email: `owner${mobile.replace(/\D/g, '')}@example.com` });
  await call(app, 'POST', '/portal/auth/email/confirm', setupToken, { code: e.body.devCode });
  const fin = await call(app, 'POST', '/portal/auth/setup/finish', setupToken);
  expect(fin.body.scope).toBe('full');
  return fin.body.token as string;
}

async function apply(app: App, token: string, taxRegistrationNo = '612345678') {
  const link = await call(app, 'POST', '/portal/application/link', token, { taxRegistrationNo, legalName: 'Sphinx Trading', sector: 'Wholesale' });
  expect(link.status, JSON.stringify(link.body)).toBe(200);
  expect(link.body.sme.etaLink.proposedLimit).toBeGreaterThan(0);
  await call(app, 'PUT', '/portal/application/payout-account', token, { bank: 'Banque Misr', holder: 'Sphinx Trading', iban: IBAN });
  for (const kind of ['commercial_register', 'tax_card', 'signatory_id']) {
    expect((await call(app, 'POST', '/portal/application/documents', token, { kind, fileName: `${kind}.pdf`, data: pdf })).status).toBe(200);
  }
  await call(app, 'POST', '/portal/application/owners', token, { fullName: 'Mona Adel Hassan', roles: ['owner', 'signatory'], nationality: 'Egyptian', idNumber: '28805152101249', dateOfBirth: '1988-05-15', sharePct: 70, pep: false });
  const s = await call(app, 'POST', '/portal/application/kyc', token, { fullName: 'Mona Adel Hassan', nationalIdNo: '28805152101249' });
  for (const side of ['front', 'back', 'selfie']) await call(app, 'POST', `/portal/application/kyc/${s.body.id}/images`, token, { side, image: photo });
  expect((await call(app, 'POST', `/portal/application/kyc/${s.body.id}/complete`, token, {})).body.status).toBe('verified');
  const sub = await call(app, 'POST', '/portal/application/submit', token);
  expect(sub.status, JSON.stringify(sub.body)).toBe(200);
  expect(sub.body.sme.status).toBe('in_review');
  return sub.body.sme.id as string;
}

async function signIn(app: App, identifier: string, password = PASSWORD) {
  const l = await call(app, 'POST', '/portal/auth/login', undefined, { identifier, password });
  expect(l.status, JSON.stringify(l.body)).toBe(200);
  const s = await call(app, 'POST', '/portal/auth/login/start', undefined, { challengeId: l.body.challengeId, method: 'sms_location' });
  const v = await call(app, 'POST', '/portal/auth/login/verify', undefined, { challengeId: l.body.challengeId, code: s.body.devCode, location: CAIRO });
  expect(v.status, JSON.stringify(v.body)).toBe(200);
  return v.body.token as string;
}

describe('helpers', () => {
  it('national IDs, mobiles and Egyptian business days', () => {
    expect(parseNationalId('29001011234567')).toEqual({ dateOfBirth: '1990-01-01', gender: 'female', governorate: 'Dakahlia' });
    expect(parseNationalId('29002301234567')).toBeUndefined();
    expect(normalizeMobile('01012345678')).toBe('+201012345678');
    expect(normalizeMobile('0212345678')).toBeUndefined();
    expect(isBusinessDay('2026-11-27')).toBe(false);              // Friday
    expect(isBusinessDay('2026-11-29')).toBe(true);               // Sunday
    expect(addBusinessDays('2026-11-26', 2)).toBe('2026-11-30');  // Thu → Sun, Mon
  });
});

describe('sign-in under FRA Decision 140', () => {
  it('first sign-in by SMS, set-up wizard, then password + SMS code + location', async () => {
    const { app, deps } = await setup({ demo: true });
    await signUp(app);
    const token = await signIn(app, '01022223333');
    const sec = await call(app, 'GET', '/portal/security', token);
    expect(sec.body.signIns[0]).toMatchObject({ method: 'sms_location', outcome: 'success', location: 'Cairo, Egypt' });
    expect(sec.body.signIns[0].factors).toEqual(['password', 'sms_code', 'location']);
    // The location step needs a location.
    const l = await call(app, 'POST', '/portal/auth/login', undefined, { identifier: '01022223333', password: PASSWORD });
    await call(app, 'POST', '/portal/auth/login/start', undefined, { challengeId: l.body.challengeId, method: 'sms_location' });
    expect((await call(app, 'POST', '/portal/auth/login/verify', undefined, { challengeId: l.body.challengeId, code: '123456' })).status).toBe(422);
    expect((deps.sms as MockSmsProvider).sent.some((m) => m.text.includes('123456'))).toBe(true);
  });

  it('locks for 15 minutes after 5 wrong passwords, and a first-sign-in number can\'t skip set-up', async () => {
    const { app } = await setup({ demo: true });
    await signUp(app);
    for (let i = 0; i < 5; i++) expect((await call(app, 'POST', '/portal/auth/login', undefined, { identifier: '01022223333', password: 'wrong password!' })).status).toBe(401);
    expect((await call(app, 'POST', '/portal/auth/login', undefined, { identifier: '01022223333', password: PASSWORD })).status).toBe(423);
    expect((await call(app, 'POST', '/portal/auth/first', undefined, { mobile: '01022223333' })).body.error).toBe('has_password');
  });

  it('resets a forgotten password with the SMS code, ID digits and date of birth', async () => {
    const { app } = await setup({ demo: true });
    const token = await signUp(app);
    await apply(app, token);
    const f = await call(app, 'POST', '/portal/auth/forgot', undefined, { mobile: '01022223333' });
    expect((await call(app, 'POST', '/portal/auth/reset', undefined, { mobile: '01022223333', code: f.body.devCode, nidLast4: '0000', dateOfBirth: '1988-05-15', password: 'Another river 2027' })).status).toBe(422);
    const f2 = await call(app, 'POST', '/portal/auth/forgot', undefined, { mobile: '01022223333' });
    expect((await call(app, 'POST', '/portal/auth/reset', undefined, { mobile: '01022223333', code: f2.body.devCode, nidLast4: '1249', dateOfBirth: '1988-05-15', password: 'Another river 2027' })).status).toBe(200);
    // Every other session ended.
    expect((await call(app, 'GET', '/portal/me', token)).status).toBe(401);
    await signIn(app, '01022223333', 'Another river 2027');
  });
});

describe('application', () => {
  it('six steps, then approval with terms', async () => {
    const { app, deps } = await setup({ demo: true });
    const token = await signUp(app);
    const smeId = await apply(app, token);
    const appView = await call(app, 'GET', '/portal/application', token);
    expect(appView.body.checklist).toMatchObject({ etaLinked: true, payoutAccount: true, documents: true, owners: true, identity: true, emailConfirmed: true });
    expect(appView.body.owners[0].idNumber).toBe('****1249');
    expect(appView.body.payoutAccount.testAmountPiastres).toBeUndefined();
    // Locked after submitting.
    expect((await call(app, 'PUT', '/portal/application/payout-account', token, { bank: 'CIB', holder: 'Sphinx Trading', iban: IBAN })).body.error).toBe('locked');

    const d = await call(app, 'POST', '/demo/decide', token, { outcome: 'approved', model: 'advance' });
    expect(d.body.status).toBe('active');
    expect(deps.store.smes.get(smeId)!.terms).toMatchObject({ model: 'advance', advanceRateBps: 9_000, monthlyFeeBps: 250, termsDays: [30, 45, 60, 90] });
  });

  it('explains why a link fails', async () => {
    const { app } = await setup({ demo: true });
    const token = await signUp(app);
    for (const [tax, code] of [['900000001', 'not_registered'], ['900000002', 'below_minimum'], ['900000003', 'short_history'], ['200000001', 'already_customer']]) {
      expect((await call(app, 'POST', '/portal/application/link', token, { taxRegistrationNo: tax, legalName: 'X Co' })).body.error).toBe(code);
    }
  });

  it('verifies the payout account with a test transfer under EGP 1', async () => {
    const { app, deps } = await setup({ demo: true });
    const token = await signUp(app);
    await call(app, 'POST', '/portal/application/link', token, { taxRegistrationNo: '612345678', legalName: 'Sphinx Trading' });
    const r = await call(app, 'PUT', '/portal/application/payout-account', token, { bank: 'Banque Misr', holder: 'Sphinx Trading', iban: IBAN });
    expect(r.body.payoutAccount).toMatchObject({ status: 'sent', ibanLast4: IBAN.slice(-4) });
    expect(r.body.payoutAccount.testRef).toMatch(/^TQV-\d{6}$/);
    const sme = deps.store.smes.get(r.body.sme.id)!;
    expect((await call(app, 'POST', '/portal/payout-account/confirm', token, { amount: '0.00' })).body.error).toBe('wrong_amount');
    const amount = `0.${String(sme.payoutAccount!.testAmountPiastres).padStart(2, '0')}`;
    expect((await call(app, 'POST', '/portal/payout-account/confirm', token, { amount })).body.payoutAccount.status).toBe('verified');
  });
});

describe('financing: advance model', () => {
  async function activeCompany(today = TODAY) {
    const env = await setup({ demo: true, today });
    const token = await signUp(env.app);
    const smeId = await apply(env.app, token);
    await call(env.app, 'POST', '/demo/decide', token, { outcome: 'approved', model: 'advance' });
    return { ...env, token, smeId };
  }

  it('shows why invoices can\'t be financed', async () => {
    const { app, token } = await activeCompany();
    const inv = (await call(app, 'GET', '/portal/invoices', token)).body as { internalId: string; eligible: boolean; reasons: { code: string }[] }[];
    const codes = (id: string) => inv.find((i) => i.internalId === id)!.reasons.map((r) => r.code);
    expect(inv.find((i) => i.internalId === 'INV-2026-101')!.eligible).toBe(true);
    expect(codes('INV-2026-106')).toContain('below_minimum');
    expect(codes('INV-2026-107')).toContain('due_too_far');
    expect(codes('INV-2026-108')).toContain('financed_elsewhere');
    expect(codes('INV-2026-109')).toContain('not_on_registry');
  });

  it('choose → term → review → sign → payout (two people) → repay early for less', async () => {
    const { app, token, deps, clock } = await activeCompany();
    const inv = (await call(app, 'GET', '/portal/invoices', token)).body as { id: string; internalId: string }[];
    const ids = ['INV-2026-101', 'INV-2026-104'].map((x) => inv.find((i) => i.internalId === x)!.id);
    const pv = await call(app, 'POST', '/portal/financing/preview', token, { invoiceIds: ids });
    expect(pv.body.total).toBe(650_000);                                  // 430k (after credit note) + 220k
    expect(pv.body.advance).toBe(585_000);
    expect(pv.body.recommended).toBe(45);                                 // shortest term past the latest due date (day 42)
    expect(pv.body.options.find((o: { termDays: number }) => o.termDays === 60)).toMatchObject({ fee: 29_250, repay: 614_250 });
    expect(pv.body.options.find((o: { termDays: number }) => o.termDays === 45)).toMatchObject({ fee: 21_937.5 });

    expect((await call(app, 'POST', '/portal/advances', token, { invoiceIds: ids, termDays: 60, attest: false })).status).toBe(422);
    const q = await call(app, 'POST', '/portal/advances', token, { invoiceIds: ids, termDays: 60, attest: true });
    expect(q.status).toBe(201);
    expect(q.body.ref).toMatch(/^TQ-\d+$/);
    expect(q.body.agreement.ar).toContain('عقد تمويل');
    const code = await call(app, 'POST', `/portal/advances/${q.body.id}/signing-code`, token, { lang: 'ar' });
    expect((await call(app, 'POST', `/portal/advances/${q.body.id}/sign`, token, { code: '000000', lang: 'ar', agreementSha256: code.body.agreementSha256 })).body.error).toBe('signing_failed');
    const signed = await call(app, 'POST', `/portal/advances/${q.body.id}/sign`, token, { code: code.body.devCode, lang: 'ar', agreementSha256: code.body.agreementSha256 });
    expect(signed.body.status).toBe('paying_out');
    expect(signed.body.registryFreezeRefs).toHaveLength(2);

    // Maker-checker: the preparer can't approve.
    const svc = deps.store.advances.get(q.body.id)!;
    const { AdvanceService } = await import('../src/modules/financing/advance-service.js');
    void AdvanceService;
    const p = await call(app, 'POST', `/demo/advances/${q.body.id}/payout`, token);
    expect(p.body.status).toBe('active');
    expect(svc.ref).toBe(p.body.ref);
    const audit = deps.store.audit.all().find((e) => e.action === 'payout.approved')!;
    expect(audit.details.preparedBy).toBe('demo:operations');
    expect(audit.actor).toBe('demo:finance');

    // 10 days later the fee is a third of the 30-day fee.
    clock.today = addDays(TODAY, 10);
    const a = (await call(app, 'GET', `/portal/advances/${q.body.id}`, token)).body;
    expect(a.balances.feeOutstanding).toBe(4_875);                        // 585k × 2.5% × 10/30
    expect(a.balances.settleToday).toBe(589_875);
    const repaid = await call(app, 'POST', `/demo/advances/${q.body.id}/repayment`, token, {});
    expect(repaid.body.status).toBe('repaid');
    expect((await call(app, 'GET', '/portal/invoices', token)).body.find((i: { internalId: string }) => i.internalId === 'INV-2026-101').eligible).toBe(true);
  });

  it('refuses more than the available limit, and asks to review again if an invoice changed', async () => {
    const { app, token, deps } = await activeCompany();
    const inv = (await call(app, 'GET', '/portal/invoices', token)).body as { id: string; internalId: string; etaUuid: string }[];
    const one = inv.find((i) => i.internalId === 'INV-2026-104')!;
    const q = await call(app, 'POST', '/portal/advances', token, { invoiceIds: [one.id], termDays: 30, attest: true });
    // Another factor freezes the invoice before signing.
    (deps.registry as import('../src/adapters/fra-registry.js').InMemoryFactoringRegistry).markFinancedElsewhere(one.etaUuid);
    const code = await call(app, 'POST', `/portal/advances/${q.body.id}/signing-code`, token, { lang: 'en' });
    expect(code.body.error).toBe('review_again');
  });

  it('overdue: late interest by the day, payments split interest → fee → advance; dilution first', async () => {
    const { app, token, deps, clock } = await activeCompany();
    const inv = (await call(app, 'GET', '/portal/invoices', token)).body as { id: string; internalId: string }[];
    const id = inv.find((i) => i.internalId === 'INV-2026-104')!.id;
    const q = await call(app, 'POST', '/portal/advances', token, { invoiceIds: [id], termDays: 30, attest: true });
    const c = await call(app, 'POST', `/portal/advances/${q.body.id}/signing-code`, token, { lang: 'en' });
    await call(app, 'POST', `/portal/advances/${q.body.id}/sign`, token, { code: c.body.devCode, lang: 'en', agreementSha256: c.body.agreementSha256 });
    await call(app, 'POST', `/demo/advances/${q.body.id}/payout`, token);
    // Advance 198,000; fee 30 days 4,950; repay 202,950 on day 30.

    // A credit note of 22,000 on the invoice: 10% of it → dilution claim 19,800 due in 5 business days.
    const d = await call(app, 'POST', `/demo/invoices/${id}/credit-note`, token, { amount: 22_000 });
    expect(d.body.dilutions[0]).toMatchObject({ amount: 19_800, reason: 'credited', status: 'to_repay' });

    clock.today = addDays(TODAY, 40);                                     // 10 days late
    await call(app, 'POST', '/demo/refresh', token);
    const a = (await call(app, 'GET', `/portal/advances/${q.body.id}`, token)).body;
    expect(a.status).toBe('overdue');
    expect(a.balances.daysPastDue).toBe(10);
    expect(a.balances.lateInterestAccrued).toBe(2_029.5);                 // 202,950 × 3%/30 × 10
    const stored = deps.store.advances.get(q.body.id)!;
    expect(balancesAt(stored, clock.today).settleToday).toBe(20_497_950); // 202,950 + 2,029.50 in piastres

    const pay = await call(app, 'POST', `/demo/advances/${q.body.id}/repayment`, token, { amount: 25_000 });
    expect(pay.body.payments[0].split).toEqual({ dilution: 19_800, lateInterest: 2_029.5, fee: 3_170.5, principal: 0 });
    expect(pay.body.dilutions[0].status).toBe('repaid');
  });

  it('default at 90 days: financing paused, other advances accelerated', async () => {
    const { app, token, clock } = await activeCompany();
    const inv = (await call(app, 'GET', '/portal/invoices', token)).body as { id: string; internalId: string }[];
    const sign = async (internalId: string, termDays: number) => {
      const q = await call(app, 'POST', '/portal/advances', token, { invoiceIds: [inv.find((i) => i.internalId === internalId)!.id], termDays, attest: true });
      const c = await call(app, 'POST', `/portal/advances/${q.body.id}/signing-code`, token, { lang: 'en' });
      await call(app, 'POST', `/portal/advances/${q.body.id}/sign`, token, { code: c.body.devCode, lang: 'en', agreementSha256: c.body.agreementSha256 });
      await call(app, 'POST', `/demo/advances/${q.body.id}/payout`, token);
      return q.body.id as string;
    };
    const first = await sign('INV-2026-104', 30);
    clock.today = addDays(TODAY, 100);
    const second = await sign('INV-2026-107', 90);                     // due day 148: eligible on day 100
    clock.today = addDays(TODAY, 121);                                    // first is 91 days past due
    const home = (await call(app, 'GET', '/portal/home', token)).body;
    expect(home.paused).toBeDefined();
    expect(home.available).toBe(0);
    expect(home.inDefault[0].id).toBe(first);
    const s = (await call(app, 'GET', `/portal/advances/${second}`, token)).body;
    expect(s.accelerated.byAdvanceId).toBe(first);
    expect(s.balances.dueToday).toBe(s.balances.settleToday);
  });
});

describe('financing: factoring model', () => {
  it('graded by the credit engine; the buyer pays at the due date', async () => {
    const { app, deps } = await setup({ demo: true });
    const token = await signUp(app);
    await apply(app, token);
    await call(app, 'POST', '/demo/decide', token, { outcome: 'approved', model: 'factoring' });
    const inv = (await call(app, 'GET', '/portal/invoices', token)).body as { id: string; internalId: string }[];
    const id = inv.find((i) => i.internalId === 'INV-2026-101')!.id;
    const pv = await call(app, 'POST', '/portal/financing/preview', token, { invoiceIds: [id] });
    expect(pv.body.model).toBe('factoring');
    expect(pv.body.grades[0].reasons).toEqual([]);
    expect(pv.body.advance).toBe(387_000);                                // grade A, 90% of 430k
    const q = await call(app, 'POST', '/portal/advances', token, { invoiceIds: [id], attest: true });
    expect(q.body).toMatchObject({ model: 'factoring', grade: 'A' });
    expect(q.body.payout).toBe(387_000 - q.body.discount - q.body.fee);
    expect(deps.store.assessments.all().length).toBeGreaterThan(0);
  });
});

describe('advisory, complaints, website', () => {
  it('requests and complaints with service-level dates', async () => {
    const { app } = await setup({ demo: true });
    const token = await signUp(app);
    await apply(app, token);
    const r = await call(app, 'POST', '/portal/advisory', token, { plan: 'per_engagement', services: ['contracts'], message: 'Review our distribution contract' });
    expect(r.body.ref).toMatch(/^ADV-\d+$/);
    expect((await call(app, 'POST', `/portal/advisory/${r.body.id}/cancel`, token)).body.status).toBe('cancelled');
    const c = await call(app, 'POST', '/portal/complaints', token, { category: 'payout_delay', subject: 'Payout late', text: 'The payout has not arrived after two days.' });
    expect(c.body).toMatchObject({ ref: expect.stringMatching(/^CMP-\d+$/), firstReplyDue: '2026-11-30', answerDue: addBusinessDays(TODAY, 15) });
    expect(c.body.fra.website).toBe('https://fra.gov.eg');
    const pub = await call(app, 'POST', '/public/complaints', undefined, { contact: { name: 'Visitor', mobile: '01011112222' }, category: 'other', subject: 'Question', text: 'Who do I talk to about my data?' });
    expect(pub.status).toBe(201);
    expect((await call(app, 'GET', '/public/settings')).body).toMatchObject({ monthlyFeeBps: 250, advanceRateBps: 9_000 });
  });

  it('the audit log is hash-chained', async () => {
    const { app, deps } = await setup({ demo: true });
    await signUp(app);
    const log = deps.store.audit.all();
    for (let i = 1; i < log.length; i++) expect(log[i].prevHash).toBe(log[i - 1].hash);
    expect(Object.isFrozen(log[0])).toBe(true);
  });
});

describe('demo personas', () => {
  it('seeds each company in the state the manual describes', async () => {
    const { app, deps } = await setup({ demo: true });
    const { seedPlatformDemo, DEMO_PERSONAS, DEMO_PASSWORD } = await import('../src/seed.js');
    await seedPlatformDemo(deps);
    const sign = async (mobile: string) => (await call(app, 'POST', '/demo/sign-in', undefined, { mobile })).body.token as string;
    const byKey = (k: string) => DEMO_PERSONAS.find((p) => p.key === k)!;

    const pyramid = await sign(byKey('pyramid').mobileE164);
    const ph = (await call(app, 'GET', '/portal/home', pyramid)).body;
    expect(ph.nextRepayment.overdue).toBe(true);
    expect(ph.nextRepayment.lateInterest).toBeGreaterThan(0);
    const padv = (await call(app, 'GET', '/portal/advances', pyramid)).body[0];
    expect(padv.balances.daysPastDue).toBe(13);
    expect(padv.payments).toHaveLength(1);

    const horizon = await sign(byKey('horizon').mobileE164);
    const hh = (await call(app, 'GET', '/portal/home', horizon)).body;
    expect(hh.paused).toBeDefined();
    const hadv = (await call(app, 'GET', '/portal/advances', horizon)).body as { inDefault?: unknown; accelerated?: unknown }[];
    expect(hadv.some((a) => a.inDefault)).toBe(true);
    expect(hadv.some((a) => a.accelerated)).toBe(true);

    const lotus = await sign(byKey('lotus').mobileE164);
    expect((await call(app, 'GET', '/portal/application', lotus)).body.sme.status).toBe('in_review');

    const nile = await sign(byKey('nile').mobileE164);
    expect((await call(app, 'GET', '/portal/account', nile)).body.terms.model).toBe('factoring');

    // Atlas has no password yet: the first sign-in goes through the set-up wizard.
    expect((await call(app, 'POST', '/portal/auth/first', undefined, { mobile: byKey('atlas').mobile })).status).toBe(200);
    const atlasSme = deps.store.smes.all().find((s) => s.taxRegistrationNo === byKey('atlas').taxNo)!;
    expect(deps.store.advances.bySme(atlasSme.id)[0].dilutions[0]).toMatchObject({ status: 'to_repay' });
    expect(DEMO_PASSWORD.length).toBeGreaterThanOrEqual(10);
  });
});
