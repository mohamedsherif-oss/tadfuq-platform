import { describe, expect, it } from 'vitest';
import { PERSONAS, seedDevPersonas } from '../src/dev-personas.js';
import { setup } from './helpers.js';

describe('development personas (AUTH_MODE=dev only)', () => {
  it('seeds real memberships the web apps can sign in as, and shows the mock inbox', async () => {
    const { app, deps, smeId } = await setup();
    const seeded = await seedDevPersonas(deps, smeId);
    await seedDevPersonas(deps, smeId);                                              // safe to run twice
    expect((await deps.store.companyUsers.bySme(smeId)).filter((u) => u.subject?.startsWith('demo-'))).toHaveLength(3);
    const personas = (await app.inject({ method: 'GET', url: '/dev/personas' })).json();
    expect(personas).toMatchObject({ smeId, buyerId: seeded.buyerId, bankId: seeded.bankId });
    expect(personas.staff.length).toBeGreaterThan(5);

    const owner = { 'x-actor': PERSONAS.owner.subject, 'x-realm': 'customers', 'x-phone': PERSONAS.owner.phone };
    const me = (await app.inject({ method: 'GET', url: '/me', headers: owner })).json();
    expect(me.companies).toEqual([expect.objectContaining({ smeId, roles: ['owner'] })]);
    const buyer = (await app.inject({ method: 'GET', url: '/me', headers: { 'x-actor': PERSONAS.buyer.subject, 'x-realm': 'customers', 'x-phone': PERSONAS.buyer.phone } })).json();
    expect(buyer.buyers).toEqual([expect.objectContaining({ counterpartyId: seeded.buyerId, roles: ['buyer_admin'] })]);

    // The buyer reads the terms in Arabic too, and the demo inbox shows the signing code.
    const t = (await app.inject({ method: 'POST', url: `/buyer/${seeded.buyerId}/terms/start`, headers: { 'x-actor': PERSONAS.buyer.subject, 'x-realm': 'customers', 'x-phone': PERSONAS.buyer.phone } })).json();
    expect(t.terms.undertakingsAr[0]).toContain('تدفق');
    const inbox = (await app.inject({ method: 'GET', url: `/dev/inbox?phone=${encodeURIComponent(PERSONAS.buyer.phone)}` })).json();
    expect(inbox.signingCode).toMatch(/^\d{6}$/);
  });
});
