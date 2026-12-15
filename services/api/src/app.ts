import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import type { EtaClient } from './adapters/eta.js';
import type { ForecastClient } from './adapters/forecast.js';
import type { FactoringRegistry } from './adapters/fra-registry.js';
import type { IdentityProvider } from './adapters/identity.js';
import type { LoanCore } from './adapters/loan-core.js';
import type { PaymentProvider, ScreeningProvider } from './adapters/payments.js';
import type { SmsSender } from './adapters/sms.js';
import { authorize, principalOf, registerAuth } from './auth/authenticate.js';
import { can, PERMISSIONS, type Permission } from './auth/permissions.js';
import { StepUpService } from './auth/step-up.js';
import type { AppConfig } from './config/index.js';
import { registerIdempotency } from './infra/idempotency.js';
import { LockBusyError, rateLimit, withLock, type KeyValue } from './infra/kv.js';
import { AppError, notFound, unprocessable } from './lib/errors.js';
import { isValidEgyptianIban, normalizeIban } from './lib/iban.js';
import { toEgp } from './lib/money.js';
import { ApprovalService } from './modules/approvals/approval-service.js';
import { CashflowService } from './modules/cashflow/cashflow-service.js';
import { FactoringService } from './modules/factoring/factoring-service.js';
import { InvoiceService } from './modules/invoices/invoice-service.js';
import { SupplierPaymentService } from './modules/payments/supplier-payment-service.js';
import { SmeService } from './modules/smes/sme-service.js';
import type { Store } from './repositories/store.js';

export interface Deps {
  config: AppConfig;
  store: Store;
  kv: KeyValue;
  eta: EtaClient;
  registry: FactoringRegistry;
  loanCore: LoanCore;
  payments: PaymentProvider;
  screening: ScreeningProvider;
  forecast: ForecastClient;
  sms: SmsSender;
  identity: IdentityProvider;
  /** Injected clock so tests and demos can fix "today". */
  today: () => string;
  close: () => Promise<void>;
}

const egp = z.number().positive().max(1_000_000_000);
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const API_RATE = { max: 300, windowSec: 60 };

export function buildApp(deps: Deps): FastifyInstance {
  const app = Fastify({ logger: deps.config.env !== 'test', trustProxy: true, bodyLimit: 6 * 1024 * 1024 });
  const credit = deps.config.credit;
  const LINE = 'BANK-LINE-1';

  // Commands like /accept carry no body; accept an empty JSON body instead of failing.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (body === '') return done(null, undefined);
    try { done(null, JSON.parse(body as string)); } catch (e) { (e as { statusCode?: number }).statusCode = 400; done(e as Error, undefined); }
  });

  const smes = new SmeService(deps.store);
  const invoices = new InvoiceService(deps.store, deps.eta);
  const factoring = new FactoringService(deps.store, invoices, deps.registry, deps.loanCore, deps.payments, credit, LINE);
  const supplierPayments = new SupplierPaymentService(deps.store, deps.payments, deps.screening, deps.registry, deps.loanCore, credit, deps.config.payments, LINE);
  const cashflow = new CashflowService(deps.store, deps.forecast);
  const stepUp = new StepUpService(deps.kv, deps.store, deps.sms, deps.identity);
  const approvals = new ApprovalService(deps.store);

  // Two-person change of an SME's payout account (fraud-sensitive).
  approvals.register('payout_account.change', async (a, checker) => {
    const sme = await smes.get(a.entityId);
    sme.payoutIban = String(a.payload.iban);
    await deps.store.smes.put(sme);
    await deps.store.audit.append({ actor: checker.subject, action: 'sme.payout_account_changed', entity: 'sme', entityId: sme.id,
      details: { ibanLast4: sme.payoutIban.slice(-4), approvalId: a.id } });
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: 'invalid_request', issues: err.issues });
    if (err instanceof AppError) return reply.status(err.statusCode).send({ error: err.code, message: err.message });
    if (err instanceof LockBusyError) return reply.status(409).send({ error: 'busy', message: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return reply.status(status).send({ error: 'bad_request', message: (err as Error).message });
    app.log.error(err);
    return reply.status(500).send({ error: 'internal', message: 'Unexpected error' });
  });

  registerAuth(app, deps.config.auth, deps.kv);
  registerIdempotency(app, deps.kv, (req) => principalOf(req).subject);
  app.addHook('preHandler', async (req) => {
    if (req.routeOptions.config?.public || !req.principal) return;
    const rl = await rateLimit(deps.kv, `api:${req.principal.subject}`, API_RATE.max, API_RATE.windowSec);
    if (!rl.allowed) throw new AppError(429, 'rate_limited', 'Too many requests. Slow down and try again in a minute');
  });

  const actor = (req: FastifyRequest) => principalOf(req).subject;
  const smeParam = (req: FastifyRequest) => (req.params as { smeId: string }).smeId;
  /** Loads the SME after checking the caller may act on it. */
  const smeFor = async (req: FastifyRequest, perm: Permission) => { authorize(req, perm, smeParam(req)); return smes.get(smeParam(req)); };
  const ctx = (req: FastifyRequest) => ({ ip: req.ip, userAgent: req.headers['user-agent'] });

  app.get('/health', { config: { public: true } }, async () => {
    const [kvOk] = await Promise.all([deps.kv.ping()]);
    return { status: kvOk ? 'ok' : 'degraded', engine: credit.engineVersion, store: deps.config.store, kv: kvOk };
  });

  // --- Me, sign-in second step (FRA Decision 140) ---------------------------------------------
  app.get('/me', { config: { firstFactorOnly: true } }, async (req) => {
    const p = principalOf(req);
    const perms = (Object.keys(PERMISSIONS) as Permission[]).filter((k) => can(p.roles, k, p.realm));
    return { subject: p.subject, realm: p.realm, username: p.username, roles: p.roles, companies: p.companies, secondFactor: p.secondFactor, permissions: perms };
  });

  app.get('/me/sign-ins', { config: { firstFactorOnly: true } }, async (req) => deps.store.signIns.bySubject(actor(req)));

  app.post('/auth/step-up/start', { config: { firstFactorOnly: true } }, async (req) => {
    const p = principalOf(req);
    const body = z.object({ method: z.enum(['sms_location', 'sms_selfie']), lang: z.enum(['en', 'ar']).default('en') }).parse(req.body);
    return stepUp.start(p, body.method, p.phone, body.lang, ctx(req));
  });

  app.post('/auth/step-up/verify', { config: { firstFactorOnly: true } }, async (req) => {
    const body = z.object({
      code: z.string().regex(/^\d{6}$/),
      location: z.object({ lat: z.number(), lon: z.number(), accuracyM: z.number().optional() }).optional(),
      selfieJpegBase64: z.string().max(5_000_000).optional(),
    }).parse(req.body);
    return stepUp.verify(principalOf(req), body, ctx(req));
  });

  // --- SMEs -------------------------------------------------------------------
  app.post('/smes', async (req, reply) => {
    authorize(req, 'company.onboard');
    const body = z.object({
      legalName: z.string().min(2),
      taxRegistrationNo: z.string(),
      commercialRegistryNo: z.string().optional(),
      etaOnboardedOn: isoDay.optional(),
      iscoreScore: z.number().int().min(0).max(1000).optional(),
      payoutIban: z.string().optional(),
      etaCredentials: z.object({ clientId: z.string(), clientSecret: z.string() }).optional(),
    }).parse(req.body);
    return reply.status(201).send(SmeService.view(await smes.onboard(body, actor(req))));
  });

  app.get('/smes/:smeId', async (req) => SmeService.view(await smeFor(req, 'company.read')));

  app.post('/smes/:smeId/kyc', async (req) => {
    authorize(req, 'kyc.decide');
    const { status } = z.object({ status: z.enum(['verified', 'rejected']) }).parse(req.body);
    return SmeService.view(await smes.setKycStatus(smeParam(req), status, actor(req)));
  });

  /** Staff propose a new payout account; a different person approves it (maker-checker). */
  app.post('/smes/:smeId/payout-account', async (req, reply) => {
    const p = authorize(req, 'payout_account.propose');
    await smes.get(smeParam(req));
    const body = z.object({ iban: z.string(), signedRequestRef: z.string().min(3) }).parse(req.body);
    if (!isValidEgyptianIban(body.iban)) throw unprocessable('Not a valid Egyptian IBAN');
    const a = await approvals.propose('payout_account.change', 'sme', smeParam(req), { iban: normalizeIban(body.iban), signedRequestRef: body.signedRequestRef }, p);
    return reply.status(202).send(a);
  });

  // --- Approvals (maker-checker) ----------------------------------------------------------------
  app.get('/approvals', async (req) => { authorize(req, 'approvals.read'); return deps.store.approvals.pending(); });

  app.post('/approvals/:id/decide', async (req) => {
    const p = principalOf(req);
    if (p.realm !== 'staff') throw new AppError(403, 'forbidden', 'Staff only');
    const body = z.object({ decision: z.enum(['approve', 'reject']), reason: z.string().max(1000).optional() }).parse(req.body);
    return approvals.decide((req.params as { id: string }).id, body.decision, p, body.reason);
  });

  app.post('/approvals/:id/cancel', async (req) => approvals.cancel((req.params as { id: string }).id, principalOf(req)));

  // --- Invoice & data hub ------------------------------------------------------------
  app.post('/smes/:smeId/invoices/sync', async (req) => {
    const sme = await smeFor(req, 'invoices.sync');
    const body = z.object({ from: isoDay, to: isoDay }).parse(req.body);
    return withLock(deps.kv, `eta-sync:${sme.id}`, 300, () => invoices.syncFromEta(sme, body, actor(req)));
  });

  app.get('/smes/:smeId/invoices', async (req) => {
    const sme = await smeFor(req, 'invoices.read');
    const { direction } = z.object({ direction: z.enum(['receivable', 'payable']).optional() }).parse(req.query);
    const list = await deps.store.invoices.bySme(sme.id, direction);
    const names = new Map<string, string>();
    for (const id of new Set(list.map((i) => i.counterpartyId))) {
      const cp = await deps.store.counterparties.get(id);
      if (cp) names.set(id, cp.legalName);
    }
    return list.map((i) => ({ ...i, total: toEgp(i.totalPiastres), counterparty: names.get(i.counterpartyId) }));
  });

  app.post('/invoices/:invoiceId/paid', async (req) => {
    authorize(req, 'repayment.record');
    const { paidAt } = z.object({ paidAt: isoDay }).parse(req.body);
    const inv = await invoices.markPaid((req.params as { invoiceId: string }).invoiceId, paidAt, actor(req));
    for (const r of await deps.store.factoring.byInvoice(inv.id)) {
      await factoring.settleIfPaid(r.id, actor(req));
    }
    return inv;
  });

  // --- Credit & factoring ---------------------------------------------------------------
  app.post('/smes/:smeId/factoring/quote', async (req) => {
    const sme = await smeFor(req, 'financing.quote');
    const { invoiceIds } = z.object({ invoiceIds: z.array(z.string()).min(1).max(50) }).parse(req.body);
    return (await factoring.assess(sme, invoiceIds, deps.today(), actor(req))).map(viewAssessment);
  });

  app.post('/smes/:smeId/factoring/offers', async (req, reply) => {
    const sme = await smeFor(req, 'financing.quote');
    const { invoiceIds } = z.object({ invoiceIds: z.array(z.string()).min(1).max(50) }).parse(req.body);
    const r = await factoring.createOffer(sme, invoiceIds, deps.today(), actor(req));
    return reply.status(r.request ? 201 : 422).send({
      offer: r.request && viewRequest(r.request), declined: r.declined, assessments: r.assessments.map(viewAssessment),
    });
  });

  app.post('/factoring/:requestId/accept', { config: { idempotent: true } }, async (req) => {
    const id = (req.params as { requestId: string }).requestId;
    const fr = await factoring.get(id);
    authorize(req, 'financing.sign', fr.smeId);
    return viewRequest(await withLock(deps.kv, `factoring:${id}`, 120, () => factoring.accept(id, deps.today(), actor(req))));
  });

  app.get('/factoring/:requestId', async (req) => {
    const fr = await factoring.get((req.params as { requestId: string }).requestId);
    authorize(req, 'financing.read', fr.smeId);
    return viewRequest(fr);
  });

  // --- Supplier payments ------------------------------------------------------------------
  app.post('/smes/:smeId/suppliers', async (req, reply) => {
    const sme = await smeFor(req, 'suppliers.manage');
    const body = z.object({
      taxRegistrationNo: z.string().regex(/^\d{9}$/), legalName: z.string().min(2), iban: z.string(), accountName: z.string().min(2),
    }).parse(req.body);
    return reply.status(201).send(await supplierPayments.addSupplier(sme, body, actor(req)));
  });

  app.post('/smes/:smeId/supplier-payments', { config: { idempotent: true } }, async (req, reply) => {
    const sme = await smeFor(req, 'supplier_payments.create');
    const body = z.object({
      supplierId: z.string(), amount: egp, scheduledFor: isoDay, etaInvoiceUuid: z.string().optional(),
      mode: z.enum(['own_funds', 'supplier_finance']), repaymentDate: isoDay.optional(),
    }).parse(req.body);
    const r = await supplierPayments.createPayment(sme, { ...body, amountPiastres: Math.round(body.amount * 100) }, deps.today(), actor(req));
    return reply.status(201).send({ payment: r.payment, financing: r.financing && viewRequest(r.financing) });
  });

  app.post('/supplier-payments/:paymentId/approve', { config: { idempotent: true } }, async (req) => {
    const id = (req.params as { paymentId: string }).paymentId;
    const payment = await deps.store.supplierPayments.get(id);
    if (!payment) throw notFound('Supplier payment');
    authorize(req, 'supplier_payments.approve', payment.smeId);
    return withLock(deps.kv, `supplier-payment:${id}`, 120, () => supplierPayments.approve(id, actor(req), actor(req)));
  });

  // --- Cash-flow manager ---------------------------------------------------------------------
  app.post('/smes/:smeId/cashflow/forecast', async (req) => {
    const sme = await smeFor(req, 'cashflow.read');
    const body = z.object({
      openingBalance: z.number(), minBuffer: z.number().min(0), horizonDays: z.number().int().min(7).max(180).optional(),
      recurringOutflows: z.array(z.object({ name: z.string(), amount: egp, day_of_month: z.number().int().min(1).max(28) })).optional(),
    }).parse(req.body);
    const result = await cashflow.forecast(sme, {
      openingBalanceEgp: body.openingBalance, minBufferEgp: body.minBuffer, horizonDays: body.horizonDays, recurringOutflows: body.recurringOutflows,
    }, deps.today());
    // Link each financing candidate back to the invoice record the SME sees.
    const candidates = await Promise.all(result.financing_candidates.map(async (c) => {
      const inv = await deps.store.invoices.get(c.receivable_id);
      return { ...c, internalId: inv?.internalId, etaUuid: inv?.etaUuid };
    }));
    return { ...result, financing_candidates: candidates };
  });

  // --- Audit (the digital record) ---------------------------------------------------------------
  app.get('/audit', async (req) => { authorize(req, 'audit.read'); return deps.store.audit.all(); });
  app.get('/audit/verify', async (req) => { authorize(req, 'audit.read'); return deps.store.audit.verify(); });

  return app;
}

const viewAssessment = <T extends { advancePiastres: number; discountPiastres: number; feePiastres: number; netAmountPiastres: number }>(a: T) => ({
  ...a, advance: toEgp(a.advancePiastres), discount: toEgp(a.discountPiastres), fee: toEgp(a.feePiastres), netAmount: toEgp(a.netAmountPiastres),
});
const viewRequest = <T extends { advancePiastres: number; discountPiastres: number; feePiastres: number }>(r: T) => ({
  ...r, advance: toEgp(r.advancePiastres), discount: toEgp(r.discountPiastres), fee: toEgp(r.feePiastres),
  payout: toEgp(r.advancePiastres - r.discountPiastres - r.feePiastres),
});
