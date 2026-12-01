import { describe, expect, it } from 'vitest';
import type { MockSmsProvider } from '../src/adapters/sms.js';
import { makeEgyptianIban } from '../src/lib/iban.js';
import { parseNationalId } from '../src/lib/national-id.js';
import { normalizeMobile } from '../src/modules/auth/auth-service.js';
import { setup } from './helpers.js';

const json = { 'content-type': 'application/json' };
// A small but valid JPEG-sized payload for the mock e-KYC provider.
const photo = `data:image/jpeg;base64,${Buffer.alloc(5_000, 7).toString('base64')}`;
const IBAN = makeEgyptianIban('0019000500000000999990001');

async function registerAndVerify(app: Awaited<ReturnType<typeof setup>>['app']) {
  const reg = await app.inject({ method: 'POST', url: '/auth/register', headers: json, payload: { fullName: 'Mona Adel', mobile: '010 1234 5678', email: 'Mona@Example.com', password: 'secret-pass-1' } });
  expect(reg.statusCode).toBe(201);
  const { userId, devCode } = reg.json();
  const ver = await app.inject({ method: 'POST', url: '/auth/verify-otp', headers: json, payload: { userId, code: devCode } });
  expect(ver.statusCode).toBe(200);
  return { userId, token: ver.json().token as string, auth: { ...json, authorization: `Bearer ${ver.json().token}` } };
}

describe('helpers', () => {
  it('reads Egyptian national IDs and mobiles', () => {
    expect(parseNationalId('29001011234567')).toEqual({ dateOfBirth: '1990-01-01', gender: 'female', governorate: 'Dakahlia' });
    expect(parseNationalId('30502152101248')?.gender).toBe('female');
    expect(parseNationalId('29002301234567')).toBeUndefined();     // 30 February
    expect(parseNationalId('29001019934567')).toBeUndefined();     // no governorate 99
    expect(normalizeMobile('01012345678')).toBe('+201012345678');
    expect(normalizeMobile('+20 115 123 4567')).toBe('+201151234567');
    expect(normalizeMobile('0212345678')).toBeUndefined();         // landline
  });
});

describe('portal sign-up', () => {
  it('registers with an SMS code, then signs in', async () => {
    const { app, deps } = await setup({ demo: true });
    const { auth } = await registerAndVerify(app);
    expect((deps.sms as MockSmsProvider).sent[0].text).toContain('123456');
    const me = await app.inject({ method: 'GET', url: '/me', headers: auth });
    expect(me.json().user).toMatchObject({ fullName: 'Mona Adel', mobile: '+201012345678', email: 'mona@example.com', mobileVerified: true });
    expect(me.json().user.passwordHash).toBeUndefined();

    const bad = await app.inject({ method: 'POST', url: '/auth/login', headers: json, payload: { identifier: '01012345678', password: 'wrong' } });
    expect(bad.statusCode).toBe(401);
    const ok = await app.inject({ method: 'POST', url: '/auth/login', headers: json, payload: { identifier: 'mona@example.com', password: 'secret-pass-1' } });
    expect(ok.statusCode).toBe(200);
  });

  it('rejects wrong codes and locks after five tries', async () => {
    const { app } = await setup({ demo: true });
    const { userId } = (await app.inject({ method: 'POST', url: '/auth/register', headers: json, payload: { fullName: 'Ali Hassan', mobile: '01112345678', email: 'ali@example.com', password: 'secret-pass-1' } })).json();
    for (let i = 0; i < 5; i++) {
      expect((await app.inject({ method: 'POST', url: '/auth/verify-otp', headers: json, payload: { userId, code: '000000' } })).statusCode).toBe(422);
    }
    expect((await app.inject({ method: 'POST', url: '/auth/verify-otp', headers: json, payload: { userId, code: '123456' } })).statusCode).toBe(429);
  });

  it('never returns the code outside demo mode', async () => {
    const { app } = await setup();
    const res = await app.inject({ method: 'POST', url: '/auth/register', headers: json, payload: { fullName: 'Ali Hassan', mobile: '01112345678', email: 'ali@example.com', password: 'secret-pass-1' } });
    expect(res.json().devCode).toBeUndefined();
  });
});

describe('full onboarding journey (demo mode)', () => {
  it('company → e-KYC → ETA + bank → financing offer', async () => {
    const { app, deps } = await setup({ demo: true });
    const { auth } = await registerAndVerify(app);

    const sme = await app.inject({ method: 'POST', url: '/smes', headers: auth, payload: { legalName: 'Mona Foods', taxRegistrationNo: '512345678', commercialRegistryNo: '98765', payoutIban: IBAN } });
    expect(sme.statusCode).toBe(201);
    const smeId = sme.json().id;
    expect((await app.inject({ method: 'GET', url: '/me', headers: auth })).json().sme.id).toBe(smeId);

    // e-KYC
    const bad = await app.inject({ method: 'POST', url: `/smes/${smeId}/kyc/sessions`, headers: auth, payload: { fullName: 'Mona Adel', nationalIdNo: '123' } });
    expect(bad.statusCode).toBe(422);
    const s = await app.inject({ method: 'POST', url: `/smes/${smeId}/kyc/sessions`, headers: auth, payload: { fullName: 'Mona Adel', nationalIdNo: '28805152101249' } });
    expect(s.statusCode).toBe(201);
    const sid = s.json().id;
    expect(s.json().nationalIdNo).toBe('**********1249');
    for (const side of ['front', 'back', 'selfie']) {
      const r = await app.inject({ method: 'POST', url: `/kyc/sessions/${sid}/images`, headers: auth, payload: { side, image: photo } });
      expect(r.statusCode).toBe(200);
    }
    const done = await app.inject({ method: 'POST', url: `/kyc/sessions/${sid}/complete`, headers: auth, payload: {} });
    expect(done.json(), done.body).toMatchObject({ status: 'verified' });
    expect(done.json().result.extracted).toMatchObject({ dateOfBirth: '1988-05-15', governorate: 'Giza', gender: 'female' });
    expect(done.json().documents[0].sha256).toBeUndefined();

    // ETA + bank: a year of history, past invoices matched to bank credits
    const conn = await app.inject({ method: 'POST', url: `/smes/${smeId}/eta/connect`, headers: auth, payload: { clientId: 'cid', clientSecret: 'secret' } });
    expect(conn.statusCode).toBe(200);
    expect(conn.json().sync.created).toBeGreaterThan(20);
    expect(conn.json().reconcile.matched).toBe(15);
    expect(conn.json().sme).toMatchObject({ etaConnected: true, kycStatus: 'verified' });
    const bal = await app.inject({ method: 'GET', url: `/smes/${smeId}/bank/balance`, headers: auth });
    expect(bal.json().balance).toBe(150_000);

    const inv = (await app.inject({ method: 'GET', url: `/smes/${smeId}/invoices?direction=receivable`, headers: auth })).json();
    const target = inv.find((i: { internalId: string }) => i.internalId === 'INV-2026-101');
    expect(target.net).toBe(430_000);                                  // 450k less the 20k credit note
    const offer = await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: auth, payload: { invoiceIds: [target.id] } });
    expect(offer.statusCode).toBe(201);
    const list = (await app.inject({ method: 'GET', url: `/smes/${smeId}/factoring`, headers: auth })).json();
    expect(list[0].invoices[0].internalId).toBe('INV-2026-101');
    expect(list[0].assessments[0].grade).toBeDefined();

    const activity = (await app.inject({ method: 'GET', url: `/smes/${smeId}/activity`, headers: auth })).json();
    expect(activity.some((a: { action: string; actor: string }) => a.action === 'kyc.completed' && a.actor === 'ekyc:mock-ekyc')).toBe(true);
    expect(activity.some((a: { actor: string }) => a.actor === 'user:mona@example.com')).toBe(true);
    expect(deps.store.invoices.bySme(smeId).every((i) => i.etaUuid.startsWith('demo-512345678'))).toBe(true);
  });

  it('rejects identity when the civil-status check fails', async () => {
    const { app } = await setup({ demo: true });
    const { auth } = await registerAndVerify(app);
    const smeId = (await app.inject({ method: 'POST', url: '/smes', headers: auth, payload: { legalName: 'Mona Foods', taxRegistrationNo: '512345678', payoutIban: IBAN } })).json().id;
    const sid = (await app.inject({ method: 'POST', url: `/smes/${smeId}/kyc/sessions`, headers: auth, payload: { fullName: 'Mona Adel', nationalIdNo: '29001011234567' } })).json().id;
    for (const side of ['front', 'back', 'selfie']) await app.inject({ method: 'POST', url: `/kyc/sessions/${sid}/images`, headers: auth, payload: { side, image: photo } });
    const done = await app.inject({ method: 'POST', url: `/kyc/sessions/${sid}/complete`, headers: auth, payload: {} });
    expect(done.json().status).toBe('rejected');
    expect((await app.inject({ method: 'GET', url: `/smes/${smeId}`, headers: auth })).json().kycStatus).toBe('rejected');
  });

  it('refuses tiny or non-image photos', async () => {
    const { app } = await setup({ demo: true });
    const { auth } = await registerAndVerify(app);
    const smeId = (await app.inject({ method: 'POST', url: '/smes', headers: auth, payload: { legalName: 'Mona Foods', taxRegistrationNo: '512345678' } })).json().id;
    const sid = (await app.inject({ method: 'POST', url: `/smes/${smeId}/kyc/sessions`, headers: auth, payload: { fullName: 'Mona Adel', nationalIdNo: '28805152101249' } })).json().id;
    const tiny = await app.inject({ method: 'POST', url: `/kyc/sessions/${sid}/images`, headers: auth, payload: { side: 'front', image: 'data:image/jpeg;base64,AAAA' } });
    expect(tiny.statusCode).toBe(422);
    const pdf = await app.inject({ method: 'POST', url: `/kyc/sessions/${sid}/images`, headers: auth, payload: { side: 'front', image: 'data:application/pdf;base64,AAAA' } });
    expect(pdf.statusCode).toBe(422);
  });
});
