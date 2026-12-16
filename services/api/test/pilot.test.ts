import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import type { Deps } from '../src/app.js';
import { SimulatedEtaClient } from '../src/adapters/eta.js';
import { setup, staff } from './helpers.js';
import { JPG, PDF, PNG } from './applicant.js';
import { sendPayoutVerifications } from '../src/jobs/handlers.js';
import { makeEgyptianIban } from '../src/lib/iban.js';

const decode = (h: unknown) => JSON.parse(Buffer.from(String(h), 'base64url').toString('utf8')) as { kind: string; to: string; text: string }[];

describe('pilot mode', () => {
  it('refuses SHOW_SIMULATED and simulated ETA in production', () => {
    const base = { NODE_ENV: 'production', AUTH_MODE: 'keycloak', FIELD_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
      DATABASE_URL: 'postgres://x', REDIS_URL: 'redis://x', DOCUMENT_DIR: '/tmp/d', ETA_MODE: 'live' };
    expect(() => loadConfig({ ...base, SHOW_SIMULATED: 'true' })).toThrow(/never production/);
    expect(() => loadConfig({ ...base, ETA_MODE: 'simulated' })).toThrow(/ETA_MODE=live/);
  });

  it('a real applicant signs up, applies on simulated ETA data and sees what simulated services sent', async () => {
    const t = await setup({ seed: false });
    t.deps.config.pilot.showSimulated = true;
    const eta = new SimulatedEtaClient();
    (t.deps as Deps).eta = eta;
    const app = buildApp(t.deps); await app.ready();

    // Sign-up code: the simulated SMS comes back to the caller in a header.
    const start = await app.inject({ method: 'POST', url: '/signup/start', payload: { phone: '+201055501234', lang: 'en' } });
    expect(start.statusCode).toBe(200);
    const notices = decode(start.headers['x-tadfuq-simulated']);
    expect(notices[0]).toMatchObject({ kind: 'sms', to: '+201055501234' });
    expect(notices[0].text).toMatch(/\b\d{6}\b/);

    // Settings tell the web apps to show the pilot banner.
    const settings = (await app.inject({ method: 'GET', url: '/settings' })).json();
    expect(settings).toMatchObject({ pilot: true });
    expect(settings.simulated).toContain('eta');

    // Application: simulated ETA needs the legal name, then finds 18 months of invoices.
    const h = { 'x-actor': 'pilot-owner', 'x-realm': 'customers', 'x-phone': '+201055501234', 'x-name': 'Pilot Owner', 'x-second-factor': 'sms' };
    const noName = await app.inject({ method: 'POST', url: '/applications', headers: h,
      payload: { taxRegistrationNo: '412345678', etaClientId: 'c1', etaClientSecret: 's1', consent: true } });
    expect(noName.statusCode).toBe(422);
    const res = await app.inject({ method: 'POST', url: '/applications', headers: h,
      payload: { taxRegistrationNo: '412345678', etaClientId: 'c1', etaClientSecret: 's1', consent: true, legalName: 'Pilot Foods SAE' } });
    expect(res.statusCode).toBe(201);
    const appl = res.json();
    expect(appl.legalName).toBe('Pilot Foods SAE');
    expect(appl.steps.eta.done).toBe(true);
    expect(appl.steps.eta.monthsHistory).toBeGreaterThanOrEqual(6);
    expect(appl.steps.eta.proposedLimit).toBeGreaterThan(0);
    await app.close();
  });

  it('sends no header when pilot display is off', async () => {
    const t = await setup({ seed: false });
    const app = buildApp(t.deps); await app.ready();
    const start = await app.inject({ method: 'POST', url: '/signup/start', payload: { phone: '+201055501235', lang: 'ar' } });
    expect(start.headers['x-tadfuq-simulated']).toBeUndefined();
    expect((await app.inject({ method: 'GET', url: '/settings' })).json()).toEqual({ pilot: false, financing: true, simulated: [] });
    await app.close();
  });
});

describe('pilot journey to a credit limit', () => {
  it('goes from application to an approved facility on simulated services', async () => {
    const t = await setup({ seed: false });
    t.deps.config.pilot.showSimulated = true;
    (t.deps as Deps).eta = new SimulatedEtaClient(t.deps.today);
    const app = buildApp(t.deps); await app.ready();
    const owner = { 'content-type': 'application/json', 'x-actor': 'pilot-2', 'x-realm': 'customers', 'x-phone': '+201055507777', 'x-name': 'Amira Hassan', 'x-second-factor': 'sms' };
    const created = await app.inject({ method: 'POST', url: '/applications', headers: owner,
      payload: { taxRegistrationNo: '498765432', etaClientId: 'pilot-eta', etaClientSecret: 's', consent: true, legalName: 'Amira Foods SAE' } });
    expect(created.statusCode).toBe(201);
    const smeId = created.json().smeId as string;
    const url = (p: string) => `/smes/${smeId}${p}`;
    const call = async (method: 'POST' | 'PUT' | 'GET', path: string, payload?: unknown, headers: Record<string, string> = owner) => {
      const r = await app.inject({ method, url: path.startsWith('/') && !path.startsWith('/smes') && !path.startsWith('/credit') && !path.startsWith('/approvals') ? url(path) : path, headers, payload: payload as object });
      if (r.statusCode >= 300) throw new Error(`${method} ${path}: ${r.body}`);
      return r;
    };
    await call('PUT', '/application/payout-account', { bank: 'CIB', accountHolder: 'Amira Foods SAE', iban: makeEgyptianIban('0010000100000000555566668') });
    await sendPayoutVerifications(t.deps);
    const status = (await call('GET', '/payout-verification')).json();
    expect(status.simulatedAmount).toMatch(/^0\.\d\d$/);
    expect((await call('POST', '/payout-verification/confirm', { amount: status.simulatedAmount })).json().status).toBe('verified');
    const doc = (docType: string, dataBase64: string, contentType: string, issuedOn?: string) =>
      call('POST', '/documents', { docType, fileName: `${docType}.x`, contentType, dataBase64, issuedOn });
    await doc('commercial_register', PDF, 'application/pdf', t.deps.today());
    await doc('tax_card', PNG, 'image/png');
    await doc('signatory_national_id', JPG, 'image/jpeg');
    await doc('bank_statement', PDF, 'application/pdf');
    await call('PUT', '/owners', { owners: [{ fullName: 'Amira Hassan', nationality: 'EG', idType: 'national_id', idNumber: '29001011234567',
      dateOfBirth: '1990-01-01', sharePercent: 100, roles: ['shareholder', 'director', 'signatory'], pep: false }] });
    expect((await call('POST', '/identity', { nationalId: '29001011234567', fullName: 'Amira Hassan', frontJpegBase64: JPG, backJpegBase64: JPG, selfieJpegBase64: JPG })).json().status).toBe('verified');
    expect((await call('POST', '/submit')).json().status).toBe('in_review');

    const OFFICER = staff('officer@tadfuq.test', 'credit');
    const HEAD = staff('head@tadfuq.test', 'head_of_credit');
    const review = (await call('POST', url('/credit-reviews'), {}, OFFICER)).json();
    expect(review.hardStops).toEqual([]);
    const limit = Math.floor(review.ruleLimit / 1000) * 1000;
    expect(limit).toBeGreaterThan(0);
    const { approvalId } = (await call('POST', `/credit-reviews/${review.id}/propose`, { decision: 'approve', limit, note: 'Pilot applicant, simulated data' }, OFFICER)).json();
    expect((await call('POST', `/approvals/${approvalId}/decide`, { decision: 'approve', reason: 'ok' }, HEAD)).json().status).toBe('approved');
    expect((await call('GET', url('/facility'))).json()).toMatchObject({ status: 'active', limit });

    // Before the licence, financing stays closed even with a limit.
    t.deps.config.financingEnabled = false;
    const inv = (await t.deps.store.invoices.bySme(smeId))[0];
    const closed = await app.inject({ method: 'POST', url: url('/factoring/quote'), headers: owner, payload: { invoiceIds: [inv.id], route: 'undisclosed' } });
    expect(closed.statusCode).toBe(409);
    expect(closed.json().error).toBe('financing_not_open');
    await app.close();
  });
});
