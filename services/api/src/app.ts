import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { HttpEtaClient, MockEtaClient, type EtaClient } from './adapters/eta.js';
import { HttpForecastClient, type ForecastClient } from './adapters/forecast.js';
import { InMemoryFactoringRegistry, type FactoringRegistry } from './adapters/fra-registry.js';
import { MockLoanCore, type LoanCore } from './adapters/loan-core.js';
import { MockPaymentProvider, MockScreeningProvider, type PaymentProvider, type ScreeningProvider } from './adapters/payments.js';
import { loadConfig, type AppConfig } from './config/index.js';
import { isoDate } from './lib/dates.js';
import { AppError } from './lib/errors.js';
import { toEgp, toPiastres } from './lib/money.js';
import type { FactoringRequest } from './domain/types.js';
import { netAmount } from './modules/credit/scoring.js';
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
  /** Injected clock so tests and demos can fix "today". */
  today: () => string;
  /** Demo deployments only: wipes the in-memory data and loads the demo SME again. */
  resetDemo?: () => Promise<void>;
}

export function defaultDeps(config = loadConfig()): Deps {
  return {
    config,
    store: createInMemoryStore(),
    eta: config.eta.mode === 'live' ? new HttpEtaClient(config.eta.identityBaseUrl, config.eta.apiBaseUrl) : new MockEtaClient(),
    registry: new InMemoryFactoringRegistry(),
    loanCore: new MockLoanCore(),
    payments: new MockPaymentProvider(),
    screening: new MockScreeningProvider(),
    forecast: new HttpForecastClient(config.forecastServiceUrl),
    today: () => isoDate(new Date()),
  };
}

// Authentication goes through Keycloak (OIDC) in production. Until then the
// acting user is taken from a header so that every action is attributed in the audit log.
const actorOf = (req: FastifyRequest) => String(req.headers['x-actor'] ?? 'anonymous');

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

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: 'invalid_request', issues: err.issues });
    if (err instanceof AppError) return reply.status(err.statusCode).send({ error: err.code, message: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return reply.status(status).send({ error: 'bad_request', message: (err as Error).message });
    app.log.error(err);
    return reply.status(500).send({ error: 'internal', message: 'Unexpected error' });
  });

  app.get('/health', async () => ({ status: 'ok', engine: credit.engineVersion }));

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
    return reply.status(201).send(SmeService.view(smes.onboard(body, actorOf(req))));
  });

  app.get('/smes', async () => deps.store.smes.all().map(SmeService.view));

  app.get('/smes/:smeId', async (req) => SmeService.view(smes.get((req.params as { smeId: string }).smeId)));

  app.post('/smes/:smeId/kyc', async (req) => {
    const { status } = z.object({ status: z.enum(['verified', 'rejected']) }).parse(req.body);
    return SmeService.view(smes.setKycStatus((req.params as { smeId: string }).smeId, status, actorOf(req)));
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
    const requests = deps.store.factoring.bySme(sme.id).filter((r) => !['declined', 'expired', 'cancelled'].includes(r.status));
    return all.filter((i) => !direction || i.direction === direction).map((i) => {
      const fin = requests.filter((r) => r.invoiceIds.includes(i.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      const cp = deps.store.counterparties.get(i.counterpartyId);
      return {
        ...i, total: toEgp(i.totalPiastres), netAmount: toEgp(netAmount(i, adjustments)),
        counterparty: cp?.legalName, counterpartyTaxNo: cp?.taxRegistrationNo,
        financing: fin && { requestId: fin.id, kind: fin.kind, status: fin.status },
      };
    });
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

  // SME accepts (maker): FRA registry check and freeze. Money moves only after an analyst approves.
  app.post('/factoring/:requestId/accept', async (req) =>
    viewRequest(await factoring.accept((req.params as { requestId: string }).requestId, actorOf(req))));

  app.get('/factoring/:requestId', async (req) => viewRequest(factoring.get((req.params as { requestId: string }).requestId)));

  app.get('/smes/:smeId/factoring', async (req) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    return deps.store.factoring.bySme(sme.id).sort(newestFirst).map(detailed);
  });

  // --- Ops & credit console -----------------------------------------------------------------
  app.get('/ops/factoring', async (req) => {
    const { status } = z.object({ status: z.enum(['offered', 'accepted', 'disbursed', 'settled', 'declined', 'expired', 'cancelled']).optional() }).parse(req.query);
    return deps.store.factoring.all().filter((r) => r.kind === 'factoring' && (!status || r.status === status)).sort(newestFirst).map(detailed);
  });

  app.get('/ops/factoring/:requestId', async (req) => {
    const r = factoring.get((req.params as { requestId: string }).requestId);
    const ids = new Set([r.id, ...r.invoiceIds]);
    return { ...detailed(r), audit: deps.store.audit.all().filter((e) => ids.has(e.entityId)) };
  });

  // Analyst decision (checker). Approval books the contract and pays out; the accepter cannot approve.
  app.post('/factoring/:requestId/approve', async (req) => {
    const { note } = z.object({ note: z.string().max(500).optional() }).parse(req.body ?? {});
    return detailed(await factoring.approve((req.params as { requestId: string }).requestId, deps.today(), actorOf(req), note));
  });

  app.post('/factoring/:requestId/reject', async (req) => {
    const { note } = z.object({ note: z.string().min(3).max(500) }).parse(req.body);
    return detailed(await factoring.reject((req.params as { requestId: string }).requestId, actorOf(req), note));
  });

  // --- Supplier payments ------------------------------------------------------------------
  app.post('/smes/:smeId/suppliers', async (req, reply) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    const body = z.object({
      taxRegistrationNo: z.string().regex(/^\d{9}$/), legalName: z.string().min(2), iban: z.string(), accountName: z.string().min(2),
    }).parse(req.body);
    return reply.status(201).send(await supplierPayments.addSupplier(sme, body, actorOf(req)));
  });

  app.get('/smes/:smeId/suppliers', async (req) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    return deps.store.suppliers.bySme(sme.id).map((s) => ({ ...s, legalName: deps.store.counterparties.get(s.counterpartyId)?.legalName }));
  });

  app.get('/smes/:smeId/supplier-payments', async (req) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    return deps.store.supplierPayments.bySme(sme.id).sort(newestFirst).map((p) => {
      const fin = p.financingRequestId ? deps.store.factoring.get(p.financingRequestId) : undefined;
      return { ...p, amount: toEgp(p.amountPiastres), financing: fin && viewRequest(fin) };
    });
  });

  app.post('/smes/:smeId/supplier-payments/quote', async (req) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    const body = z.object({ supplierId: z.string(), amount: egp, etaInvoiceUuid: z.string(), repaymentDate: isoDay }).parse(req.body);
    const q = await supplierPayments.quoteSupplierFinance(sme, { ...body, amountPiastres: toPiastres(body.amount) }, deps.today());
    return { ...q, discount: toEgp(q.discountPiastres), fee: toEgp(q.feePiastres), repayment: toEgp(q.repaymentPiastres) };
  });

  app.post('/smes/:smeId/supplier-payments', async (req, reply) => {
    const sme = smes.get((req.params as { smeId: string }).smeId);
    const body = z.object({
      supplierId: z.string(), amount: egp, scheduledFor: isoDay, etaInvoiceUuid: z.string().optional(),
      mode: z.enum(['own_funds', 'supplier_finance']), repaymentDate: isoDay.optional(),
    }).parse(req.body);
    const r = await supplierPayments.createPayment(sme, { ...body, amountPiastres: toPiastres(body.amount) }, deps.today(), actorOf(req));
    return reply.status(201).send({ payment: r.payment, financing: r.financing && viewRequest(r.financing) });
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
    const candidates = result.financing_candidates.flatMap((c) => {
      const inv = deps.store.invoices.get(c.receivable_id);   // reserves of financed invoices have no record of their own
      return inv ? [{ ...c, internalId: inv.internalId, etaUuid: inv.etaUuid }] : [];
    });
    return { ...result, financing_candidates: candidates };
  });

  app.get('/audit', async () => deps.store.audit.all());

  app.get('/meta', async () => ({
    engineVersion: credit.engineVersion, today: deps.today(), demo: Boolean(deps.resetDemo),
    dualApprovalThreshold: toEgp(deps.config.payments.dualApprovalThresholdPiastres),
  }));

  if (deps.resetDemo) {
    const reset = deps.resetDemo;
    app.post('/demo/reset', async (req) => {
      await reset();
      app.log.info({ actor: actorOf(req) }, 'Demo data reset');
      return { status: 'reset' };
    });
  }

  /** A factoring request with its SME, invoices and the credit assessment behind each one. */
  function detailed(r: FactoringRequest) {
    const sme = deps.store.smes.get(r.smeId);
    return {
      ...viewRequest(r),
      sme: sme && { id: sme.id, legalName: sme.legalName, taxRegistrationNo: sme.taxRegistrationNo, kycStatus: sme.kycStatus, iscoreScore: sme.iscoreScore, etaOnboardedOn: sme.etaOnboardedOn },
      items: r.invoiceIds.map((invoiceId, k) => {
        const inv = deps.store.invoices.get(invoiceId)!;
        const a = r.assessmentIds[k] ? deps.store.assessments.get(r.assessmentIds[k]) : undefined;
        return {
          invoiceId, internalId: inv.internalId, etaUuid: inv.etaUuid, dueDate: inv.dueDate, issuedAt: inv.issuedAt, total: toEgp(inv.totalPiastres),
          paidAt: inv.paidAt, counterparty: deps.store.counterparties.get(inv.counterpartyId)?.legalName, assessment: a && viewAssessment(a),
        };
      }),
    };
  }

  return app;
}

const newestFirst = (a: { createdAt: string }, b: { createdAt: string }) => b.createdAt.localeCompare(a.createdAt);
const viewAssessment = <T extends { advancePiastres: number; discountPiastres: number; feePiastres: number; netAmountPiastres: number }>(a: T) => ({
  ...a, advance: toEgp(a.advancePiastres), discount: toEgp(a.discountPiastres), fee: toEgp(a.feePiastres), netAmount: toEgp(a.netAmountPiastres),
});
const viewRequest = <T extends { advancePiastres: number; discountPiastres: number; feePiastres: number }>(r: T) => ({
  ...r, advance: toEgp(r.advancePiastres), discount: toEgp(r.discountPiastres), fee: toEgp(r.feePiastres),
  payout: toEgp(r.advancePiastres - r.discountPiastres - r.feePiastres),
});
