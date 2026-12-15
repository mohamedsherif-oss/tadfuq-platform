import { randomUUID } from 'node:crypto';
import { afterAll } from 'vitest';
import { MockEtaClient } from '../src/adapters/eta.js';
import type { ForecastClient, ForecastRequest, ForecastResponse } from '../src/adapters/forecast.js';
import { InMemoryFactoringRegistry } from '../src/adapters/fra-registry.js';
import { MockIdentityProvider } from '../src/adapters/identity.js';
import { MockLoanCore } from '../src/adapters/loan-core.js';
import { MockPaymentProvider, MockScreeningProvider } from '../src/adapters/payments.js';
import { MockSms } from '../src/adapters/sms.js';
import { MockDirectory } from '../src/adapters/directory.js';
import { MockBureau } from '../src/adapters/bureau.js';
import { EncryptedStorage, MemoryStorage } from '../src/adapters/storage.js';
import { buildApp, type Deps } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { migrate } from '../src/db/migrate.js';
import { MemoryKeyValue, RedisKeyValue, type KeyValue } from '../src/infra/kv.js';
import { DEV_ONLY_KEY, FieldCipher } from '../src/lib/secrets.js';
import { PgStore } from '../src/repositories/pg-store.js';
import { createInMemoryStore, type Store } from '../src/repositories/store.js';
import { seedDemo } from '../src/seed.js';

export const TODAY = '2026-11-26';

/**
 * Tests run on the in-memory store by default. Set TEST_DATABASE_URL to run
 * the same tests on PostgreSQL (each setup gets its own schema), and
 * TEST_REDIS_URL to use Redis for keys, locks and rate limits.
 */
const PG_URL = process.env.TEST_DATABASE_URL;
const REDIS_URL = process.env.TEST_REDIS_URL;
const opened: Deps[] = [];
afterAll(async () => { await Promise.all(opened.map((d) => d.close())); });

export class StubForecast implements ForecastClient {
  last?: ForecastRequest;
  async forecast(req: ForecastRequest): Promise<ForecastResponse> {
    this.last = req;
    return {
      model_version: 'stub', daily: [], buyer_delays: [],
      gaps: [{ start: '2026-12-10', end: '2026-12-20', lowest_p50: -100_000, shortfall: 150_000, probability: 0.8 }],
      financing_candidates: req.receivables.slice(0, 1).map((r) => ({ receivable_id: r.id, amount: r.amount, covers_gap_starting: '2026-12-10' })),
    };
  }
}

/** A fresh PostgreSQL schema with every migration applied. */
export async function freshPgUrl(): Promise<string> {
  const schema = `t_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const url = withSearchPath(PG_URL!, schema);
  const admin = new (await import('pg')).default.Client({ connectionString: PG_URL });
  await admin.connect();
  await admin.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  await migrate(url);
  return url;
}

function withSearchPath(url: string, schema: string) {
  const u = new URL(url);
  u.searchParams.set('options', `-c search_path=${schema},public`);
  return u.toString();
}

export async function setup(opts: { seed?: boolean } = {}) {
  let store: Store;
  if (PG_URL) store = PgStore.connect(await freshPgUrl(), new FieldCipher(DEV_ONLY_KEY), 4);
  else store = createInMemoryStore();
  const kv: KeyValue = REDIS_URL ? new RedisKeyValue(REDIS_URL, `test:${randomUUID().slice(0, 8)}:`) : new MemoryKeyValue();

  const deps: Deps = {
    config: { ...loadConfig({ NODE_ENV: 'test' }), env: 'test' },
    store,
    kv,
    eta: new MockEtaClient(),
    registry: new InMemoryFactoringRegistry(),
    loanCore: new MockLoanCore(),
    payments: new MockPaymentProvider(),
    screening: new MockScreeningProvider(['sanctioned']),
    forecast: new StubForecast(),
    sms: new MockSms(),
    identity: new MockIdentityProvider(),
    directory: new MockDirectory(),
    bureau: new MockBureau(),
    storage: new EncryptedStorage(new MemoryStorage(), new FieldCipher(DEV_ONLY_KEY)),
    today: () => TODAY,
    close: async () => { await store.close(); await kv.close(); },
  };
  opened.push(deps);
  const smeId = opts.seed === false ? undefined : (await seedDemo(deps)).smeId;
  const app = buildApp(deps);
  await app.ready();
  return { app, deps, smeId: smeId! };
}

export const byInternalId = async (deps: Deps, smeId: string, internalId: string) =>
  (await deps.store.invoices.bySme(smeId)).find((i) => i.internalId === internalId)!;

/** A signed-in customer user of the SME (dev auth headers). Each call gets a fresh Idempotency-Key. */
export const cust = (smeId: string, who = 'owner@sme.test', roles = 'owner', extra: Record<string, string> = {}) => ({
  'content-type': 'application/json', 'x-actor': who, 'x-realm': 'customers', 'x-roles': roles, 'x-companies': smeId,
  'idempotency-key': randomUUID(), ...extra,
});

/** A signed-in staff member (dev auth headers). */
export const staff = (who = 'officer@tadfuq.test', roles = 'admin') => ({ 'content-type': 'application/json', 'x-actor': who, 'x-roles': roles });
