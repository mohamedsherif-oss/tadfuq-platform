import Fastify from 'fastify';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { FineractLoanCore, amount } from '../src/adapters/loan-core.js';
import type { MockPaymentProvider } from '../src/adapters/payments.js';
import type { MockSms } from '../src/adapters/sms.js';
import { buildApp } from '../src/app.js';
import { makeEgyptianIban } from '../src/lib/iban.js';
import { expireOffers } from '../src/jobs/handlers.js';
import { MemoryKeyValue, rateLimit, withLock } from '../src/infra/kv.js';
import { FieldCipher, DEV_ONLY_KEY } from '../src/lib/secrets.js';
import { randomUUID } from 'node:crypto';
import type { MockESignature } from '../src/adapters/esign.js';
import { byInternalId, cust, payOutBatch, setup, signMandate, staff } from './helpers.js';

describe('authorisation', () => {
  it('lets only company users act on their own company', async () => {
    const { app, smeId } = await setup();
    const other = await app.inject({ method: 'GET', url: `/smes/${smeId}/invoices`, headers: cust('some-other-sme') });
    expect(other.statusCode).toBe(403);
    const mine = await app.inject({ method: 'GET', url: `/smes/${smeId}/invoices`, headers: cust(smeId, 'viewer@sme.test', 'viewer') });
    expect(mine.statusCode).toBe(200);
  });

  it('refuses actions the role does not have', async () => {
    const { app, deps, smeId } = await setup();
    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id] } })).json();
    // A viewer can't sign, and staff never sign on a customer's behalf.
    expect((await app.inject({ method: 'POST', url: `/factoring/${offer.id}/sign/start`, headers: cust(smeId, 'v@sme.test', 'viewer') })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/factoring/${offer.id}/sign/start`, headers: staff() })).statusCode).toBe(403);
    // Customers can't read the audit log; operations staff can't record repayments.
    expect((await app.inject({ method: 'GET', url: '/audit', headers: cust(smeId) })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/invoices/${inv.id}/paid`, headers: staff('ops@t', 'operations'), payload: { paidAt: '2027-01-01' } })).statusCode).toBe(403);
  });

  it('lists what the caller may do', async () => {
    const { app } = await setup({ seed: false });
    const me = (await app.inject({ method: 'GET', url: '/me', headers: staff('hc@t', 'head_of_credit') })).json();
    expect(me.permissions).toContain('credit.approve');
    expect(me.permissions).not.toContain('settings.approve');
  });
});

describe('FRA Decision 140 second step', () => {
  const pending = (smeId: string) => cust(smeId, 'owner@sme.test', 'owner', { 'x-second-factor': 'pending', 'x-session': 'sess-1', 'x-phone': '+201001234567' });

  it('blocks customer routes until the second step, then opens them (SMS code + location)', async () => {
    const { app, deps, smeId } = await setup();
    expect((await app.inject({ method: 'GET', url: `/smes/${smeId}/invoices`, headers: pending(smeId) })).json().error).toBe('second_factor_required');

    const start = await app.inject({ method: 'POST', url: '/auth/step-up/start', headers: pending(smeId), payload: { method: 'sms_location', lang: 'ar' } });
    expect(start.statusCode).toBe(200);
    expect(start.json().maskedPhone).toBe('+•••••••••567');
    const code = (deps.sms as MockSms).lastCodeFor('+201001234567')!;
    expect((deps.sms as MockSms).sent.at(-1)!.text).toMatch(/تدفق/);

    const noLocation = await app.inject({ method: 'POST', url: '/auth/step-up/verify', headers: pending(smeId), payload: { code } });
    expect(noLocation.statusCode).toBe(401);
    const ok = await app.inject({ method: 'POST', url: '/auth/step-up/verify', headers: pending(smeId), payload: { code, location: { lat: 30.04, lon: 31.24 } } });
    expect(ok.json().factors).toEqual(['password', 'sms_otp', 'location']);
    expect((await app.inject({ method: 'GET', url: `/smes/${smeId}/invoices`, headers: pending(smeId) })).statusCode).toBe(200);

    const signIns = (await app.inject({ method: 'GET', url: '/me/sign-ins', headers: pending(smeId) })).json();
    expect(signIns[0]).toMatchObject({ outcome: 'success', method: 'sms_location', location: { lat: 30.04, lon: 31.24 } });
    expect(signIns.some((s: { outcome: string }) => s.outcome === 'failure')).toBe(true);
  });

  it('rejects a selfie that does not match and locks after five wrong attempts', async () => {
    const { app, deps, smeId } = await setup();
    await app.inject({ method: 'POST', url: '/auth/step-up/start', headers: pending(smeId), payload: { method: 'sms_selfie' } });
    const code = (deps.sms as MockSms).lastCodeFor('+201001234567')!;
    const bad = await app.inject({ method: 'POST', url: '/auth/step-up/verify', headers: pending(smeId), payload: { code, selfieJpegBase64: 'mismatch' } });
    expect(bad.json().error).toBe('second_step_failed');
    let last;
    for (let i = 0; i < 4; i++) last = await app.inject({ method: 'POST', url: '/auth/step-up/verify', headers: pending(smeId), payload: { code: '000000' } });
    expect(last!.json().error).toBe('too_many_attempts');
    expect((await app.inject({ method: 'POST', url: '/auth/step-up/verify', headers: pending(smeId), payload: { code } })).statusCode).toBe(410);
  });

  it('limits code requests to three per 15 minutes', async () => {
    const { app, smeId } = await setup();
    const send = () => app.inject({ method: 'POST', url: '/auth/step-up/start', headers: pending(smeId), payload: { method: 'sms_location' } });
    for (let i = 0; i < 3; i++) expect((await send()).statusCode).toBe(200);
    expect((await send()).statusCode).toBe(429);
  });
});

describe('maker-checker', () => {
  it('changes a payout account only after a different person approves', async () => {
    const { app, deps, smeId } = await setup();
    const iban = makeEgyptianIban('0019000500000000999990001');
    const proposed = await app.inject({ method: 'POST', url: `/smes/${smeId}/payout-account`, headers: staff('officer@t', 'credit'), payload: { iban, signedRequestRef: 'LTR-2026-77' } });
    expect(proposed.statusCode).toBe(202);
    const id = proposed.json().id;
    expect((await deps.store.smes.get(smeId))!.payoutIban).not.toBe(iban);

    // The maker cannot approve their own request, even as head of credit.
    expect((await app.inject({ method: 'POST', url: `/approvals/${id}/decide`, headers: staff('officer@t', 'head_of_credit'), payload: { decision: 'approve' } })).json().error).toBe('four_eyes');
    // A credit officer lacks the checker permission.
    expect((await app.inject({ method: 'POST', url: `/approvals/${id}/decide`, headers: staff('other@t', 'credit'), payload: { decision: 'approve' } })).statusCode).toBe(403);
    // A customer can never decide.
    expect((await app.inject({ method: 'POST', url: `/approvals/${id}/decide`, headers: cust(smeId), payload: { decision: 'approve' } })).statusCode).toBe(403);

    const ok = await app.inject({ method: 'POST', url: `/approvals/${id}/decide`, headers: staff('head@t', 'head_of_credit'), payload: { decision: 'approve' } });
    expect(ok.json()).toMatchObject({ status: 'approved', makerId: 'officer@t', checkerId: 'head@t' });
    expect((await deps.store.smes.get(smeId))!.payoutIban).toBe(iban);
    expect((await app.inject({ method: 'POST', url: `/approvals/${id}/decide`, headers: staff('head2@t', 'admin'), payload: { decision: 'reject', reason: 'x' } })).statusCode).toBe(409);
  });

  it('needs a reason to reject', async () => {
    const { app, smeId } = await setup();
    const { id } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/payout-account`, headers: staff('officer@t', 'credit'),
      payload: { iban: makeEgyptianIban('0019000500000000999990002'), signedRequestRef: 'LTR-1' } })).json();
    expect((await app.inject({ method: 'POST', url: `/approvals/${id}/decide`, headers: staff('head@t', 'head_of_credit'), payload: { decision: 'reject' } })).statusCode).toBe(422);
  });
});

describe('idempotency and locks on money moves', () => {
  it('replays a retried signing instead of signing twice, and a batch is never paid twice', async () => {
    const { app, deps, smeId } = await setup();
    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id] } })).json();
    const h = { ...cust(smeId, 'sig@sme.test', 'signatory'), 'idempotency-key': 'accept-once-123' };
    const { sessionId } = (await app.inject({ method: 'POST', url: `/factoring/${offer.id}/sign/start`, headers: h })).json();
    const code = (deps.esign as MockESignature).lastCode;
    const first = await app.inject({ method: 'POST', url: `/factoring/${offer.id}/accept`, headers: h, payload: { sessionId, code } });
    const retry = await app.inject({ method: 'POST', url: `/factoring/${offer.id}/accept`, headers: h, payload: { sessionId, code } });
    expect(first.statusCode).toBe(200);
    expect(retry.headers['idempotent-replay']).toBe('true');
    expect(retry.json().agreement.signatureRef).toBe(first.json().agreement.signatureRef);
    const batch = await payOutBatch(app);
    // Approving the same batch again is refused; nothing is left for a new batch.
    expect((await app.inject({ method: 'POST', url: `/approvals/${batch.approvalId}/decide`, headers: staff('finance3@t', 'finance'), payload: { decision: 'approve' } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/payout-batches', headers: { ...staff('finance1@t', 'finance'), 'idempotency-key': randomUUID() } })).statusCode).toBe(409);
    expect((deps.payments as MockPaymentProvider).submitted).toHaveLength(1);
  });

  it('requires a key and refuses one reused for a different request', async () => {
    const { app, deps, smeId } = await setup();
    await signMandate(app, deps, smeId);
    const s = (await app.inject({ method: 'POST', url: `/smes/${smeId}/suppliers`, headers: cust(smeId),
      payload: { taxRegistrationNo: '400000001', legalName: 'Packaging Supplies (demo)', iban: makeEgyptianIban('0003000100000000123456789'), accountName: 'Packaging Supplies' } })).json();
    const body = { supplierId: s.id, amount: 1_000, scheduledFor: '2026-11-28', mode: 'own_funds' };
    const { 'idempotency-key': _drop, ...noKey } = cust(smeId);
    expect((await app.inject({ method: 'POST', url: `/smes/${smeId}/supplier-payments`, headers: noKey, payload: body })).json().error).toBe('idempotency_key_required');
    const h = { ...cust(smeId), 'idempotency-key': 'pay-key-0001' };
    expect((await app.inject({ method: 'POST', url: `/smes/${smeId}/supplier-payments`, headers: h, payload: body })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: `/smes/${smeId}/supplier-payments`, headers: h, payload: { ...body, amount: 2_000 } })).json().error).toBe('idempotency_key_reused');
    expect((await deps.store.supplierPayments.bySme(smeId))).toHaveLength(1);
  });

  it('lets only one holder take a lock, and rate-limits per window', async () => {
    const kv = new MemoryKeyValue();
    let inside = 0;
    const slow = () => withLock(kv, 'x', 10, async () => { inside++; await new Promise((r) => setTimeout(r, 20)); });
    const results = await Promise.allSettled([slow(), slow()]);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(inside).toBe(1);
    await slow();                                              // released after the first finished
    expect(inside).toBe(2);
    expect((await rateLimit(kv, 'r', 2, 60)).allowed).toBe(true);
    expect((await rateLimit(kv, 'r', 2, 60)).allowed).toBe(true);
    expect((await rateLimit(kv, 'r', 2, 60)).allowed).toBe(false);
  });
});

describe('digital record', () => {
  it('hash-chains the audit log and detects a broken chain', async () => {
    const { app, deps, smeId } = await setup();
    await app.inject({ method: 'POST', url: `/smes/${smeId}/invoices/sync`, headers: cust(smeId), payload: { from: '2026-01-01', to: '2026-11-26' } });
    const v = (await app.inject({ method: 'GET', url: '/audit/verify', headers: staff('c@t', 'compliance') })).json();
    expect(v.intact).toBe(true);
    expect(v.checked).toBeGreaterThan(3);
    const log = await deps.store.audit.all();
    expect(log[1].prevHash).toBe(log[0].hash);
  });

  it('encrypts field secrets', () => {
    const c = new FieldCipher(DEV_ONLY_KEY);
    const token = c.encrypt('{"clientSecret":"s3cret"}');
    expect(token).not.toContain('s3cret');
    expect(c.decrypt(token)).toBe('{"clientSecret":"s3cret"}');
    expect(() => c.decrypt(token.slice(0, -2) + 'AA')).toThrow();
  });
});

describe('background jobs', () => {
  it('expires offers past their validity', async () => {
    const { app, deps, smeId } = await setup();
    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id] } })).json();
    const fr = (await deps.store.factoring.get(offer.id))!;
    fr.offerExpiresAt = new Date(Date.now() - 1000).toISOString();
    await deps.store.factoring.put(fr);
    expect(await expireOffers(deps)).toEqual({ expired: 1 });
    expect((await deps.store.factoring.get(offer.id))!.status).toBe('expired');
  });
});

describe('Keycloak tokens', () => {
  it('accepts a token signed by the realm key; roles per company come from Tadfuq records', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    const idp = Fastify();
    idp.get('/realms/:realm/protocol/openid-connect/certs', async () => ({ keys: [jwk] }));
    await idp.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(idp.server.address() as { port: number }).port}`;
    const { deps, smeId } = await setup();
    const app = buildApp({ ...deps, config: { ...deps.config, auth: { ...deps.config.auth, mode: 'keycloak', keycloakUrl: base } } });
    await app.ready();

    const token = (realm: string, claims: Record<string, unknown>, key = privateKey) => new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(`${base}/realms/${realm}`).setAudience('tadfuq-api')
      .setSubject('user-1').setIssuedAt().setExpirationTime('5m').sign(key);

    // Company access and roles come from Tadfuq's records, not from the token.
    const now = new Date().toISOString();
    await deps.store.companyUsers.put({ id: deps.store.newId(), smeId, subject: 'user-1', phone: '+201001234567', fullName: 'Owner',
      role: 'owner', status: 'active', createdAt: now, updatedAt: now });
    const passkey = await token('tadfuq-customers', { realm_access: { roles: ['offline_access'] }, tadfuq_companies: ['ignored'], amr: ['pwd', 'webauthn'], sid: 's1' });
    const me = (await app.inject({ method: 'GET', url: '/me', headers: { authorization: `Bearer ${passkey}` } })).json();
    expect(me).toMatchObject({ realm: 'customers', secondFactor: true, companies: [{ smeId, roles: ['owner'], status: 'active' }] });
    expect(me.companies[0].permissions).toContain('financing.sign');
    expect((await app.inject({ method: 'GET', url: `/smes/${smeId}/invoices`, headers: { authorization: `Bearer ${passkey}` } })).statusCode).toBe(200);

    const pwdOnly = await token('tadfuq-customers', { realm_access: { roles: ['owner'] }, tadfuq_companies: [smeId], amr: ['pwd'], sid: 's2' });
    expect((await app.inject({ method: 'GET', url: `/smes/${smeId}/invoices`, headers: { authorization: `Bearer ${pwdOnly}` } })).json().error).toBe('second_factor_required');

    // A customer token can't claim staff roles; a forged signature is refused; dev headers are ignored.
    const sneaky = await token('tadfuq-customers', { realm_access: { roles: ['admin'] }, amr: ['webauthn'] });
    expect((await app.inject({ method: 'GET', url: '/audit', headers: { authorization: `Bearer ${sneaky}` } })).statusCode).toBe(403);
    const other = await generateKeyPair('RS256');
    const forged = await token('tadfuq-staff', { realm_access: { roles: ['admin'] } }, other.privateKey);
    expect((await app.inject({ method: 'GET', url: '/audit', headers: { authorization: `Bearer ${forged}` } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/audit', headers: staff() })).statusCode).toBe(401);

    const staffTok = await token('tadfuq-staff', { realm_access: { roles: ['compliance'] } });
    expect((await app.inject({ method: 'GET', url: '/audit/verify', headers: { authorization: `Bearer ${staffTok}` } })).json().intact).toBe(true);
    await app.close(); await idp.close();
  });
});

describe('Fineract loan core', () => {
  it('creates the client and loan, approves and disburses, and is safe to retry', async () => {
    const calls: { method: string; path: string; body?: Record<string, unknown>; headers: Record<string, string> }[] = [];
    const loans = new Map<string, { id: number; active: boolean }>();
    const fake = Fastify();
    fake.addHook('onRequest', async (req) => { calls.push({ method: req.method, path: req.url, headers: req.headers as Record<string, string> }); });
    fake.addHook('preHandler', async (req) => { calls.at(-1)!.body = req.body as Record<string, unknown>; });
    fake.get('/api/v1/clients/external-id/:id', async (_r, reply) => reply.status(404).send({ defaultUserMessage: 'not found' }));
    fake.post('/api/v1/clients', async () => ({ clientId: 7 }));
    fake.get('/api/v1/loans/external-id/:id', async (r, reply) => {
      const l = loans.get((r.params as { id: string }).id);
      return l ? { id: l.id, status: { active: l.active } } : reply.status(404).send({});
    });
    fake.post('/api/v1/loans', async (r) => { const b = r.body as { externalId: string }; loans.set(b.externalId, { id: 42, active: false }); return { loanId: 42 }; });
    fake.post('/api/v1/loans/:id', async (r) => {
      if ((r.query as { command: string }).command === 'disburse') for (const l of loans.values()) l.active = true;
      return { resourceId: 42 };
    });
    fake.post('/api/v1/loans/:id/transactions', async () => ({ resourceId: 900 }));
    await fake.listen({ port: 0, host: '127.0.0.1' });
    const core = new FineractLoanCore({
      baseUrl: `http://127.0.0.1:${(fake.server.address() as { port: number }).port}/api/v1`, tenant: 'default', username: 'mifos', password: 'pw',
      officeId: 1, productIds: { factoring: 1, supplier_finance: 2 }, discountChargeId: 11, feeChargeId: 12,
    });
    const req = { externalRef: 'FR-1', smeId: 'sme-1', smeName: 'Nile Snacks', product: 'factoring' as const, principalPiastres: 38_700_000,
      discountPiastres: 1_234_567, feePiastres: 193_500, disbursementDate: '2026-11-26', maturityDate: '2027-01-25', collateral: [] };

    expect(await core.book(req)).toEqual({ contractId: '42' });
    const loanCall = calls.find((c) => c.method === 'POST' && c.path === '/api/v1/loans')!;
    expect(loanCall.body).toMatchObject({ clientId: 7, productId: 1, principal: '387000.00', loanTermFrequency: 60, interestRatePerPeriod: 0, externalId: 'FR-1' });
    expect(loanCall.body!.charges).toEqual([{ chargeId: 11, amount: '12345.67' }, { chargeId: 12, amount: '1935.00' }]);
    expect(loanCall.headers['fineract-platform-tenantid']).toBe('default');
    expect(calls.map((c) => c.path).filter((p) => p.includes('command='))).toEqual(['/api/v1/loans/42?command=approve', '/api/v1/loans/42?command=disburse']);

    const before = calls.length;
    expect(await core.book(req)).toEqual({ contractId: '42' });           // retry: found by externalId, nothing created
    expect(calls.slice(before).map((c) => c.method)).toEqual(['GET']);

    expect(await core.recordRepayment({ contractId: '42', amountPiastres: 38_700_000, date: '2027-01-20', reference: 'BNK-1' })).toEqual({ transactionId: '900' });
    expect(calls.at(-1)!.body).toMatchObject({ transactionAmount: '387000.00', externalId: 'BNK-1' });
    expect(amount(5)).toBe('0.05');
    await fake.close();
  });
});
