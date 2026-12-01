import { MockEtaClient } from '../src/adapters/eta.js';
import type { ForecastClient, ForecastRequest, ForecastResponse } from '../src/adapters/forecast.js';
import { InMemoryFactoringRegistry } from '../src/adapters/fra-registry.js';
import { MockLoanCore } from '../src/adapters/loan-core.js';
import { MockPaymentProvider, MockScreeningProvider } from '../src/adapters/payments.js';
import { MockBankFeed } from '../src/adapters/bank-feed.js';
import { MockEkycProvider } from '../src/adapters/ekyc.js';
import { MockEmailProvider, MockSmsProvider } from '../src/adapters/sms.js';
import { MockEsignProvider } from '../src/adapters/esign.js';
import { defaultPlatformPolicy } from '../src/modules/applications/application-service.js';
import { makeEgyptianIban } from '../src/lib/iban.js';
import { smsText } from '../src/lib/sms-text.js';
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

export async function setup(opts: { seed?: boolean; demo?: boolean; today?: string } = {}) {
  const eta = new MockEtaClient();
  const bankFeed = new MockBankFeed();
  const sms = new MockSmsProvider();
  const registry = new InMemoryFactoringRegistry();
  const fixed = opts.demo ? '123456' : undefined;
  const clock = { today: opts.today ?? TODAY };
  const deps: Deps = {
    config: { ...loadConfig({ NODE_ENV: 'test' }), env: 'test' },
    store: createInMemoryStore(),
    eta,
    registry,
    loanCore: new MockLoanCore(),
    payments: new MockPaymentProvider(),
    screening: new MockScreeningProvider(['sanctioned']),
    forecast: new StubForecast(),
    sms,
    email: new MockEmailProvider(sms.sent),
    ekyc: new MockEkycProvider(['29001011234567'], ['sanctioned']),
    esign: new MockEsignProvider((m, t) => sms.send(m, t, 'code'), (ref, code, lang) => smsText('signCode', lang, { ref, code }), fixed),
    bankFeed,
    platform: defaultPlatformPolicy(makeEgyptianIban('0003000100000000555550001')),
    demo: opts.demo ? new DemoProvisioner(eta, bankFeed, () => clock.today, registry) : undefined,
    fixedOtp: fixed,
    today: () => clock.today,
  };
  const smeId = opts.seed === false ? undefined : (await seedDemo(deps)).smeId;
  const app = buildApp(deps);
  await app.ready();
  return { app, deps, smeId: smeId!, clock };
}

export const byInternalId = (deps: Deps, smeId: string, internalId: string) =>
  deps.store.invoices.bySme(smeId).find((i) => i.internalId === internalId)!;
