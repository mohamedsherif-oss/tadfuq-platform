import { MockEtaClient } from '../src/adapters/eta.js';
import type { ForecastClient, ForecastRequest, ForecastResponse } from '../src/adapters/forecast.js';
import { InMemoryFactoringRegistry } from '../src/adapters/fra-registry.js';
import { MockLoanCore } from '../src/adapters/loan-core.js';
import { MockPaymentProvider, MockScreeningProvider } from '../src/adapters/payments.js';
import { MockBankFeed } from '../src/adapters/bank-feed.js';
import { MockEkycProvider } from '../src/adapters/ekyc.js';
import { MockSmsProvider } from '../src/adapters/sms.js';
import { DemoProvisioner } from '../src/demo.js';
import { buildApp, type Deps } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { createInMemoryStore } from '../src/repositories/store.js';
import { seedDemo } from '../src/seed.js';

export const TODAY = '2026-11-26';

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

export async function setup(opts: { seed?: boolean; demo?: boolean } = {}) {
  const eta = new MockEtaClient();
  const bankFeed = new MockBankFeed();
  const deps: Deps = {
    config: { ...loadConfig({ NODE_ENV: 'test' }), env: 'test' },
    store: createInMemoryStore(),
    eta,
    registry: new InMemoryFactoringRegistry(),
    loanCore: new MockLoanCore(),
    payments: new MockPaymentProvider(),
    screening: new MockScreeningProvider(['sanctioned']),
    forecast: new StubForecast(),
    sms: new MockSmsProvider(),
    ekyc: new MockEkycProvider(['29001011234567'], ['sanctioned']),
    bankFeed,
    demo: opts.demo ? new DemoProvisioner(eta, bankFeed, () => TODAY) : undefined,
    fixedOtp: opts.demo ? '123456' : undefined,
    today: () => TODAY,
  };
  const smeId = opts.seed === false ? undefined : (await seedDemo(deps)).smeId;
  const app = buildApp(deps);
  await app.ready();
  return { app, deps, smeId: smeId! };
}

export const byInternalId = (deps: Deps, smeId: string, internalId: string) =>
  deps.store.invoices.bySme(smeId).find((i) => i.internalId === internalId)!;
