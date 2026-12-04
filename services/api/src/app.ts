import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { MockBankFeed, type BankFeed } from './adapters/bank-feed.js';
import { MockEkycProvider, type EkycProvider } from './adapters/ekyc.js';
import { MockEsignProvider, type EsignProvider } from './adapters/esign.js';
import { HttpEtaClient, MockEtaClient, type EtaClient } from './adapters/eta.js';
import { HttpForecastClient, type ForecastClient } from './adapters/forecast.js';
import { InMemoryFactoringRegistry, type FactoringRegistry } from './adapters/fra-registry.js';
import { MockLoanCore, type LoanCore } from './adapters/loan-core.js';
import { MockPaymentProvider, MockScreeningProvider, type PaymentProvider, type ScreeningProvider } from './adapters/payments.js';
import { MockEmailProvider, MockSmsProvider, type EmailProvider, type SmsProvider } from './adapters/sms.js';
import { loadConfig, type AppConfig } from './config/index.js';
import { DemoProvisioner } from './demo.js';
import { isoDate } from './lib/dates.js';
import { AppError } from './lib/errors.js';
import { makeEgyptianIban } from './lib/iban.js';
import { smsText } from './lib/sms-text.js';
import { AccessService } from './modules/access/access-service.js';
import { AdvisoryService } from './modules/advisory/advisory-service.js';
import { ApplicationService, defaultPlatformPolicy, type PlatformPolicy } from './modules/applications/application-service.js';
import { BankService } from './modules/banking/bank-service.js';
import { CashflowService } from './modules/cashflow/cashflow-service.js';
import { ComplaintService } from './modules/complaints/complaint-service.js';
import { FactoringService } from './modules/factoring/factoring-service.js';
import { AdvanceService } from './modules/financing/advance-service.js';
import { InvoiceService } from './modules/invoices/invoice-service.js';
import { EkycService } from './modules/kyc/ekyc-service.js';
import { SupplierPaymentService } from './modules/payments/supplier-payment-service.js';
import { SmeService } from './modules/smes/sme-service.js';
import { createInMemoryStore, type Store } from './repositories/store.js';
import { bearer, unauthenticated, type Ctx } from './routes/context.js';
import { registerDemoRoutes } from './routes/demo.js';
import { registerLegacyRoutes } from './routes/legacy.js';
import { registerPortalRoutes } from './routes/portal.js';
import { registerPublicRoutes } from './routes/public.js';

export interface Deps {
  config: AppConfig;
  store: Store;
  eta: EtaClient;
  registry: FactoringRegistry;
  loanCore: LoanCore;
  payments: PaymentProvider;
  screening: ScreeningProvider;
  forecast: ForecastClient;
  sms: SmsProvider;
  email: EmailProvider;
  ekyc: EkycProvider;
  esign: EsignProvider;
  bankFeed: BankFeed;
  platform: PlatformPolicy;
  /** Demo mode: linked companies get mock ETA and bank history; demo controls are on. */
  demo?: DemoProvisioner;
  /** Demo mode: one fixed code for SMS, email and signing, shown on screen. Never in production. */
  fixedOtp?: string;
  /** Injected clock so tests and demos can fix "today". */
  today: () => string;
}

export function defaultDeps(config = loadConfig()): Deps {
  const today = () => isoDate(new Date());
  const eta = config.eta.mode === 'live' ? new HttpEtaClient(config.eta.identityBaseUrl, config.eta.apiBaseUrl) : new MockEtaClient();
  const bankFeed = new MockBankFeed();
  const demoMode = config.env !== 'production' && DemoProvisioner.enabled(eta, bankFeed);
  const sms = new MockSmsProvider();
  const registry = new InMemoryFactoringRegistry();
  const fixed = demoMode ? '123456' : undefined;
  return {
    config,
    store: createInMemoryStore(),
    eta,
    registry,
    loanCore: new MockLoanCore(),
    payments: new MockPaymentProvider(),
    screening: new MockScreeningProvider(),
    forecast: new HttpForecastClient(config.forecastServiceUrl),
    sms,
    email: new MockEmailProvider(sms.sent),
    ekyc: new MockEkycProvider(['29001011200007']),
    esign: new MockEsignProvider((m, t) => sms.send(m, t, 'code'), (ref, code, lang) => smsText('signCode', lang, { ref, code }), fixed),
    bankFeed,
    platform: defaultPlatformPolicy(makeEgyptianIban('0003000100000000555550001')),
    demo: demoMode ? new DemoProvisioner(eta, bankFeed, today, registry) : undefined,
    fixedOtp: fixed,
    today,
  };
}

export function buildApp(deps: Deps): FastifyInstance {
  const app = Fastify({ logger: deps.config.env !== 'test', trustProxy: true });
  const credit = deps.config.credit;
  const LINE = 'BANK-LINE-1';

  const smes = new SmeService(deps.store);
  const invoices = new InvoiceService(deps.store, deps.eta);
  const factoring = new FactoringService(deps.store, invoices, deps.registry, deps.loanCore, deps.payments, credit, LINE);
  const supplierPayments = new SupplierPaymentService(deps.store, deps.payments, deps.screening, deps.registry, deps.loanCore, credit, deps.config.payments, LINE);
  const cashflow = new CashflowService(deps.store, deps.forecast);
  const ekyc = new EkycService(deps.store, deps.ekyc, smes);
  const bank = new BankService(deps.store, deps.bankFeed, invoices);
  const access = new AccessService(deps.store, deps.sms, deps.email, deps.fixedOtp);
  const applications = new ApplicationService(deps.store, deps.eta, invoices, deps.sms, deps.platform, deps.today,
    deps.demo && ((t, n) => deps.demo!.provisionTaxpayer(t, n)), Boolean(deps.demo));
  const advances = new AdvanceService(deps.store, invoices, deps.registry, deps.loanCore, deps.payments, deps.esign, deps.sms, deps.bankFeed,
    deps.platform, credit, deps.today, Boolean(deps.demo));
  const advisory = new AdvisoryService(deps.store, deps.sms);
  const complaints = new ComplaintService(deps.store, deps.sms, deps.today);

  const session = (req: FastifyRequest) => access.session(bearer(req));
  const ctx: Ctx = {
    deps,
    services: { smes, invoices, factoring, supplierPayments, cashflow, ekyc, bank, access, applications, advances, advisory, complaints },
    session,
    actorOf: (req) => {
      const s = session(req);
      return s ? `user:${s.user.mobile}` : String(req.headers['x-actor'] ?? 'anonymous');
    },
    user: (req) => {
      const s = session(req);
      if (!s) throw unauthenticated();
      if (s.scope !== 'full') throw new AppError(403, 'setup_required', 'Finish setting up your sign-in first');
      return s;
    },
    setupUser: (req) => {
      const s = session(req);
      if (!s) throw unauthenticated();
      return s;
    },
    company: (req) => {
      const s = ctx.user(req);
      const sme = s.user.smeId ? deps.store.smes.get(s.user.smeId) : undefined;
      if (!sme) throw new AppError(409, 'no_company', 'Link your e-invoicing portal first');
      return { ...s, sme };
    },
    client: (req) => ({ ip: req.ip, device: String(req.headers['user-agent'] ?? 'unknown') }),
  };

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: 'invalid_request', issues: err.issues, message: err.issues[0]?.message });
    if (err instanceof AppError) return reply.status(err.statusCode).send({ error: err.code, message: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return reply.status(status).send({ error: 'bad_request', message: (err as Error).message });
    app.log.error(err);
    return reply.status(500).send({ error: 'internal', message: 'Unexpected error' });
  });

  app.get('/health', async () => ({ status: 'ok', engine: credit.engineVersion, demo: Boolean(deps.demo) }));

  registerPublicRoutes(app, ctx);
  registerPortalRoutes(app, ctx);
  registerLegacyRoutes(app, ctx);
  if (deps.demo) registerDemoRoutes(app, ctx);

  // Hourly: statuses, reminders, defaults.
  if (deps.config.env !== 'test') {
    const t = setInterval(() => { void advances.refresh().catch((e) => app.log.error(e)); }, 3_600_000);
    app.addHook('onClose', async () => clearInterval(t));
  }
  return app;
}
