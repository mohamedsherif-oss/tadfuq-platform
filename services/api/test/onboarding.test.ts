import { describe, expect, it } from 'vitest';
import type { MockDirectory } from '../src/adapters/directory.js';
import type { EtaDocumentSummary, MockEtaClient } from '../src/adapters/eta.js';
import type { MockPaymentProvider } from '../src/adapters/payments.js';
import type { MockSms } from '../src/adapters/sms.js';
import type { Deps } from '../src/app.js';
import { sendPayoutVerifications } from '../src/jobs/handlers.js';
import { addDays } from '../src/lib/dates.js';
import { makeEgyptianIban } from '../src/lib/iban.js';
import { DEV_ONLY_KEY, FieldCipher } from '../src/lib/secrets.js';
import { setup, staff, TODAY } from './helpers.js';

const TAX = '512345678';
const PDF = Buffer.from('%PDF-1.4\n% demo extract\n').toString('base64');
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString('base64');
const CSV = Buffer.from('Date,Description,Debit,Credit,Balance\n2026-10-15,Collections,,900000.00,1150000.00\n').toString('base64');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).toString('base64');

/** A signed-in customer by dev headers; company access comes from Tadfuq's records. */
const user = (subject: string, phone: string, name = 'Amira Hassan') => ({
  'content-type': 'application/json', 'x-actor': subject, 'x-realm': 'customers', 'x-phone': phone, 'x-name': name,
});
const OWNER = user('kc-owner', '+201001112223');

/** `months` monthly invoices of `each` EGP, plus a credit note, issued by TAX. */
function etaDocs(months: number, each: number): EtaDocumentSummary[] {
  const docs: EtaDocumentSummary[] = [];
  for (let m = 0; m < months; m++) {
    docs.push({ uuid: `app-${TAX}-${m}`, internalId: `S-${m}`, typeName: 'I', status: 'Valid', issuerId: TAX, issuerName: 'Sinai Foods SAE',
      receiverId: '300000001', receiverName: 'Delta Hypermarkets (demo)', dateTimeIssued: `${addDays(TODAY, -30 * m - 5)}T09:00:00Z`, total: each, paymentTermsDays: 60 });
  }
  docs.push({ uuid: `app-${TAX}-cn`, typeName: 'C', status: 'Valid', issuerId: TAX, issuerName: 'Sinai Foods SAE', receiverId: '300000001',
    receiverName: 'Delta Hypermarkets (demo)', dateTimeIssued: `${addDays(TODAY, -20)}T09:00:00Z`, total: 100_000, referencesUuid: `app-${TAX}-1` });
  return docs;
}

async function apply(months = 10, each = 1_000_000) {
  const ctx = await setup();
  (ctx.deps.eta as MockEtaClient).setTaxpayer('sinai', etaDocs(months, each));
  const res = await ctx.app.inject({ method: 'POST', url: '/applications', headers: OWNER,
    payload: { taxRegistrationNo: TAX, etaClientId: 'sinai', etaClientSecret: 's', consent: true } });
  return { ...ctx, res, smeId: res.json().smeId as string };
}

const sentAmount = async (deps: Deps, smeId: string) =>
  `0.${new FieldCipher(DEV_ONLY_KEY).decrypt((await deps.store.payoutVerifications.bySme(smeId))[0].amountEnc).padStart(2, '0')}`;

const owners60_40 = [
  { fullName: 'Amira Hassan', nationality: 'EG', idType: 'national_id', idNumber: '29001011234567', dateOfBirth: '1990-01-01', sharePercent: 60, roles: ['shareholder', 'director', 'signatory'], pep: false },
  { fullName: 'Karim Adel', nationality: 'EG', idType: 'national_id', idNumber: '28505151200015', dateOfBirth: '1985-05-15', sharePercent: 40, roles: ['shareholder'], pep: false },
];
const idPhotos = { frontJpegBase64: JPG, backJpegBase64: JPG, selfieJpegBase64: JPG };

describe('sign-up', () => {
  it('creates the account after an SMS code, with the realm password policy', async () => {
    const { app, deps } = await setup({ seed: false });
    expect((await app.inject({ method: 'POST', url: '/signup/start', payload: { phone: '01001112223' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/signup/start', payload: { phone: '+201001112223', lang: 'ar' } })).statusCode).toBe(200);
    const code = (deps.sms as MockSms).lastCodeFor('+201001112223')!;
    const base = { phone: '+201001112223', fullName: 'Amira Hassan', email: 'amira@sinai.test' };
    expect((await app.inject({ method: 'POST', url: '/signup/complete', payload: { ...base, code: code === '000000' ? '111111' : '000000', password: 'Nile river at dawn 2026' } })).json().error).toBe('wrong_code');
    expect((await app.inject({ method: 'POST', url: '/signup/complete', payload: { ...base, code, password: 'short' } })).json().message).toMatch(/minimum length 10/);
    const ok = await app.inject({ method: 'POST', url: '/signup/complete', payload: { ...base, code, password: 'Nile river at dawn 2026' } });
    expect(ok.statusCode).toBe(201);
    expect((deps.directory as MockDirectory).users.get('+201001112223')!.subject).toBe(ok.json().subject);
    // The code is single use.
    expect((await app.inject({ method: 'POST', url: '/signup/complete', payload: { ...base, code, password: 'Nile river at dawn 2026' } })).json().error).toBe('code_expired');
  });
});

describe('applying: ETA link and proposed limit', () => {
  it('reads 12 months of e-invoices, proposes 25% of turnover rounded down to EGP 50k, and opens a draft', async () => {
    const { app, deps, res, smeId } = await apply(10, 1_000_000);
    expect(res.statusCode).toBe(201);
    // 10 × 1,000,000 − 100,000 credit note = 9.9m; 25% = 2,475,000 → rounded down to 2,450,000.
    expect(res.json()).toMatchObject({ legalName: 'Sinai Foods SAE', status: 'draft', canSubmit: false,
      steps: { eta: { done: true, turnover12mPiastres: 990_000_000, invoiceCount12m: 10, monthsHistory: 10, proposedLimit: 2_450_000 } } });
    expect(res.json().blocking).toEqual(['payoutAccount', 'documents', 'owners', 'identity']);
    expect((await deps.store.invoices.bySme(smeId)).length).toBe(11);
    // The applicant is the owner, from Tadfuq's records: no company header needed.
    expect((await app.inject({ method: 'GET', url: `/smes/${smeId}/application`, headers: OWNER })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/smes/${smeId}/application`, headers: user('kc-stranger', '+201009999999') })).statusCode).toBe(403);
  });

  it('says why a business cannot apply', async () => {
    const { app, deps } = await setup();
    const eta = deps.eta as MockEtaClient;
    eta.setTaxpayer('small', etaDocs(10, 300_000));
    eta.setTaxpayer('young', etaDocs(4, 3_000_000));
    const post = (clientId: string, taxRegistrationNo = TAX) => app.inject({ method: 'POST', url: '/applications', headers: OWNER,
      payload: { taxRegistrationNo, etaClientId: clientId, etaClientSecret: 's', consent: true } });
    expect((await post('small')).json().message).toMatch(/at least EGP 5,000,000 a year/);
    expect((await post('young')).json().message).toMatch(/At least 6 months/);
    expect((await post('invalid')).json().message).toMatch(/could not sign in to the e-invoicing portal/);
    expect((await post('x', '200000001')).statusCode).toBe(409);                    // the demo SME already has an account
    expect((await app.inject({ method: 'POST', url: '/applications', headers: staff(), payload: { taxRegistrationNo: TAX, etaClientId: 'x', etaClientSecret: 's', consent: true } })).statusCode).toBe(403);
  });
});

describe('the application, step by step', () => {
  it('goes from draft to submitted, then locks', async () => {
    const { app, deps, smeId } = await apply();
    const url = (p: string) => `/smes/${smeId}${p}`;

    // Payout account and its test transfer
    expect((await app.inject({ method: 'PUT', url: url('/application/payout-account'), headers: OWNER, payload: { bank: 'CIB', accountHolder: 'Sinai Foods SAE', iban: 'EG12' } })).statusCode).toBe(422);
    const iban = makeEgyptianIban('0010000100000000555566667');
    const pa = await app.inject({ method: 'PUT', url: url('/application/payout-account'), headers: OWNER, payload: { bank: 'CIB', accountHolder: 'Sinai Foods SAE', iban } });
    expect(pa.json()).toMatchObject({ status: 'pending_send', ibanLast4: iban.slice(-4) });
    expect(pa.json().code).toMatch(/^LFV-[A-Z2-9]{6}$/);
    expect(await sendPayoutVerifications(deps)).toEqual({ sent: 1, failed: 0 });
    const transfer = (deps.payments as MockPaymentProvider).submitted.at(-1)!;
    expect(transfer).toMatchObject({ debit: { kind: 'tadfuq_account', account: 'operating' }, creditIban: iban, narrative: pa.json().code });
    expect(transfer.amountPiastres).toBeGreaterThan(0);
    expect(transfer.amountPiastres).toBeLessThan(100);
    expect((deps.sms as MockSms).sent.at(-1)!.text).toContain(pa.json().code);
    const amount = await sentAmount(deps, smeId);
    const wrong = amount === '0.01' ? '0.02' : '0.01';
    expect((await app.inject({ method: 'POST', url: url('/payout-verification/confirm'), headers: OWNER, payload: { amount: wrong } })).json().message).toMatch(/4 attempt/);
    expect((await app.inject({ method: 'POST', url: url('/payout-verification/confirm'), headers: OWNER, payload: { amount } })).json().status).toBe('verified');
    const staffView = (await app.inject({ method: 'GET', url: url('/payout-verification'), headers: staff('c@t', 'credit') })).json();
    expect(Object.keys(staffView).sort()).toEqual(['attemptsLeft', 'code', 'expiresAt', 'ibanLast4', 'sentAt', 'status']);   // never the amount

    // Documents
    const doc = (docType: string, dataBase64: string, contentType: string, issuedOn?: string) =>
      app.inject({ method: 'POST', url: url('/documents'), headers: OWNER, payload: { docType, fileName: `${docType}.x`, contentType, dataBase64, issuedOn } });
    expect((await doc('tax_card', JPG, 'application/pdf')).json().message).toMatch(/does not match/);
    expect((await doc('commercial_register', PDF, 'application/pdf', addDays(TODAY, -120))).json().message).toMatch(/last 3 months/);
    expect((await doc('commercial_register', PDF, 'application/pdf', addDays(TODAY, -10))).statusCode).toBe(201);
    expect((await doc('tax_card', PNG, 'image/png')).statusCode).toBe(201);
    const idDoc = (await doc('signatory_national_id', JPG, 'image/jpeg')).json();
    expect(idDoc.storageKey).toBeUndefined();
    await doc('signatory_national_id', JPG, 'image/jpeg');                       // a replacement supersedes the first
    expect((await doc('tax_card', CSV, 'text/csv')).json().message).toMatch(/bank statements only/);
    expect((await doc('bank_statement', CSV, 'text/csv')).statusCode).toBe(201);
    expect((await app.inject({ method: 'GET', url: url('/application'), headers: OWNER })).json().steps.documents).toMatchObject({ done: true, missing: [] });
    const opened = await app.inject({ method: 'GET', url: `/documents/${idDoc.id}/content`, headers: staff('kyc@t', 'credit') });
    expect(opened.headers['content-type']).toBe('image/jpeg');
    expect(opened.rawPayload.equals(Buffer.from(JPG, 'base64'))).toBe(true);
    expect((await deps.store.audit.all()).some((e) => e.action === 'document.viewed' && e.actor === 'kyc@t')).toBe(true);

    // Owners and controllers: every shareholder, 100% in total
    const put = (owners: unknown[]) => app.inject({ method: 'PUT', url: url('/owners'), headers: OWNER, payload: { owners } });
    expect((await put([{ ...owners60_40[0], dateOfBirth: '1991-01-01' }])).json().message).toMatch(/does not match the national ID/);
    expect((await put([{ ...owners60_40[0], sharePercent: 70 }, owners60_40[1]])).json().message).toMatch(/more than 100%/);
    expect((await put([owners60_40[0]])).json().totalSharePercent).toBe(60);
    expect((await app.inject({ method: 'GET', url: url('/application'), headers: OWNER })).json().steps.owners.done).toBe(false);
    const saved = (await put(owners60_40)).json();
    expect(saved.totalSharePercent).toBe(100);
    expect(saved.owners[1]).toMatchObject({ idLast4: '0015', sharePercent: 40 });
    expect(JSON.stringify(saved)).not.toContain('28505151200015');              // ID numbers are never returned

    // The signatory's identity
    const verify = (nationalId: string, photos = idPhotos) => app.inject({ method: 'POST', url: url('/identity'), headers: OWNER, payload: { nationalId, fullName: 'أميرة حسن', ...photos } });
    expect((await verify('12345')).statusCode).toBe(422);
    expect((await verify('29001011200007')).json()).toMatchObject({ status: 'not_verified', attemptsLeft: 2 });
    expect((await verify('29001011234567')).json()).toMatchObject({ status: 'verified', dateOfBirth: '1990-01-01' });

    // Submit
    const before = (deps.sms as MockSms).sent.length;
    const submitted = (await app.inject({ method: 'POST', url: url('/submit'), headers: OWNER })).json();
    expect(submitted).toMatchObject({ status: 'in_review', blocking: [] });
    expect((deps.sms as MockSms).sent.slice(before).some((m) => m.text.includes('we received the application'))).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/applications', headers: staff('c@t', 'credit') })).json().map((a: { smeId: string }) => a.smeId)).toContain(smeId);

    // Locked after submitting
    expect((await put(owners60_40)).statusCode).toBe(409);
    expect((await app.inject({ method: 'PUT', url: url('/application/payout-account'), headers: OWNER, payload: { bank: 'NBE', accountHolder: 'Sinai Foods SAE', iban } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: url('/submit'), headers: OWNER })).statusCode).toBe(409);
  });

  it('allows three identity attempts in 24 hours', async () => {
    const { app, smeId } = await apply();
    const bad = () => app.inject({ method: 'POST', url: `/smes/${smeId}/identity`, headers: OWNER,
      payload: { nationalId: '29001011200007', fullName: 'أميرة حسن', ...idPhotos } });
    for (let i = 0; i < 3; i++) expect((await bad()).json().status).toBe('not_verified');
    expect((await bad()).statusCode).toBe(429);
  });

  it('fails a test transfer after five wrong amounts', async () => {
    const { app, deps, smeId } = await apply();
    await app.inject({ method: 'PUT', url: `/smes/${smeId}/application/payout-account`, headers: OWNER,
      payload: { bank: 'CIB', accountHolder: 'Sinai Foods SAE', iban: makeEgyptianIban('0010000100000000555566667') } });
    await sendPayoutVerifications(deps);
    const right = await sentAmount(deps, smeId);
    const wrong = right === '0.01' ? '0.02' : '0.01';
    for (let i = 0; i < 5; i++) await app.inject({ method: 'POST', url: `/smes/${smeId}/payout-verification/confirm`, headers: OWNER, payload: { amount: wrong } });
    expect((await app.inject({ method: 'GET', url: `/smes/${smeId}/payout-verification`, headers: OWNER })).json()).toMatchObject({ status: 'failed', attemptsLeft: 0 });
    expect((await app.inject({ method: 'POST', url: `/smes/${smeId}/payout-verification/confirm`, headers: OWNER, payload: { amount: right } })).statusCode).toBe(409);
    // A credit officer starts a new one.
    expect((await app.inject({ method: 'POST', url: `/smes/${smeId}/payout-verification/restart`, headers: staff('c@t', 'credit') })).json().status).toBe('pending_send');
  });
});

describe('team', () => {
  it('lets the owner invite users with a role; the invitation is claimed on sign-in', async () => {
    const { app, deps, smeId } = await apply();
    const FM = user('kc-fm', '+201112223334', 'Omar Fathy');
    const inv = await app.inject({ method: 'POST', url: `/smes/${smeId}/users`, headers: OWNER, payload: { phone: '+201112223334', fullName: 'Omar Fathy', role: 'finance_manager' } });
    expect(inv.json()).toMatchObject({ status: 'invited', role: 'finance_manager', joined: false });
    expect((deps.sms as MockSms).sent.at(-1)!.to).toBe('+201112223334');
    expect((await app.inject({ method: 'POST', url: `/smes/${smeId}/users`, headers: OWNER, payload: { phone: '+201112223334', fullName: 'Omar', role: 'viewer' } })).statusCode).toBe(409);

    // Before signing in with that phone, no access. /me claims the invitation.
    expect((await app.inject({ method: 'GET', url: `/smes/${smeId}/application`, headers: FM })).statusCode).toBe(403);
    const me = (await app.inject({ method: 'GET', url: '/me', headers: FM })).json();
    expect(me.companies).toEqual([expect.objectContaining({ smeId, roles: ['finance_manager'] })]);

    // A finance manager prepares but can't submit or manage users.
    expect((await app.inject({ method: 'POST', url: `/smes/${smeId}/documents`, headers: FM,
      payload: { docType: 'tax_card', fileName: 't.png', contentType: 'image/png', dataBase64: PNG } })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: `/smes/${smeId}/submit`, headers: FM })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/smes/${smeId}/users`, headers: FM, payload: { phone: '+201112220000', fullName: 'X Y Z', role: 'owner' } })).statusCode).toBe(403);

    const users = (await app.inject({ method: 'GET', url: `/smes/${smeId}/users`, headers: OWNER })).json();
    const ownerRow = users.find((u: { role: string }) => u.role === 'owner');
    const fmRow = users.find((u: { role: string }) => u.role === 'finance_manager');
    expect(fmRow.joined).toBe(true);
    // The last owner can't step down or be removed.
    expect((await app.inject({ method: 'PATCH', url: `/smes/${smeId}/users/${ownerRow.id}`, headers: OWNER, payload: { role: 'viewer' } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'DELETE', url: `/smes/${smeId}/users/${ownerRow.id}`, headers: OWNER })).statusCode).toBe(409);
    expect((await app.inject({ method: 'PATCH', url: `/smes/${smeId}/users/${fmRow.id}`, headers: OWNER, payload: { role: 'viewer' } })).json().role).toBe('viewer');
    expect((await app.inject({ method: 'POST', url: `/smes/${smeId}/documents`, headers: FM,
      payload: { docType: 'other', fileName: 'o.png', contentType: 'image/png', dataBase64: PNG } })).statusCode).toBe(403);
    await app.inject({ method: 'DELETE', url: `/smes/${smeId}/users/${fmRow.id}`, headers: OWNER });
    expect((await app.inject({ method: 'GET', url: `/smes/${smeId}/application`, headers: FM })).statusCode).toBe(403);
  });
});

describe('payout-account change after onboarding', () => {
  it('starts a new test transfer and tells every user once a second person approves', async () => {
    const { app, deps, smeId } = await setup();
    const now = new Date().toISOString();
    await deps.store.companyUsers.put({ id: deps.store.newId(), smeId, subject: 'kc-o', phone: '+201001110000', fullName: 'Owner', role: 'owner', status: 'active', createdAt: now, updatedAt: now });
    const iban = makeEgyptianIban('0019000500000000777700001');
    const { id } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/payout-account`, headers: staff('officer@t', 'credit'),
      payload: { iban, signedRequestRef: 'LTR-9', bank: 'NBE', accountHolder: 'Nile Snacks Co.' } })).json();
    await app.inject({ method: 'POST', url: `/approvals/${id}/decide`, headers: staff('head@t', 'head_of_credit'), payload: { decision: 'approve' } });
    const v = (await deps.store.payoutVerifications.bySme(smeId))[0];
    expect(v).toMatchObject({ iban, status: 'pending_send' });
    expect((deps.sms as MockSms).sent.some((m) => m.to === '+201001110000' && m.text.includes(iban.slice(-4)))).toBe(true);
  });
});
