import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { HttpEtaClient, MockEtaClient, type EtaClient } from './adapters/eta.js';
import { HttpForecastClient, type ForecastClient } from './adapters/forecast.js';
import { InMemoryFactoringRegistry, type FactoringRegistry } from './adapters/fra-registry.js';
import { MockLoanCore, type LoanCore } from './adapters/loan-core.js';
import { MockPaymentProvider, MockScreeningProvider, type PaymentProvider, type ScreeningProvider } from './adapters/payments.js';
import { MockBankFeed, type BankFeed } from './adapters/bank-feed.js';
import { MockEkycProvider, type EkycProvider } from './adapters/ekyc.js';
import { MockSmsProvider, type SmsProvider } from './adapters/sms.js';
import { DemoProvisioner } from './demo.js';
import { DEMO } from './fixtures.js';
import { addDays } from './lib/dates.js';
import { AuthService } from './modules/auth/auth-service.js';
import { BankService } from './modules/banking/bank-service.js';
import { netAmount } from './modules/credit/scoring.js';
import { EkycService } from './modules/kyc/ekyc-service.js';
import { loadConfig, type AppConfig } from './config/index.js';
import { isoDate } from './lib/dates.js';
import { AppError } from './lib/errors.js';
import { toEgp } from './lib/money.js';
import { CashflowService } from './modules/cashflow/cashflow-service.js';
import { FactoringService } from './modules/factoring/factoring-service.js';
import { InvoiceService } from './modules/invoices/invoice-service.js';
import { SupplierPaymentService } from './modules/payments/supplier-payment-service.js';
import { SmeService } from './modules/smes/sme-service.js';
import { createInMemoryStore, type Store } from './repositories/store.js';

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
  ekyc: EkycProvider;
  bankFeed: BankFeed;
  /** Demo mode: registered companies get mock ETA and bank history. */
  demo?: DemoProvisioner;
  /** Demo mode: fixed SMS code, returned to the client. Never in production. */
  fixedOtp?: string;
  /** Injected clock so tests and demos can fix "today". */
  today: () => string;
}

export function defaultDeps(config = loadConfig()): Deps {
  const today = () => isoDate(new Date());
  const eta = config.eta.mode === 'live' ? new HttpEtaClient(config.eta.identityBaseUrl, config.eta.apiBaseUrl) : new MockEtaClient();
  const bankFeed = new MockBankFeed();
  const demoMode = config.env !== 'production' && DemoProvisioner.enabled(eta, bankFeed);
  return {
    config,
    store: createInMemoryStore(),
    eta,
    registry: new InMemoryFactoringRegistry(),
    loanCore: new MockLoanCore(),
    payments: new MockPaymentProvider(),
    screening: new MockScreeningProvider(),
    forecast: new HttpForecastClient(config.forecastServiceUrl),
    sms: new MockSmsProvider(),
    ekyc: new MockEkycProvider(),
    bankFeed,
    demo: demoMode ? new DemoProvisioner(eta, bankFeed, today) : undefined,
    fixedOtp: demoMode ? '123456' : undefined,
    today,
  };
}

// Authentication goes through Keycloak (OIDC) in production. Until then a
// portal session token identifies the user; without one the acting user is taken
// from a header, so that every action is attributed in the audit log.
const bearer = (req: FastifyRequest) => req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];

const egp = z.number().positive().max(1_000_000_000);
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export function buildApp(deps: Deps): FastifyInstance {
  const app = Fastify({ logger: deps.config.env !== 'test' });
  const credit = deps.config.credit;
  const LINE = 'BANK-LINE-1';

  const smes = new SmeService(deps.store);
  const invoices = new InvoiceService(deps.store, deps.eta);
  const factoring = new FactoringService(deps.store, invoices, deps.registry, deps.loanCore, deps.payments, credit, LINE);
  const supplierPayments = new SupplierPaymentService(deps.store, deps.payments, deps.screening, deps.registry, deps.loanCore, credit, deps.config.payments, LINE);
  const cashflow = new CashflowService(deps.store, deps.forecast);
  const auth = new AuthService(deps.store, deps.sms, deps.fixedOtp);
  const ekyc = new EkycService(deps.store, deps.ekyc, smes);
  const bank = new BankService(deps.store, deps.bankFeed, invoices);
  const actorOf = (req: FastifyRequest) => {
    const user = auth.userForToken(bearer(req));
    return user ? `user:${user.email}` : String(req.headers['x-actor'] ?? 'anonymous');
  };
  const IMAGE_BODY = { bodyLimit: 8_000_000 };

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: 'invalid_request', issues: err.issues });
    if (err instanceof AppError) return reply.status(err.statusCode).send({ error: err.code, message: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return reply.status(status).send({ error: 'bad_request', message: (err as Error).message });
    app.log.error(err);
    return reply.status(500).send({ error: 'internal', message: 'Unexpected error' });
  });

  app.get('/health', async () => ({ status: 'ok', engine: credit.engineVersion, demo: Boolean(deps.demo) }));

  // --- Portal sign-up and sign-in ---------------------------------------------------
  app.post('/auth/register', async (req, reply) => {
    const body = z.object({
      fullName: z.string().min(3).max(120), mobile: z.string().min(8).max(20),
      email: z.string().email(), password: z.string().min(8).max(200),
    }).parse(req.body);
    const { user, devCode } = await auth.register(body, actorOf(req));
    return reply.status(201).send({ userId: user.id, mobile: user.mobile, devCode });
  });

  app.post('/auth/resend-otp', async (req) => {
    const { userId } = z.object({ userId: z.string() }).parse(req.body);
    return auth.resendOtp(userId);
  });

  app.post('/auth/verify-otp', async (req) => {
    const { userId, code } = z.object({ userId: z.string(), code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const { user, token } = auth.verifyOtp(userId, code, actorOf(req));
    return { token, user: AuthService.view(user) };
  });

  app.post('/auth/login', async (req) => {
    const { identifier, password } = z.object({ identifier: z.string().min(3), password: z.string().min(1) }).parse(req.body);
    const { user, token } = auth.login(identifier, password, actorOf(req));
    return { token, user: AuthService.view(user) };
  });

  app.get('/me', async (req, reply) => {
    const user = auth.userForToken(bearer(req));
    if (!user) return reply.status(401).send({ error: 'unauthenticated', message: 'Sign in again' });
    const sme = user.smeId ? deps.store.smes.get(user.smeId) : undefined;
    return { user: AuthService.view(user), sme: sme && SmeService.view(sme) };
  });

  // Demo mode: the seeded company, for presenters who want to skip registration.
  app.get('/demo/company', async (req, reply) => {
    const sme = deps.demo || deps.eta instanceof MockEtaClient
      ? deps.store.smes.all().find((s) => s.taxRegistrationNo === DEMO.sme.taxRegistrationNo) : undefined;
    if (!sme || deps.config.env === 'production') return reply.status(404).send({ error: 'not_found', message: 'No demo company' });
    return SmeService.view(sme);
  });

  // --- SMEs -------------------------------------------------------------------
  app.post('/smes', async (req, reply) => {
    const body = z.object({
      legalName: z.string().min(2),
      taxRegistrationNo: z.string(),
      commercialRegistryNo: z.string().optional(),
      etaOnboardedOn: isoDay.optional(),
      iscoreScore: z.number().int().min(0).max(1000).optional(),
      payoutIban: z.string().optional(),
      etaCredentials: z.object({ clientId: z.string(), clientSecret: z.string() }).optional(),
    }).parse(req.body);
    const sme = smes.onboard(body, actorOf(req));
    const user = auth.userForToken(bearer(req));
    if (user) auth.linkSme(user.id, sme.id);
    deps.demo?.provision(sme);
    return reply.status(201).send(SmeService.view(sme));
  });

  app.get('/smes/:smeId', async (req) => SmeService.view(smes.get((req.params as { smeId: string }).smeId)));

  app.post('/smes/:smeId/kyc', async (req) => {
    const { status } = z.object({ status: z.enum(['verified', 'rejected']) }).parse(req.body);
    return SmeService.view(smes.setKycStatus((req.params as { smeId: string }).smeId, status, actorOf(req)));
  });

  // --- e-KYC of the legal representative ---------------------------------------------------
  app.post('/smes/:smeId/kyc/sessions', async (req, reply) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    const body = z.object({ fullName: z.string().min(3), nationalIdNo: z.string() }).parse(req.body);
    const user = auth.userForToken(bearer(req));
    return reply.status(201).send(EkycService.view(await ekyc.start(sme, { ...body, userId: user?.id }, actorOf(req))));
  });

  app.get('/smes/:smeId/kyc', async (req) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    const s = ekyc.latest(sme.id);
    return { kycStatus: sme.kycStatus, session: s && EkycService.view(s) };
  });

  app.post('/kyc/sessions/:sessionId/images', IMAGE_BODY, async (req) => {
    const { side, image } = z.object({ side: z.enum(['front', 'back', 'selfie']), image: z.string().max(10_000_000) }).parse(req.body);
    return EkycService.view(await ekyc.submitImage((req.params as { sessionId: string }).sessionId, side, image, actorOf(req)));
  });

  app.post('/kyc/sessions/:sessionId/complete', async (req) =>
    EkycService.view(await ekyc.complete((req.params as { sessionId: string }).sessionId, actorOf(req))));

  // --- Data connections: ETA and the SME's bank account --------------------------------------
  app.post('/smes/:smeId/eta/connect', async (req) => {
    const { smeId } = req.params as { smeId: string };
    const creds = z.object({ clientId: z.string().min(1), clientSecret: z.string().min(1) }).parse(req.body);
    const sme = smes.connectEta(smeId, creds, actorOf(req));
    const range = { from: addDays(deps.today(), -400), to: deps.today() };
    const sync = await invoices.syncFromEta(sme, range, actorOf(req));
    const first = deps.store.invoices.bySme(sme.id).map((i) => i.issuedAt.slice(0, 10)).sort()[0];
    if (first) smes.setEtaOnboardedOn(sme.id, `${first.slice(0, 7)}-01`);
    const reconcile = sme.payoutIban ? await bank.reconcile(smes.get(sme.id), range, actorOf(req)) : undefined;
    return { sme: SmeService.view(smes.get(sme.id)), sync, reconcile };
  });

  app.get('/smes/:smeId/bank/balance', async (req, reply) => {
    const b = await bank.balance(smes.get((req.params as { smeId: string }).smeId));
    return b ?? reply.status(404).send({ error: 'not_found', message: 'No bank feed for this company' });
  });

  app.post('/smes/:smeId/bank/sync', async (req) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    const body = z.object({ from: isoDay, to: isoDay }).parse(req.body);
    return bank.reconcile(sme, body, actorOf(req));
  });

  // --- Invoice & data hub ------------------------------------------------------------
  app.post('/smes/:smeId/invoices/sync', async (req) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    const body = z.object({ from: isoDay, to: isoDay }).parse(req.body);
    return invoices.syncFromEta(sme, body, actorOf(req));
  });

  app.get('/smes/:smeId/invoices', async (req) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    const { direction } = z.object({ direction: z.enum(['receivable', 'payable']).optional() }).parse(req.query);
    const all = deps.store.invoices.bySme(sme.id);
    const adjustments = all.filter((i) => i.docType !== 'I');
    const requests = deps.store.factoring.bySme(sme.id).filter((r) => ['offered', 'accepted', 'disbursed', 'settled'].includes(r.status));
    return all.filter((i) => !direction || i.direction === direction).map((i) => {
      const fin = requests.filter((r) => r.invoiceIds.includes(i.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      return {
        ...i, total: toEgp(i.totalPiastres), net: i.docType === 'I' ? toEgp(netAmount(i, adjustments)) : toEgp(i.totalPiastres),
        counterparty: deps.store.counterparties.get(i.counterpartyId)?.legalName,
        counterpartyTaxNo: deps.store.counterparties.get(i.counterpartyId)?.taxRegistrationNo,
        financing: fin && { requestId: fin.id, status: fin.status },
      };
    }).sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
  });

  app.post('/invoices/:invoiceId/paid', async (req) => {
    const { paidAt } = z.object({ paidAt: isoDay }).parse(req.body);
    const inv = invoices.markPaid((req.params as { invoiceId: string }).invoiceId, paidAt, actorOf(req));
    for (const r of deps.store.factoring.all().filter((f) => f.invoiceIds.includes(inv.id))) {
      await factoring.settleIfPaid(r.id, actorOf(req));
    }
    return inv;
  });

  // --- Credit & factoring ---------------------------------------------------------------
  app.post('/smes/:smeId/factoring/quote', async (req) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    const { invoiceIds } = z.object({ invoiceIds: z.array(z.string()).min(1).max(50) }).parse(req.body);
    return (await factoring.assess(sme, invoiceIds, deps.today(), actorOf(req))).map(viewAssessment);
  });

  app.post('/smes/:smeId/factoring/offers', async (req, reply) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    const { invoiceIds } = z.object({ invoiceIds: z.array(z.string()).min(1).max(50) }).parse(req.body);
    const r = await factoring.createOffer(sme, invoiceIds, deps.today(), actorOf(req));
    return reply.status(r.request ? 201 : 422).send({
      offer: r.request && viewRequest(r.request), declined: r.declined, assessments: r.assessments.map(viewAssessment),
    });
  });

  app.post('/factoring/:requestId/accept', async (req) => {
    const r = await factoring.accept((req.params as { requestId: string }).requestId, deps.today(), actorOf(req));
    // Demo: the mock bank shows the payout arriving on the SME's account.
    const sme = deps.store.smes.get(r.smeId);
    if (deps.demo && deps.bankFeed instanceof MockBankFeed && sme?.payoutIban) {
      deps.bankFeed.addCredit(sme.payoutIban, {
        valueDate: deps.today(), amountPiastres: r.advancePiastres - r.discountPiastres - r.feePiastres,
        payerName: 'Tadfuq (bank line)', reference: r.disbursementRef ?? r.id,
      });
    }
    return viewRequestFull(r);
  });

  app.get('/factoring/:requestId', async (req) => viewRequestFull(factoring.get((req.params as { requestId: string }).requestId)));

  app.get('/smes/:smeId/factoring', async (req) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    return deps.store.factoring.bySme(sme.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(viewRequestFull);
  });

  /** A request with its invoices and credit assessments, for the portal. */
  const viewRequestFull = (r: Parameters<typeof viewRequest>[0] & { invoiceIds: string[]; assessmentIds: string[] }) => ({
    ...viewRequest(r),
    invoices: r.invoiceIds.map((id) => {
      const i = deps.store.invoices.get(id)!;
      return { id, internalId: i.internalId, etaUuid: i.etaUuid, dueDate: i.dueDate, total: toEgp(i.totalPiastres), counterparty: deps.store.counterparties.get(i.counterpartyId)?.legalName };
    }),
    assessments: r.assessmentIds.map((id) => deps.store.assessments.get(id)).filter((a) => a !== undefined).map(viewAssessment),
  });

  // --- Supplier payments ------------------------------------------------------------------
  app.post('/smes/:smeId/suppliers', async (req, reply) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    const body = z.object({
      taxRegistrationNo: z.string().regex(/^\d{9}$/), legalName: z.string().min(2), iban: z.string(), accountName: z.string().min(2),
    }).parse(req.body);
    return reply.status(201).send(await supplierPayments.addSupplier(sme, body, actorOf(req)));
  });

  app.post('/smes/:smeId/supplier-payments', async (req, reply) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    const body = z.object({
      supplierId: z.string(), amount: egp, scheduledFor: isoDay, etaInvoiceUuid: z.string().optional(),
      mode: z.enum(['own_funds', 'supplier_finance']), repaymentDate: isoDay.optional(),
    }).parse(req.body);
    const r = await supplierPayments.createPayment(sme, { ...body, amountPiastres: Math.round(body.amount * 100) }, deps.today(), actorOf(req));
    return reply.status(201).send({ payment: r.payment, financing: r.financing && viewRequest(r.financing) });
  });

  app.get('/smes/:smeId/suppliers', async (req) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    return deps.store.suppliers.bySme(sme.id).map((s) => {
      const cp = deps.store.counterparties.get(s.counterpartyId);
      return { ...s, legalName: cp?.legalName, taxRegistrationNo: cp?.taxRegistrationNo };
    });
  });

  app.get('/smes/:smeId/supplier-payments', async (req) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    return deps.store.supplierPayments.bySme(sme.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((p) => ({ ...p, amount: toEgp(p.amountPiastres) }));
  });

  app.post('/supplier-payments/:paymentId/approve', async (req) =>
    supplierPayments.approve((req.params as { paymentId: string }).paymentId, actorOf(req), actorOf(req)));

  // --- Cash-flow manager ---------------------------------------------------------------------
  app.post('/smes/:smeId/cashflow/forecast', async (req) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    const body = z.object({
      openingBalance: z.number(), minBuffer: z.number().min(0), horizonDays: z.number().int().min(7).max(180).optional(),
      recurringOutflows: z.array(z.object({ name: z.string(), amount: egp, day_of_month: z.number().int().min(1).max(28) })).optional(),
    }).parse(req.body);
    const result = await cashflow.forecast(sme, {
      openingBalanceEgp: body.openingBalance, minBufferEgp: body.minBuffer, horizonDays: body.horizonDays, recurringOutflows: body.recurringOutflows,
    }, deps.today());
    // Link each financing candidate back to the invoice record the SME sees.
    const candidates = result.financing_candidates.map((c) => {
      const inv = deps.store.invoices.get(c.receivable_id);
      return { ...c, internalId: inv?.internalId, etaUuid: inv?.etaUuid };
    });
    return { ...result, financing_candidates: candidates };
  });

  app.get('/audit', async () => deps.store.audit.all());

  /** The audit trail of one company: the SME itself and every record that belongs to it. */
  app.get('/smes/:smeId/activity', async (req) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    const ids = new Set<string>([sme.id]);
    for (const t of [deps.store.invoices.bySme(sme.id), deps.store.factoring.bySme(sme.id), deps.store.suppliers.bySme(sme.id),
      deps.store.supplierPayments.bySme(sme.id), deps.store.kycSessions.bySme(sme.id)]) for (const r of t) ids.add(r.id);
    for (const u of deps.store.users.all().filter((u) => u.smeId === sme.id)) ids.add(u.id);
    return deps.store.audit.all().filter((e) => ids.has(e.entityId)).reverse().slice(0, 300);
  });

  return app;
}

const viewAssessment = <T extends { advancePiastres: number; discountPiastres: number; feePiastres: number; netAmountPiastres: number }>(a: T) => ({
  ...a, advance: toEgp(a.advancePiastres), discount: toEgp(a.discountPiastres), fee: toEgp(a.feePiastres), netAmount: toEgp(a.netAmountPiastres),
});
const viewRequest = <T extends { advancePiastres: number; discountPiastres: number; feePiastres: number }>(r: T) => ({
  ...r, advance: toEgp(r.advancePiastres), discount: toEgp(r.discountPiastres), fee: toEgp(r.feePiastres),
  payout: toEgp(r.advancePiastres - r.discountPiastres - r.feePiastres),
});
