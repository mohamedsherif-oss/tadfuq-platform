import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { DEV_ONLY_KEY, FieldCipher } from '../src/lib/secrets.js';
import { PgStore } from '../src/repositories/pg-store.js';
import { byInternalId, cust, freshPgUrl, payOutBatch, setup, signMandate, signOffer } from './helpers.js';
import { makeEgyptianIban } from '../src/lib/iban.js';
import { migrate } from '../src/db/migrate.js';

// Database-level guarantees. Run with TEST_DATABASE_URL set (CI does).
describe.skipIf(!process.env.TEST_DATABASE_URL)('PostgreSQL guarantees', () => {
  it('refuses any change to the audit log, and four-eyes violations in approvals', async () => {
    const url = await freshPgUrl();
    const store = PgStore.connect(url, new FieldCipher(DEV_ONLY_KEY), 2);
    await store.audit.append({ actor: 'a', action: 'x', entity: 'e', entityId: '1', details: { b: 2, a: 1 } });
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    await expect(db.query(`UPDATE audit_log SET actor = 'mallory'`)).rejects.toThrow(/append-only/);
    await expect(db.query('DELETE FROM audit_log')).rejects.toThrow(/append-only/);
    await expect(db.query(`INSERT INTO approvals (id, kind, entity, entity_id, status, maker_id, maker_at, checker_id)
      VALUES (gen_random_uuid(), 'settings.change', 'settings', 'x', 'approved', 'same', now(), 'same')`)).rejects.toThrow(/four_eyes/);
    expect((await store.audit.verify()).intact).toBe(true);
    await db.end(); await store.close();
  });

  it('refuses a supplier payment approved by its maker, and a second active mandate', async () => {
    const { app, deps, smeId } = await setup();
    await signMandate(app, deps, smeId);
    const s = (await app.inject({ method: 'POST', url: `/smes/${smeId}/suppliers`, headers: cust(smeId),
      payload: { taxRegistrationNo: '400000001', legalName: 'Packaging Supplies (demo)', iban: makeEgyptianIban('0003000100000000123456789'), accountName: 'Packaging Supplies' } })).json();
    const { payment } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/supplier-payments`, headers: cust(smeId),
      payload: { supplierId: s.id, amount: 1_000, scheduledFor: '2026-12-01', mode: 'own_funds' } })).json();
    const p = (await deps.store.supplierPayments.get(payment.id))!;
    await expect(deps.store.supplierPayments.put({ ...p, approvals: [{ approverId: p.createdBy!, at: new Date().toISOString() }] })).rejects.toThrow(/cannot approve/);
    const [m] = await deps.store.mandates.bySme(smeId);
    await expect(deps.store.mandates.put({ ...m, id: deps.store.newId() })).rejects.toThrow(/payment_mandates_one_active/);
  });

  it('never changes a posted journal', async () => {
    const store = PgStore.connect(await freshPgUrl(), new FieldCipher(DEV_ONLY_KEY), 2);
    const j = { id: store.newId(), ref: 'TQ-GL-2026-12-15-1', journalDate: '2026-12-15', lines: [{ account: '120100', label: 'a', debit: 100, credit: 0 }, { account: '110200', label: 'b', debit: 0, credit: 100 }],
      totalPiastres: 100, linesHash: 'h1', status: 'posted' as const, attempts: 1, createdBy: 't', createdAt: new Date().toISOString(), moveId: 'M1' };
    await store.glJournals.put(j);
    await expect(store.glJournals.put({ ...j, moveId: 'M2' })).rejects.toThrow(/posted journal cannot be changed/);
    await store.close();
  });

  it('keeps consents append-only and an approved report frozen', async () => {
    const store = PgStore.connect(await freshPgUrl(), new FieldCipher(DEV_ONLY_KEY), 2);
    const at = new Date().toISOString();
    const c = { id: store.newId(), subject: 's1', status: 'granted' as const, purpose: 'marketing' as const, version: 'v1', channel: 'web', createdAt: at, updatedAt: at };
    await store.consents.put(c);
    await expect(store.consents.put({ ...c, status: 'withdrawn' })).rejects.toThrow(/append-only/);
    const r = { id: store.newId(), ref: 'RPT-X', status: 'approved' as const, type: 'fra_portfolio' as const, period: '2026-11', data: { a: 1 }, hash: 'h', generatedBy: 'g', createdAt: at, updatedAt: at };
    await store.reports.put(r);
    await expect(store.reports.put({ ...r, data: { a: 2 } })).rejects.toThrow(/approved report cannot be changed/);
    await store.reports.put({ ...r, status: 'submitted' as never, submissionRef: 'FRA-1' } as never);
    expect((await store.reports.get(r.id))!.status).toBe('submitted');
    await store.close();
  });

  it('rolls back every write in a failed transaction', async () => {
    const store = PgStore.connect(await freshPgUrl(), new FieldCipher(DEV_ONLY_KEY), 2);
    await expect(store.transaction(async () => {
      await store.counterparties.put({ id: store.newId(), taxRegistrationNo: '355555555', legalName: 'Temp', blocked: false, defaultPaymentTermsDays: 60 });
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(await store.counterparties.byTaxNo('355555555')).toBeUndefined();
    await store.close();
  });

  it('keeps ETA credentials encrypted at rest and fills the loan tape', async () => {
    const { app, deps, smeId } = await setup();
    const db = new pg.Client({ connectionString: (deps.store as unknown as { pool: { options: { connectionString: string } } }).pool.options.connectionString });
    await db.connect();
    const raw = (await db.query('SELECT eta_credentials_enc FROM smes WHERE id = $1', [smeId])).rows[0].eta_credentials_enc as string;
    expect(raw.startsWith('v1.')).toBe(true);
    expect(raw).not.toContain('demo');
    expect((await deps.store.smes.get(smeId))!.etaCredentials).toEqual({ clientId: 'demo', clientSecret: 'demo' });

    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    const { offer } = (await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id] } })).json();
    await signOffer(app, deps, smeId, offer.id);
    await payOutBatch(app);
    const tape = (await db.query('SELECT * FROM loan_tape')).rows;
    expect(tape).toHaveLength(1);
    expect(tape[0]).toMatchObject({ request_id: offer.id, grade: 'A', collection_route: 'undisclosed', advance_piastres: offer.advancePiastres, days_past_due: 0 });
    await db.end();
  });

  it('refuses a migration edited after it ran', async () => {
    const url = await freshPgUrl();
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    await db.query(`UPDATE schema_migrations SET checksum = 'tampered' WHERE name = '001_init.sql'`);
    await db.end();
    await expect(migrate(url)).rejects.toThrow(/changed after it ran/);
  });
});
