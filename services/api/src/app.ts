import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import type { CreditBureau } from './adapters/bureau.js';
import type { UserDirectory } from './adapters/directory.js';
import type { EmailSender } from './adapters/email.js';
import type { ESignatureProvider } from './adapters/esign.js';
import type { CreditInsurer } from './adapters/insurance.js';
import type { EtaClient } from './adapters/eta.js';
import type { ForecastClient } from './adapters/forecast.js';
import type { FactoringRegistry } from './adapters/fra-registry.js';
import type { IdentityProvider } from './adapters/identity.js';
import type { LoanCore } from './adapters/loan-core.js';
import type { PaymentProvider, ScreeningProvider } from './adapters/payments.js';
import type { SmsSender } from './adapters/sms.js';
import type { DocumentStorage } from './adapters/storage.js';
import { authorize, authorizeBank, authorizeBuyer, principalOf, registerAuth } from './auth/authenticate.js';
import { BUYER_PERMISSIONS, can, PERMISSIONS, type BuyerPermission, type Permission } from './auth/permissions.js';
import { StepUpService } from './auth/step-up.js';
import type { AppConfig } from './config/index.js';
import { registerIdempotency } from './infra/idempotency.js';
import { LockBusyError, rateLimit, withLock, type KeyValue } from './infra/kv.js';
import { AppError, conflict, notFound, unprocessable } from './lib/errors.js';
import { isValidEgyptianIban, normalizeIban } from './lib/iban.js';
import { addDays } from './lib/dates.js';
import { toEgp } from './lib/money.js';
import { FieldCipher } from './lib/secrets.js';
import { ApprovalService } from './modules/approvals/approval-service.js';
import { OnboardingService, type OwnerInput } from './modules/onboarding/onboarding-service.js';
import { BuyerService } from './modules/buyers/buyer-service.js';
import { CashflowService } from './modules/cashflow/cashflow-service.js';
import { AccountingService } from './modules/accounting/accounting-service.js';
import { PERSONAS, STAFF_PERSONAS } from './dev-personas.js';
import { AmlService } from './modules/compliance/aml-service.js';
import { assertCategory, COMPLAINT_CATEGORIES, ComplaintsService } from './modules/compliance/complaints-service.js';
import { assertCustomer, PrivacyService } from './modules/compliance/privacy-service.js';
import { ReportsService } from './modules/compliance/reports-service.js';
import type { AccountingSystem } from './adapters/accounting.js';
import { FundingService } from './modules/funding/funding-service.js';
import { CreditReviewService, reviewView } from './modules/credit/credit-review-service.js';
import type { AdvancePosition } from './modules/factoring/advance-account.js';
import { FactoringService } from './modules/factoring/factoring-service.js';
import { OperationsService } from './modules/factoring/operations-service.js';
import { InvoiceService } from './modules/invoices/invoice-service.js';
import { SupplierPaymentService } from './modules/payments/supplier-payment-service.js';
import { SmeService } from './modules/smes/sme-service.js';
import type { Store } from './repositories/store.js';
import { encodeNotices, simulatedNotices, withSimulationScope } from './lib/simulation.js';
import { MockSms } from './adapters/sms.js';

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
  directory: UserDirectory;
  storage: DocumentStorage;
  bureau: CreditBureau;
  esign: ESignatureProvider;
  email: EmailSender;
  insurer: CreditInsurer;
  /** General ledger (Odoo). */
  accounting: AccountingSystem;
  /** Injected clock so tests and demos can fix "today". */
  today: () => string;
  close: () => Promise<void>;
}

const egp = z.number().positive().max(1_000_000_000);
const mobile = z.string().regex(/^\+20\d{10}$/, 'Egyptian mobile in +20 format');
const lang = z.enum(['en', 'ar']).default('en');
const companyRole = z.enum(['owner', 'signatory', 'finance_manager', 'viewer']);
const collectionRoute = z.enum(['buyer_direct', 'notified', 'undisclosed']).default('undisclosed');
const b64 = z.string().max(8_000_000);
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const API_RATE = { max: 300, windowSec: 60 };

export function buildApp(deps: Deps): FastifyInstance {
  // Identity checks carry three photos as base64: allow up to 24 MB bodies.
  const app = Fastify({ logger: deps.config.env !== 'test', trustProxy: true, bodyLimit: 24 * 1024 * 1024 });
  const credit = deps.config.credit;
  const LINE = 'BANK-LINE-1';
  const COLLECTION_ACCOUNT = 'TADFUQ-COLLECTION-1';

  // Commands like /accept carry no body; accept an empty JSON body instead of failing.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (body === '') return done(null, undefined);
    try { done(null, JSON.parse(body as string)); } catch (e) { (e as { statusCode?: number }).statusCode = 400; done(e as Error, undefined); }
  });

  const smes = new SmeService(deps.store);
  const invoices = new InvoiceService(deps.store, deps.eta);
  const factoring = new FactoringService(deps.store, invoices, deps.registry, deps.loanCore, deps.payments, credit, LINE, deps.bureau, deps.esign);
  const stepUp = new StepUpService(deps.kv, deps.store, deps.sms, deps.identity);
  const approvals = new ApprovalService(deps.store);
  const supplierPayments = new SupplierPaymentService({
    store: deps.store, payments: deps.payments, screening: deps.screening, registry: deps.registry, loanCore: deps.loanCore, esign: deps.esign,
    sms: deps.sms, approvals, invoices, credit, policy: deps.config.payments, creditLineId: LINE, today: deps.today,
  });
  const onboarding = new OnboardingService({
    store: deps.store, kv: deps.kv, eta: deps.eta, invoices, directory: deps.directory, identity: deps.identity,
    payments: deps.payments, sms: deps.sms, storage: deps.storage, cipher: new FieldCipher(deps.config.fieldKey),
    policy: deps.config.onboarding, today: deps.today, showSimulated: deps.config.pilot.showSimulated,
  });
  const ops = new OperationsService({
    store: deps.store, approvals, loanCore: deps.loanCore, payments: deps.payments, registry: deps.registry, insurer: deps.insurer,
    policy: credit, creditLineId: LINE, collectionAccount: COLLECTION_ACCOUNT, today: deps.today,
    notify: (smeId, en, ar) => onboarding.notifyCompany(smeId, en, ar),
  });
  const buyersSvc = new BuyerService({
    store: deps.store, esign: deps.esign, sms: deps.sms, email: deps.email, policy: credit, collectionAccount: deps.config.collectionAccount,
    today: deps.today, notifySme: (smeId, en, ar) => onboarding.notifyCompany(smeId, en, ar),
  });
  const cashflow = new CashflowService({ store: deps.store, client: deps.forecast, sms: deps.sms, policy: deps.config.cashflow, positionOf: (r) => ops.positionOf(r), today: deps.today });
  const accounting = new AccountingService({ store: deps.store, gl: deps.accounting, loanCore: deps.loanCore, policy: deps.config.accounting, today: deps.today });
  const funding = new FundingService({ store: deps.store, approvals, ops, sms: deps.sms, email: deps.email, policy: credit, today: deps.today });
  const aml = new AmlService({ store: deps.store, screening: deps.screening, approvals, policy: deps.config.compliance.aml, today: deps.today });
  const complaints = new ComplaintsService({ store: deps.store, sms: deps.sms, policy: deps.config.compliance.complaints, today: deps.today });
  const privacy = new PrivacyService({ store: deps.store, approvals, policy: deps.config.compliance.privacy, today: deps.today });
  const reports = new ReportsService({ store: deps.store, approvals, aml, complaints, portfolio: () => funding.portfolio() });
  // Compliance holds come first: a held company gets no offers, payouts or supplier payments.
  ops.setAllocator(async (r, pending) => ((await aml.holdReasons(r.smeId)).length ? { reason: 'Held by compliance' } : funding.chooseLine(r, pending)));
  factoring.setConcentrationCheck((buyer, advance, pending) => funding.concentrationReasons(buyer, advance, pending));
  factoring.setSmeCheck((smeId) => aml.holdReasons(smeId));
  supplierPayments.setSmeCheck((smeId) => aml.holdReasons(smeId));
  const reviews = new CreditReviewService({
    store: deps.store, kv: deps.kv, bureau: deps.bureau, storage: deps.storage, approvals, credit, onboarding: deps.config.onboarding,
    today: deps.today, notify: (smeId, en, ar) => onboarding.notifyCompany(smeId, en, ar),
    financingEnabled: () => deps.config.financingEnabled,
  });

  // Two-person change of an SME's payout account (fraud-sensitive).
  approvals.register('payout_account.change', async (a, checker) => {
    const sme = await smes.get(a.entityId);
    sme.payoutIban = String(a.payload.iban);
    if (a.payload.bank) sme.payoutBank = String(a.payload.bank);
    if (a.payload.accountHolder) sme.payoutAccountHolder = String(a.payload.accountHolder);
    await deps.store.smes.put(sme);
    await deps.store.audit.append({ actor: checker.subject, action: 'sme.payout_account_changed', entity: 'sme', entityId: sme.id,
      details: { ibanLast4: sme.payoutIban.slice(-4), approvalId: a.id } });
    // Every new payout account is confirmed with a test transfer (FRA Decision 140).
    await onboarding.startPayoutVerification(sme, checker.subject);
    await onboarding.notifyCompany(sme.id,
      `Tadfuq: the payout account for ${sme.legalName} was changed to the account ending ${sme.payoutIban.slice(-4)}. If you did not ask for this, call Tadfuq now.`,
      `تدفق: تم تغيير حساب الصرف لـ ${sme.legalName} إلى الحساب المنتهي بـ ${sme.payoutIban.slice(-4)}. إن لم تطلب ذلك اتصل بتدفق فورًا.`);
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

  registerAuth(app, deps.config.auth, deps.kv, async (subject) => [
    ...(await deps.store.companyUsers.bySubject(subject)).filter((u) => u.status === 'active').map((u) => ({ kind: 'sme' as const, id: u.smeId, role: u.role })),
    ...(await deps.store.buyerUsers.bySubject(subject)).filter((u) => u.status === 'active').map((u) => ({ kind: 'buyer' as const, id: u.counterpartyId, role: u.role })),
    ...(await deps.store.bankUsers.bySubject(subject)).filter((u) => u.status === 'active').map((u) => ({ kind: 'bank' as const, id: u.bankId, role: u.role })),
  ]);
  registerIdempotency(app, deps.kv, (req) => principalOf(req).subject);
  if (deps.config.pilot.showSimulated) {
    // Pilot: hand back what a simulated service would have delivered to this caller (an SMS code).
    app.addHook('onRequest', (_req, _reply, done) => withSimulationScope(done));
    app.addHook('onSend', async (_req, reply, payload) => {
      const list = simulatedNotices();
      if (list.length) reply.header('x-tadfuq-simulated', encodeNotices(list));
      return payload;
    });
  }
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

  /** Public: what the web apps need before sign-in (pilot banner). */
  app.get('/settings', { config: { public: true } }, async () => ({
    pilot: deps.config.pilot.showSimulated,
    financing: deps.config.financingEnabled,
    simulated: deps.config.pilot.showSimulated
      ? [deps.sms instanceof MockSms && 'sms', deps.config.eta.mode !== 'live' && 'eta', 'ekyc', 'bureau', 'bank'].filter(Boolean)
      : [],
  }));

  // --- Me, sign-in second step (FRA Decision 140) ---------------------------------------------
  app.get('/me', { config: { firstFactorOnly: true } }, async (req) => {
    const p = principalOf(req);
    const permsFor = (roles: string[], realm: 'staff' | 'customers') => (Object.keys(PERMISSIONS) as Permission[]).filter((k) => can(roles, k, realm));
    if (p.realm === 'staff') {
      return { subject: p.subject, realm: p.realm, username: p.username, roles: p.roles, secondFactor: p.secondFactor, permissions: permsFor(p.roles, 'staff') };
    }
    // Invitations for this verified mobile number become memberships on first sign-in.
    for (const smeId of await onboarding.claimInvitations(p.subject, p.phone)) {
      const u = (await deps.store.companyUsers.bySubject(p.subject)).find((x) => x.smeId === smeId);
      if (u) { p.companies.push(smeId); p.companyRoles[smeId] = [u.role]; }
    }
    const companies = await Promise.all(p.companies.map(async (id) => {
      const sme = await deps.store.smes.get(id);
      const roles = p.companyRoles[id] ?? [];
      return { smeId: id, legalName: sme?.legalName, status: sme?.status, roles, permissions: permsFor(roles, 'customers') };
    }));
    for (const cpId of await buyersSvc.claimInvitations(p.subject, p.phone)) {
      const u = (await deps.store.buyerUsers.bySubject(p.subject)).find((x) => x.counterpartyId === cpId);
      if (u) p.buyerRoles[cpId] = [u.role];
    }
    const buyers = await Promise.all(Object.entries(p.buyerRoles).map(async ([id, roles]) => {
      const b = await deps.store.counterparties.get(id);
      return { counterpartyId: id, legalName: b?.legalName, status: b?.buyerPortalStatus ?? 'not_registered', roles,
        permissions: (Object.keys(BUYER_PERMISSIONS) as BuyerPermission[]).filter((k) => roles.some((r) => (BUYER_PERMISSIONS[k] as readonly string[]).includes(r))) };
    }));
    for (const bankId of await funding.claimInvitations(p.subject, p.phone)) {
      const u = (await deps.store.bankUsers.bySubject(p.subject)).find((x) => x.bankId === bankId);
      if (u) p.bankRoles[bankId] = [u.role];
    }
    const banks = await Promise.all(Object.entries(p.bankRoles).map(async ([id, roles]) => ({ bankId: id, name: (await deps.store.banks.get(id))?.name, roles })));
    return { subject: p.subject, realm: p.realm, username: p.username, secondFactor: p.secondFactor, companies, buyers, banks };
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

  // --- Sign-up and onboarding (system manual, section 2) ---------------------------------------
  app.post('/signup/start', { config: { public: true } }, async (req) => {
    const body = z.object({ phone: mobile, lang }).parse(req.body);
    return onboarding.signupStart(body.phone, body.lang, req.ip);
  });

  app.post('/signup/complete', { config: { public: true } }, async (req, reply) => {
    const body = z.object({
      phone: mobile, code: z.string().regex(/^\d{6}$/), password: z.string().min(1).max(128),
      fullName: z.string().min(3).max(120), email: z.string().email().optional(), lang,
    }).parse(req.body);
    return reply.status(201).send(await onboarding.signupComplete(body));
  });

  app.post('/applications', async (req, reply) => {
    const body = z.object({
      taxRegistrationNo: z.string(), etaClientId: z.string().min(1), etaClientSecret: z.string().min(1), consent: z.boolean(),
      legalName: z.string().max(160).optional(),
    }).parse(req.body);
    const sme = await onboarding.createApplication(principalOf(req), body);
    return reply.status(201).send(await onboarding.application(sme));
  });

  app.get('/applications', async (req) => {
    authorize(req, 'applications.read');
    const { status } = z.object({ status: z.enum(['draft', 'in_review', 'active', 'declined', 'suspended']).default('in_review') }).parse(req.query);
    return Promise.all((await deps.store.smes.byStatus(status)).map((s) => onboarding.application(s)));
  });

  app.get('/smes/:smeId/application', async (req) => onboarding.application(await smeFor(req, 'company.read')));

  app.put('/smes/:smeId/application/payout-account', async (req) => {
    const sme = await smeFor(req, 'onboarding.edit');
    const body = z.object({ bank: z.string().min(2), accountHolder: z.string().min(2), iban: z.string() }).parse(req.body);
    return onboarding.setPayoutAccount(sme, principalOf(req), body);
  });

  app.post('/smes/:smeId/documents', async (req, reply) => {
    const sme = await smeFor(req, 'onboarding.edit');
    const body = z.object({
      docType: z.enum(['commercial_register', 'tax_card', 'signatory_national_id', 'bank_letter', 'bank_statement', 'other']),
      fileName: z.string().min(1).max(200), contentType: z.enum(['application/pdf', 'image/jpeg', 'image/png', 'text/csv']),
      dataBase64: b64, issuedOn: isoDay.optional(),
    }).parse(req.body);
    const { storageKey: _k, ...doc } = await onboarding.uploadDocument(sme, principalOf(req), body);
    return reply.status(201).send(doc);
  });

  app.get('/smes/:smeId/documents', async (req) => {
    const sme = await smeFor(req, 'documents.read');
    return (await deps.store.documents.bySme(sme.id)).map(({ storageKey: _k, ...d }) => d);
  });

  app.get('/documents/:documentId/content', async (req, reply) => {
    const doc = await deps.store.documents.get((req.params as { documentId: string }).documentId);
    if (!doc) throw notFound('Document');
    authorize(req, 'documents.read', doc.smeId);
    const { data } = await onboarding.openDocument(doc.id, principalOf(req));
    return reply.header('content-type', doc.contentType).header('cache-control', 'no-store')
      .header('content-disposition', `inline; filename="${encodeURIComponent(doc.fileName)}"`).send(data);
  });

  app.put('/smes/:smeId/owners', async (req) => {
    const sme = await smeFor(req, 'onboarding.edit');
    const owner = z.object({
      fullName: z.string().min(3).max(120), nationality: z.string().length(2), idType: z.enum(['national_id', 'passport']),
      idNumber: z.string().min(6).max(20), dateOfBirth: isoDay, sharePercent: z.number().min(0).max(100),
      roles: z.array(z.enum(['shareholder', 'director', 'manager', 'signatory'])).min(1), pep: z.boolean(),
    });
    const { owners } = z.object({ owners: z.array(owner).min(1).max(50) }).parse(req.body);
    return onboarding.setOwners(sme, principalOf(req), owners as OwnerInput[]);
  });

  app.post('/smes/:smeId/identity', async (req) => {
    const sme = await smeFor(req, 'identity.verify');
    const body = z.object({
      nationalId: z.string(), fullName: z.string().min(3).max(120),
      frontJpegBase64: b64, backJpegBase64: b64, selfieJpegBase64: b64,
    }).parse(req.body);
    return onboarding.verifyIdentity(sme, principalOf(req), body);
  });

  app.post('/smes/:smeId/submit', async (req) => onboarding.submit(await smeFor(req, 'onboarding.submit'), principalOf(req)));

  app.get('/smes/:smeId/payout-verification', async (req) => onboarding.payoutStatus((await smeFor(req, 'company.read')).id));

  app.post('/smes/:smeId/payout-verification/confirm', async (req) => {
    const sme = await smeFor(req, 'payout_account.confirm');
    const { amount } = z.object({ amount: z.string().max(10) }).parse(req.body);
    return onboarding.confirmPayoutAmount(sme, principalOf(req), amount);
  });

  app.post('/smes/:smeId/payout-verification/restart', async (req) => {
    const sme = await smeFor(req, 'payout_verification.restart');
    await onboarding.startPayoutVerification(sme, actor(req));
    if (deps.config.pilot.showSimulated) await onboarding.sendPendingVerifications();
    return onboarding.payoutStatus(sme.id);
  });

  // --- Company credit reviews (step 5) ------------------------------------------------------------------
  app.post('/smes/:smeId/credit-reviews', async (req, reply) => {
    const p = authorize(req, 'credit.propose');
    const { kind } = z.object({ kind: z.enum(['initial', 'annual', 'ad_hoc']).optional() }).parse(req.body ?? {});
    return reply.status(201).send(reviewView(await reviews.start(await smes.get(smeParam(req)), p, kind)));
  });

  app.get('/smes/:smeId/credit-reviews', async (req) => {
    authorize(req, 'credit.read');
    return (await deps.store.creditReviews.bySme(smeParam(req))).map(reviewView);
  });

  app.get('/credit-reviews/:id', async (req) => {
    authorize(req, 'credit.read');
    return reviewView(await reviews.get((req.params as { id: string }).id));
  });

  app.post('/credit-reviews/:id/propose', async (req) => {
    const p = authorize(req, 'credit.propose');
    const body = z.object({ decision: z.enum(['approve', 'decline']), limit: egp.optional(), note: z.string().min(5).max(2000) }).parse(req.body);
    const { review, approval } = await reviews.propose((req.params as { id: string }).id, p,
      { decision: body.decision, limitPiastres: body.limit === undefined ? undefined : Math.round(body.limit * 100), note: body.note });
    return { review: reviewView(review), approvalId: approval.id };
  });

  app.get('/credit/reviews-due', async (req) => {
    authorize(req, 'credit.read');
    const horizon = addDays(deps.today(), credit.review.noticeDays);
    return (await deps.store.smes.byStatus('active'))
      .filter((s) => s.facility && (s.facility.status === 'expired' || (s.facility.reviewDueOn !== undefined && s.facility.reviewDueOn <= horizon)))
      .map((s) => ({ smeId: s.id, legalName: s.legalName, facilityStatus: s.facility!.status, reviewDueOn: s.facility!.reviewDueOn }))
      .sort((a, b) => (a.reviewDueOn ?? '').localeCompare(b.reviewDueOn ?? ''));
  });

  /** The customer's view of its facility: limit, what is used, what is left. */
  app.get('/smes/:smeId/facility', async (req) => {
    const sme = await smeFor(req, 'company.read');
    const f = sme.facility;
    const used = await factoring.smeOutstanding(sme.id);
    return {
      status: f?.status ?? 'none', limit: f?.limitPiastres === undefined ? undefined : toEgp(f.limitPiastres), used: toEgp(used),
      available: f?.limitPiastres === undefined ? undefined : toEgp(Math.max(0, f.limitPiastres - used)), grade: f?.sellerGrade, reviewDueOn: f?.reviewDueOn,
    };
  });

  // --- Buyers: contacts, invitations, verification (step 7) ---------------------------------------------
  const buyerParam = (req: FastifyRequest) => (req.params as { counterpartyId: string }).counterpartyId;
  const smeBuyer = async (req: FastifyRequest, perm: Permission) => {
    const sme = await smeFor(req, perm);
    if (!(await deps.store.invoices.byCounterparty(buyerParam(req))).some((i) => i.smeId === sme.id)) throw notFound('Buyer');
    return sme;
  };

  app.get('/smes/:smeId/buyers', async (req) => {
    const sme = await smeFor(req, 'company.read');
    const ids = [...new Set((await deps.store.invoices.bySme(sme.id, 'receivable')).map((i) => i.counterpartyId))];
    return Promise.all(ids.map(async (id) => {
      const b = (await deps.store.counterparties.get(id))!;
      return { counterpartyId: b.id, legalName: b.legalName, taxRegistrationNo: b.taxRegistrationNo, portalStatus: b.buyerPortalStatus ?? 'not_registered',
        hasContact: Boolean(b.contact?.phone || b.contact?.email || b.contact?.address) };
    }));
  });

  app.put('/smes/:smeId/buyers/:counterpartyId/contact', async (req) => {
    await smeBuyer(req, 'buyers.invite');
    const body = z.object({ name: z.string().min(2).max(120), phone: mobile.optional(), email: z.string().email().optional(), address: z.string().max(300).optional() })
      .refine((x) => x.phone || x.email || x.address, 'Give a phone, an email or an address').parse(req.body);
    const b = (await deps.store.counterparties.get(buyerParam(req)))!;
    b.contact = { ...b.contact, ...body };
    await deps.store.counterparties.put(b);
    await deps.store.audit.append({ actor: actor(req), action: 'buyer.contact_set', entity: 'counterparty', entityId: b.id, details: { by: smeParam(req) } });
    return { counterpartyId: b.id, contact: b.contact };
  });

  const inviteBody = z.object({ fullName: z.string().min(3).max(120), phone: mobile, email: z.string().email().optional() });
  app.post('/smes/:smeId/buyers/:counterpartyId/invite', async (req, reply) => {
    const sme = await smeBuyer(req, 'buyers.invite');
    return reply.status(201).send(await buyersSvc.invite(principalOf(req), buyerParam(req), inviteBody.parse(req.body), sme.id));
  });

  app.post('/buyers/:counterpartyId/invite', async (req, reply) => {
    const p = authorize(req, 'buyers.invite');
    return reply.status(201).send(await buyersSvc.invite(p, buyerParam(req), inviteBody.parse(req.body)));
  });

  app.get('/buyers', async (req) => {
    authorize(req, 'buyers.verify');
    const { status } = z.object({ status: z.enum(['invited', 'pending_verification', 'registered', 'suspended']).default('pending_verification') }).parse(req.query);
    return Promise.all((await deps.store.counterparties.all()).filter((c) => c.buyerPortalStatus === status).map((c) => buyersSvc.profile(c.id)));
  });

  app.post('/buyers/:counterpartyId/verify', async (req) => {
    const p = authorize(req, 'buyers.verify');
    const body = z.object({ decision: z.enum(['approve', 'reject']), note: z.string().min(3).max(1000) }).parse(req.body);
    return buyersSvc.verify(p, buyerParam(req), body.decision, body.note);
  });

  app.get('/notices/awaiting-courier', async (req) => { authorize(req, 'notices.manage'); return buyersSvc.awaitingCourier(); });

  app.post('/notices/:noticeId/courier', async (req) => {
    const p = authorize(req, 'notices.manage');
    const { courierRef } = z.object({ courierRef: z.string().min(3).max(100) }).parse(req.body);
    return buyersSvc.recordCourier(p, (req.params as { noticeId: string }).noticeId, courierRef);
  });

  // --- Buyer Portal ---------------------------------------------------------------------------------------
  app.get('/buyer/:counterpartyId', async (req) => { authorizeBuyer(req, 'buyer.read', buyerParam(req)); return buyersSvc.profile(buyerParam(req)); });

  app.get('/buyer/:counterpartyId/worklist', async (req) => { authorizeBuyer(req, 'buyer.read', buyerParam(req)); return buyersSvc.worklist(buyerParam(req)); });

  app.post('/buyer/:counterpartyId/terms/start', async (req) => buyersSvc.startTerms(authorizeBuyer(req, 'buyer.sign_terms', buyerParam(req)), buyerParam(req)));

  app.post('/buyer/:counterpartyId/terms/sign', async (req) => {
    const p = authorizeBuyer(req, 'buyer.sign_terms', buyerParam(req));
    const body = z.object({ sessionId: z.string().min(1), code: z.string().regex(/^\d{4,8}$/) }).parse(req.body);
    return buyersSvc.signTerms(p, buyerParam(req), body.sessionId, body.code);
  });

  app.post('/buyer/:counterpartyId/invoices/:invoiceId/answer', async (req) => {
    const p = authorizeBuyer(req, 'buyer.confirm', buyerParam(req));
    const body = z.object({ requestId: z.string(), answer: z.enum(['confirmed', 'disputed']), note: z.string().max(1000).optional() }).parse(req.body);
    return buyersSvc.answer(p, buyerParam(req), body.requestId, (req.params as { invoiceId: string }).invoiceId, body.answer, body.note);
  });

  app.post('/buyer/:counterpartyId/users', async (req, reply) => {
    const p = authorizeBuyer(req, 'buyer.manage_users', buyerParam(req));
    const body = inviteBody.extend({ role: z.enum(['buyer_admin', 'buyer_approver', 'buyer_viewer']) }).parse(req.body);
    return reply.status(201).send(await buyersSvc.addUser(p, buyerParam(req), body));
  });

  app.get('/buyer/:counterpartyId/notices', async (req) => {
    authorizeBuyer(req, 'buyer.read', buyerParam(req));
    return deps.store.notices.byCounterparty(buyerParam(req));
  });

  app.post('/buyer/:counterpartyId/notices/:noticeId/acknowledge', async (req) =>
    buyersSvc.acknowledge(authorizeBuyer(req, 'buyer.read', buyerParam(req)), buyerParam(req), (req.params as { noticeId: string }).noticeId));

  // --- Funding: partner banks, lines, portfolio (step 8) ----------------------------------------------------
  const lineSpec = z.object({
    bankId: z.string(), name: z.string().min(3).max(100), limit: egp, costBps: z.number().int().min(0).max(10_000),
    advanceRateBps: z.number().int().min(1).max(10_000), startsOn: isoDay, maturesOn: isoDay, priority: z.number().int().min(1).max(1000).default(100),
    eligibility: z.object({
      grades: z.array(z.enum(['A', 'B', 'C', 'D'])).min(1), maxTenorDays: z.number().int().min(15).max(365), maxDaysPastDue: z.number().int().min(0).max(180),
      excludedSectors: z.array(z.string()).default([]), routes: z.array(z.enum(['buyer_direct', 'notified', 'undisclosed'])).min(1),
    }),
    covenants: z.object({
      maxPar30Bps: z.number().int().min(0).max(10_000), maxSingleBuyerShareBps: z.number().int().min(0).max(10_000),
      maxLeverage: z.number().min(1).max(20), shareTestsFromPiastres: z.number().int().min(0).default(0),
    }),
    status: z.enum(['active', 'closed']).optional(),
  });

  app.post('/funding/banks', async (req, reply) => {
    const p = authorize(req, 'funding.manage');
    return reply.status(201).send(await funding.createBank(p, z.object({ name: z.string().min(3), code: z.string().min(2).max(10) }).parse(req.body)));
  });

  app.post('/funding/banks/:bankId/users', async (req, reply) => {
    const p = authorize(req, 'funding.manage');
    const body = z.object({ fullName: z.string().min(3).max(120), phone: mobile, email: z.string().email().optional(), role: z.enum(['bank_admin', 'bank_viewer']) }).parse(req.body);
    return reply.status(201).send(await funding.inviteBankUser(p, (req.params as { bankId: string }).bankId, body));
  });

  app.post('/funding/lines', async (req, reply) => {
    const p = authorize(req, 'funding.manage');
    const { limit, ...b } = lineSpec.parse(req.body);
    return reply.status(202).send(await funding.proposeLine(p, { ...b, limitPiastres: Math.round(limit * 100) }));
  });

  app.put('/funding/lines/:lineId', async (req, reply) => {
    const p = authorize(req, 'funding.manage');
    const { limit, ...b } = lineSpec.parse(req.body);
    return reply.status(202).send(await funding.proposeLine(p, { ...b, limitPiastres: Math.round(limit * 100), lineId: (req.params as { lineId: string }).lineId }));
  });

  app.get('/funding/lines', async (req) => {
    authorize(req, 'funding.read');
    const rows = await funding.portfolio();
    return Promise.all((await deps.store.fundingLines.all()).map(async (l) => {
      const m = await funding.lineMetrics(l, rows);
      return { ...l, metrics: m, breaches: funding.breaches(l, m) };
    }));
  });

  app.post('/funding/lines/check', async (req) => { authorize(req, 'funding.manage'); return funding.checkLines(); });

  app.get('/funding/portfolio', async (req) => { authorize(req, 'funding.read'); return funding.portfolioReport(); });

  app.put('/buyers/:counterpartyId/classification', async (req) => {
    const p = authorize(req, 'funding.manage');
    const body = z.object({ sector: z.string().min(2).max(60).optional(), groupName: z.string().min(2).max(120).optional() }).parse(req.body);
    const b = await deps.store.counterparties.get((req.params as { counterpartyId: string }).counterpartyId);
    if (!b) throw notFound('Buyer');
    Object.assign(b, body);
    await deps.store.counterparties.put(b);
    await deps.store.audit.append({ actor: p.subject, action: 'buyer.classified', entity: 'counterparty', entityId: b.id, details: body });
    return b;
  });

  // --- Partner Bank Portal ---------------------------------------------------------------------------------
  const bankParam = (req: FastifyRequest) => (req.params as { bankId: string }).bankId;
  app.get('/bank/:bankId/lines', async (req) => {
    authorizeBank(req, 'bank.read', bankParam(req));
    const rows = await funding.portfolio();
    return Promise.all((await deps.store.fundingLines.byBank(bankParam(req))).map(async (l) => {
      const m = await funding.lineMetrics(l, rows);
      return { id: l.id, name: l.name, status: l.status, holdReason: l.holdReason, startsOn: l.startsOn, maturesOn: l.maturesOn, costBps: l.costBps,
        advanceRateBps: l.advanceRateBps, eligibility: l.eligibility, covenants: l.covenants, metrics: m, breaches: funding.breaches(l, m) };
    }));
  });

  app.get('/bank/:bankId/lines/:lineId/tape.csv', async (req, reply) => {
    authorizeBank(req, 'bank.read', bankParam(req));
    const lineId = (req.params as { lineId: string }).lineId;
    const body = await funding.tapeCsv(bankParam(req), lineId);
    await deps.store.audit.append({ actor: actor(req), action: 'bank.tape_downloaded', entity: 'funding_line', entityId: lineId, details: {} });
    return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="tadfuq-loan-tape-${deps.today()}.csv"`).send(body);
  });

  app.get('/bank/:bankId/lines/:lineId/checks', async (req) => {
    authorizeBank(req, 'bank.read', bankParam(req));
    const line = await deps.store.fundingLines.get((req.params as { lineId: string }).lineId);
    if (!line || line.bankId !== bankParam(req)) throw notFound('Line');
    return deps.store.lineChecks.byLine(line.id);
  });

  app.post('/bank/:bankId/lines/:lineId/hold', async (req) => {
    const p = authorizeBank(req, 'bank.hold', bankParam(req));
    const body = z.object({ hold: z.boolean(), reason: z.string().max(500).optional() }).parse(req.body);
    return funding.setHold(p, bankParam(req), (req.params as { lineId: string }).lineId, body.hold, body.reason);
  });

  // --- Team: the owner invites users and sets their role ------------------------------------------
  app.get('/smes/:smeId/users', async (req) => onboarding.listUsers((await smeFor(req, 'company.read')).id));

  app.post('/smes/:smeId/users', async (req, reply) => {
    const sme = await smeFor(req, 'company.manage_users');
    const body = z.object({ phone: mobile, fullName: z.string().min(3).max(120), email: z.string().email().optional(), role: companyRole }).parse(req.body);
    return reply.status(201).send(await onboarding.invite(sme, principalOf(req), body));
  });

  app.patch('/smes/:smeId/users/:userId', async (req) => {
    const sme = await smeFor(req, 'company.manage_users');
    const { role } = z.object({ role: companyRole }).parse(req.body);
    return onboarding.changeRole(sme, principalOf(req), (req.params as { userId: string }).userId, role);
  });

  app.delete('/smes/:smeId/users/:userId', async (req) => {
    const sme = await smeFor(req, 'company.manage_users');
    return onboarding.removeUser(sme, principalOf(req), (req.params as { userId: string }).userId);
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
    const body = z.object({ iban: z.string(), signedRequestRef: z.string().min(3), bank: z.string().optional(), accountHolder: z.string().optional() }).parse(req.body);
    if (!isValidEgyptianIban(body.iban)) throw unprocessable('Not a valid Egyptian IBAN');
    const pending = (await deps.store.payoutVerifications.bySme(smeParam(req)))[0];
    if (pending?.status === 'pending_send') throw conflict('A test transfer to the current account is waiting to be sent; change the account after it goes out');
    const a = await approvals.propose('payout_account.change', 'sme', smeParam(req),
      { iban: normalizeIban(body.iban), signedRequestRef: body.signedRequestRef, bank: body.bank, accountHolder: body.accountHolder }, p);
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
    // Records that the buyer paid the invoice (for its payment record). Advances are repaid
    // only by money matched on the collection account (/collections).
    return invoices.markPaid((req.params as { invoiceId: string }).invoiceId, paidAt, actor(req));
  });

  // --- Credit & factoring ---------------------------------------------------------------
  const financingOpen = () => {
    if (!deps.config.financingEnabled) {
      throw new AppError(409, 'financing_not_open', 'Invoice financing opens once Tadfuq’s factoring licence is granted. Your limit is ready for that day. / يُتاح تمويل الفواتير بعد حصول تدفق على ترخيص التخصيم، وحدك جاهز لذلك اليوم.');
    }
  };
  app.post('/smes/:smeId/factoring/quote', async (req) => {
    financingOpen();
    const sme = await smeFor(req, 'financing.quote');
    const { invoiceIds, route } = z.object({ invoiceIds: z.array(z.string()).min(1).max(50), route: collectionRoute }).parse(req.body);
    return (await factoring.assess(sme, invoiceIds, deps.today(), actor(req), route)).map(viewAssessment);
  });

  app.post('/smes/:smeId/factoring/offers', async (req, reply) => {
    financingOpen();
    const sme = await smeFor(req, 'financing.quote');
    const { invoiceIds, route } = z.object({ invoiceIds: z.array(z.string()).min(1).max(50), route: collectionRoute }).parse(req.body);
    if (route === 'notified') {
      // A notice must be deliverable: each unregistered buyer needs a phone, email or address on file.
      const missing = new Set<string>();
      for (const id of invoiceIds) {
        const inv = await deps.store.invoices.get(id);
        const b = inv && await deps.store.counterparties.get(inv.counterpartyId);
        if (b && b.buyerPortalStatus !== 'registered' && !b.contact?.phone && !b.contact?.email && !b.contact?.address) missing.add(b.legalName);
      }
      if (missing.size) throw unprocessable(`Add contact details for ${[...missing].join(', ')} so the notice of assignment can reach them`);
    }
    const r = await factoring.createOffer(sme, invoiceIds, deps.today(), actor(req), route);
    return reply.status(r.request ? 201 : 422).send({
      offer: r.request && viewRequest(r.request), declined: r.declined, assessments: r.assessments.map(viewAssessment),
    });
  });

  /** Signing, step 1: the agreement's terms and hash; the e-signature provider texts the signer a code. */
  app.post('/factoring/:requestId/sign/start', async (req) => {
    const id = (req.params as { requestId: string }).requestId;
    const fr = await factoring.get(id);
    const p = authorize(req, 'financing.sign', fr.smeId);
    return factoring.startSigning(id, { subject: p.subject, phone: p.phone, name: p.name });
  });

  /** Signing, step 2: the code signs the agreement; invoices are frozen on the FRA registry; the advance joins the next payout batch. */
  app.post('/factoring/:requestId/accept', { config: { idempotent: true } }, async (req) => {
    const id = (req.params as { requestId: string }).requestId;
    const fr = await factoring.get(id);
    const p = authorize(req, 'financing.sign', fr.smeId);
    const body = z.object({ sessionId: z.string().min(1), code: z.string().regex(/^\d{4,8}$/) }).parse(req.body);
    return viewRequest(await withLock(deps.kv, `factoring:${id}`, 120, () => factoring.accept(id, deps.today(), p, body.sessionId, body.code)));
  });

  app.get('/factoring/:requestId', async (req) => {
    const fr = await factoring.get((req.params as { requestId: string }).requestId);
    authorize(req, 'financing.read', fr.smeId);
    return { ...viewRequest(fr), position: viewPosition(await ops.positionOf(fr)) };
  });

  app.get('/smes/:smeId/advances', async (req) => {
    const sme = await smeFor(req, 'financing.read');
    const list = (await deps.store.factoring.bySme(sme.id)).filter((r) => !['offered', 'expired', 'cancelled', 'declined'].includes(r.status));
    return Promise.all(list.map(async (r) => ({ ...viewRequest(r), position: viewPosition(await ops.positionOf(r), false) })));
  });

  // --- Factoring operations: payouts, collections, write-off (step 6) ---------------------------------------
  app.post('/payout-batches', { config: { idempotent: true } }, async (req, reply) => {
    const p = authorize(req, 'payouts.prepare');
    const { batch, approval, unfunded } = await withLock(deps.kv, 'payout-batch', 120, () => ops.prepareBatch(p));
    return reply.status(201).send({ ...batch, total: toEgp(batch.totalPiastres), approvalId: approval.id, unfunded });
  });

  app.get('/payout-batches', async (req) => {
    authorize(req, 'advances.read');
    return (await deps.store.payoutBatches.all()).map((b) => ({ ...b, total: toEgp(b.totalPiastres) }));
  });

  app.post('/collections/import', async (req) => {
    const p = authorize(req, 'collections.import');
    const body = z.object({
      csvBase64: z.string().max(8_000_000).optional(),
      lines: z.array(z.object({ bankRef: z.string().min(1), valueDate: isoDay, amount: egp, narrative: z.string(), payerName: z.string().optional() })).max(5000).optional(),
    }).parse(req.body);
    const lines = body.csvBase64 ? OperationsService.parseCollectionCsv(Buffer.from(body.csvBase64, 'base64').toString('utf8'))
      : (body.lines ?? []).map((l) => ({ ...l, amountPiastres: Math.round(l.amount * 100) }));
    return withLock(deps.kv, 'collections-import', 300, () => ops.importLines(lines, p));
  });

  app.get('/collections/unmatched', async (req) => {
    authorize(req, 'advances.read');
    return (await deps.store.bankTransactions.byStatus('unmatched')).map((t) => ({ ...t, amount: toEgp(t.amountPiastres) }));
  });

  app.post('/collections/:transactionId/match', async (req, reply) => {
    const p = authorize(req, 'collections.match');
    const body = z.object({ requestId: z.string(), note: z.string().min(5).max(500) }).parse(req.body);
    return reply.status(202).send(await ops.proposeMatch((req.params as { transactionId: string }).transactionId, body.requestId, body.note, p));
  });

  app.post('/factoring/:requestId/write-off', async (req, reply) => {
    const p = authorize(req, 'writeoff.propose');
    const { reason } = z.object({ reason: z.string().min(10).max(2000) }).parse(req.body);
    return reply.status(202).send(await ops.proposeWriteOff((req.params as { requestId: string }).requestId, reason, p));
  });

  // --- Supplier payments (step 9) ----------------------------------------------------------
  const supplierParam = (req: FastifyRequest) => (req.params as { supplierId: string }).supplierId;

  app.get('/smes/:smeId/payment-mandate', async (req) => {
    const sme = await smeFor(req, 'supplier_payments.read');
    const m = await supplierPayments.mandate(sme.id);
    return { mandate: m ? supplierPayments.viewMandate(m) : null };
  });

  app.post('/smes/:smeId/payment-mandate/start', async (req) => {
    const sme = await smeFor(req, 'payments.mandate');
    const { dailyLimit } = z.object({ dailyLimit: egp.refine((v) => v > 0) }).parse(req.body);
    return supplierPayments.startMandate(sme, principalOf(req), Math.round(dailyLimit * 100));
  });

  app.post('/smes/:smeId/payment-mandate/sign', async (req) => {
    const sme = await smeFor(req, 'payments.mandate');
    const body = z.object({ mandateId: z.string(), code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    return supplierPayments.signMandate(sme, principalOf(req), body.mandateId, body.code);
  });

  app.post('/smes/:smeId/payment-mandate/revoke', async (req) => {
    const sme = await smeFor(req, 'payments.mandate');
    return supplierPayments.revokeMandate(sme, actor(req));
  });

  app.get('/smes/:smeId/suppliers', async (req) => {
    const sme = await smeFor(req, 'supplier_payments.read');
    return supplierPayments.suppliers(sme.id);
  });

  app.post('/smes/:smeId/suppliers', async (req, reply) => {
    const sme = await smeFor(req, 'suppliers.manage');
    const body = z.object({
      taxRegistrationNo: z.string().regex(/^\d{9}$/), legalName: z.string().min(2), iban: z.string(), accountName: z.string().min(2),
    }).parse(req.body);
    const s = await supplierPayments.addSupplier(sme, body, actor(req));
    return reply.status(201).send(supplierPayments.viewSupplier(s, await deps.store.counterparties.get(s.counterpartyId)));
  });

  app.put('/smes/:smeId/suppliers/:supplierId/account', async (req) => {
    const sme = await smeFor(req, 'suppliers.manage');
    const body = z.object({ iban: z.string(), accountName: z.string().min(2) }).parse(req.body);
    return supplierPayments.requestAccountChange(sme, supplierParam(req), body, actor(req));
  });

  app.post('/smes/:smeId/suppliers/:supplierId/account/decide', async (req) => {
    const sme = await smeFor(req, 'suppliers.manage');
    const { approve } = z.object({ approve: z.boolean() }).parse(req.body);
    return supplierPayments.decideAccountChange(sme, supplierParam(req), approve, actor(req));
  });

  app.delete('/smes/:smeId/suppliers/:supplierId', async (req) => {
    const sme = await smeFor(req, 'suppliers.manage');
    return supplierPayments.removeSupplier(sme, supplierParam(req), actor(req));
  });

  app.get('/smes/:smeId/payables', async (req) => {
    const sme = await smeFor(req, 'supplier_payments.read');
    return supplierPayments.payables(sme.id);
  });

  app.get('/smes/:smeId/supplier-payments', async (req) => {
    const sme = await smeFor(req, 'supplier_payments.read');
    const { status } = z.object({ status: z.enum(['pending_approval', 'approved', 'submitted', 'paid', 'failed', 'cancelled']).optional() }).parse(req.query);
    return supplierPayments.list(sme.id, status);
  });

  app.post('/smes/:smeId/supplier-payments', { config: { idempotent: true } }, async (req, reply) => {
    const sme = await smeFor(req, 'supplier_payments.create');
    const body = z.object({
      supplierId: z.string(), amount: egp, scheduledFor: isoDay, etaInvoiceUuid: z.string().optional(),
      mode: z.enum(['own_funds', 'supplier_finance']), repaymentDate: isoDay.optional(),
    }).parse(req.body);
    const r = await supplierPayments.createPayment(sme, { ...body, amountPiastres: Math.round(body.amount * 100) }, deps.today(), actor(req));
    return reply.status(201).send({ payment: supplierPayments.view(r.payment), financing: r.financing && viewRequest(r.financing) });
  });

  app.post('/supplier-payments/:paymentId/approve', { config: { idempotent: true } }, async (req) => {
    const id = (req.params as { paymentId: string }).paymentId;
    const payment = await deps.store.supplierPayments.get(id);
    if (!payment) throw notFound('Supplier payment');
    authorize(req, 'supplier_payments.approve', payment.smeId);
    return supplierPayments.view(await withLock(deps.kv, `supplier-payment:${id}`, 120, () => supplierPayments.approve(id, actor(req), actor(req))));
  });

  app.post('/smes/:smeId/supplier-payments/:paymentId/cancel', async (req) => {
    const sme = await smeFor(req, 'supplier_payments.create');
    const id = (req.params as { paymentId: string }).paymentId;
    const { reason } = z.object({ reason: z.string().min(3).max(500) }).parse(req.body);
    return withLock(deps.kv, `supplier-payment:${id}`, 120, () => supplierPayments.cancel(sme, id, actor(req), reason));
  });

  // Compliance: suppliers caught by sanctions/AML screening (two-person decision).
  app.get('/compliance/screening', async (req) => { authorize(req, 'aml.review'); return supplierPayments.screeningQueue(); });
  app.post('/compliance/suppliers/:supplierId/screening', async (req, reply) => {
    const p = authorize(req, 'aml.review');
    const body = z.object({ decision: z.enum(['clear', 'block']), note: z.string().min(10).max(2000) }).parse(req.body);
    return reply.status(202).send(await supplierPayments.proposeScreeningDecision(p, supplierParam(req), body.decision, body.note));
  });

  // --- Cash-flow manager ---------------------------------------------------------------------
  const recurringIn = z.array(z.object({ name: z.string().min(1).max(60), amount: egp, day_of_month: z.number().int().min(1).max(28) })).max(30);

  app.get('/smes/:smeId/cashflow', async (req) => {
    const sme = await smeFor(req, 'cashflow.read');
    return cashflow.overview(sme);
  });

  app.put('/smes/:smeId/cashflow/settings', async (req) => {
    const sme = await smeFor(req, 'cashflow.manage');
    const b = z.object({
      openingBalance: z.number().finite(), balanceAsOf: isoDay, minBuffer: z.number().min(0), horizonDays: z.number().int().min(7).max(180).default(90),
      recurringOutflows: recurringIn.default([]), alerts: z.boolean().default(true),
    }).parse(req.body);
    return cashflow.saveSettings(sme, {
      openingBalancePiastres: Math.round(b.openingBalance * 100), balanceAsOf: b.balanceAsOf, minBufferPiastres: Math.round(b.minBuffer * 100), horizonDays: b.horizonDays,
      recurring: b.recurringOutflows.map((r) => ({ name: r.name, amountPiastres: Math.round(r.amount * 100), dayOfMonth: r.day_of_month })), alerts: b.alerts,
    }, actor(req));
  });

  /** Runs the forecast: with the inputs sent (a what-if), or with the saved ones when the body is empty. */
  app.post('/smes/:smeId/cashflow/forecast', async (req) => {
    const sme = await smeFor(req, 'cashflow.read');
    const body = z.object({
      openingBalance: z.number(), minBuffer: z.number().min(0), horizonDays: z.number().int().min(7).max(180).optional(),
      recurringOutflows: recurringIn.optional(),
    }).optional().parse(req.body);
    const input = body && { openingBalanceEgp: body.openingBalance, minBufferEgp: body.minBuffer, horizonDays: body.horizonDays, recurringOutflows: body.recurringOutflows };
    return cashflow.run(sme, actor(req), input);
  });

  // --- Accounting: Odoo general ledger (step 10) ----------------------------------------------------------
  app.get('/accounting/trial-balance', async (req) => {
    authorize(req, 'accounting.read');
    const { asOf } = z.object({ asOf: isoDay.optional() }).parse(req.query);
    return accounting.trialBalance(asOf ?? deps.today());
  });

  app.get('/accounting/journals', async (req) => {
    authorize(req, 'accounting.read');
    const q = z.object({ from: isoDay.optional(), to: isoDay.optional() }).parse(req.query);
    return accounting.journals(q.from, q.to);
  });

  app.post('/accounting/journals', async (req, reply) => {
    authorize(req, 'accounting.manage');
    const { date } = z.object({ date: isoDay }).parse(req.body);
    const r = await withLock(deps.kv, 'gl-post', 300, () => accounting.postDay(date, actor(req)));
    return reply.status(r.journal ? 201 : 200).send({ journal: r.journal ?? null, retried: r.retried });
  });

  app.post('/accounting/reconcile', async (req) => {
    authorize(req, 'accounting.manage');
    const { asOf } = z.object({ asOf: isoDay }).parse(req.body);
    return accounting.reconcile(asOf, actor(req));
  });

  app.get('/accounting/reconciliations', async (req) => { authorize(req, 'accounting.read'); return deps.store.glReconciliations.recent(); });

  app.post('/accounting/fee-invoices/run', async (req) => {
    authorize(req, 'accounting.manage');
    const issued = await withLock(deps.kv, 'fee-invoices', 300, () => accounting.issueFeeInvoices());
    return { ...issued, eta: await accounting.refreshEtaStatus() };
  });

  // Customers: Tadfuq's tax invoices for its fees (EN/AR, from Odoo; ETA-validated).
  app.get('/smes/:smeId/fee-invoices', async (req) => {
    const sme = await smeFor(req, 'invoices.read');
    return accounting.feeInvoicesFor(sme.id);
  });

  app.get('/smes/:smeId/fee-invoices/:invoiceId/pdf', async (req, reply) => {
    const sme = await smeFor(req, 'invoices.read');
    const { pdf, number } = await accounting.feeInvoicePdf(sme.id, (req.params as { invoiceId: string }).invoiceId);
    return reply.header('content-type', 'application/pdf').header('content-disposition', `attachment; filename="${number.replace(/[^A-Za-z0-9_-]/g, '-')}.pdf"`).send(pdf);
  });

  // --- Compliance: AML/CFT (step 11). Staff only: nothing here is ever shown to customers. --------------------
  const smeIdParam = (req: FastifyRequest) => (req.params as { smeId: string }).smeId;
  const idParam = (req: FastifyRequest) => (req.params as { id: string }).id;

  app.get('/compliance/aml/profiles/:smeId', async (req) => {
    authorize(req, 'aml.review');
    return (await aml.profile(smeIdParam(req))) ?? aml.rate(smeIdParam(req), actor(req));
  });
  app.post('/compliance/aml/profiles/:smeId/rate', async (req) => { authorize(req, 'aml.review'); return aml.rate(smeIdParam(req), actor(req)); });
  app.post('/compliance/aml/profiles/:smeId/edd', async (req, reply) => {
    const p = authorize(req, 'aml.review');
    const b = z.object({ sourceOfFunds: z.string().min(10).max(2000), beneficialOwnersVerified: z.boolean(), siteVisit: z.string().max(2000).optional(), notes: z.string().max(4000).optional() }).parse(req.body);
    return reply.status(202).send(await aml.proposeEdd(p, smeIdParam(req), b));
  });
  app.post('/compliance/aml/profiles/:smeId/freeze', async (req, reply) => {
    const p = authorize(req, 'aml.review');
    const b = z.object({ freeze: z.boolean(), reason: z.string().min(10).max(2000) }).parse(req.body);
    return reply.status(202).send(await aml.proposeFreeze(p, smeIdParam(req), b.freeze, b.reason));
  });
  app.get('/compliance/aml/alerts', async (req) => {
    authorize(req, 'aml.alerts');
    const { status } = z.object({ status: z.enum(['open', 'closed', 'in_case']).optional() }).parse(req.query);
    return aml.alerts(status);
  });
  app.post('/compliance/aml/alerts/:id/close', async (req) => {
    const p = authorize(req, 'aml.alerts');
    return aml.closeAlert(p, idParam(req), z.object({ reason: z.string().min(10).max(2000) }).parse(req.body).reason);
  });
  app.post('/compliance/aml/run', async (req) => {
    authorize(req, 'aml.review');
    return { screening: await aml.screenAll(), monitoring: await aml.monitor() };
  });
  app.get('/compliance/aml/cases', async (req) => { authorize(req, 'aml.review'); return (await deps.store.amlCases.all()).reverse(); });
  app.post('/compliance/aml/cases', async (req, reply) => {
    const p = authorize(req, 'aml.review');
    const b = z.object({ alertIds: z.array(z.string()).min(1), note: z.string().min(5).max(4000) }).parse(req.body);
    return reply.status(201).send(await aml.openCase(p, b.alertIds, b.note));
  });
  app.get('/compliance/aml/cases/:id', async (req) => { authorize(req, 'aml.review'); return aml.caseOf(idParam(req)); });
  app.post('/compliance/aml/cases/:id/notes', async (req) => {
    const p = authorize(req, 'aml.review');
    return aml.addNote(p, idParam(req), z.object({ text: z.string().min(2).max(4000) }).parse(req.body).text);
  });
  app.post('/compliance/aml/cases/:id/close', async (req) => {
    const p = authorize(req, 'aml.review');
    return aml.closeCase(p, idParam(req), z.object({ reason: z.string().min(10).max(2000) }).parse(req.body).reason);
  });
  app.post('/compliance/aml/cases/:id/str', async (req, reply) => {
    const p = authorize(req, 'aml.review');
    const b = z.object({ grounds: z.string().min(20).max(8000), freeze: z.boolean().default(false) }).parse(req.body);
    return reply.status(202).send(await aml.proposeStr(p, idParam(req), b.grounds, b.freeze));
  });
  app.post('/compliance/aml/cases/:id/str-reference', async (req) => {
    const p = authorize(req, 'aml.review');
    return aml.recordEmlcuRef(p, idParam(req), z.object({ emlcuRef: z.string().min(3).max(100) }).parse(req.body).emlcuRef);
  });

  // --- Complaints ---------------------------------------------------------------------------------------------
  app.post('/smes/:smeId/complaints', async (req, reply) => {
    const sme = await smeFor(req, 'complaints.create');
    const b = z.object({ category: z.enum(COMPLAINT_CATEGORIES), title: z.string().min(3).max(200), description: z.string().min(10).max(5000),
      lang, relatedReference: z.string().max(40).optional() }).parse(req.body);
    assertCategory(b.category);
    return reply.status(201).send(await complaints.create(sme.id, principalOf(req), b));
  });
  app.get('/smes/:smeId/complaints', async (req) => { const sme = await smeFor(req, 'complaints.read'); return complaints.forSme(sme.id); });
  app.post('/smes/:smeId/complaints/:id/reopen', async (req) => {
    const sme = await smeFor(req, 'complaints.create');
    return complaints.reopen(sme.id, principalOf(req), idParam(req), z.object({ reason: z.string().min(5).max(2000) }).parse(req.body).reason);
  });
  app.post('/smes/:smeId/complaints/:id/close', async (req) => {
    const sme = await smeFor(req, 'complaints.create');
    return complaints.closeByCustomer(sme.id, principalOf(req), idParam(req));
  });
  app.get('/complaints', async (req) => {
    const p = authorize(req, 'complaints.read');
    if (p.realm !== 'staff') throw notFound('Route');
    const { status } = z.object({ status: z.string().optional() }).parse(req.query);
    return complaints.register(status);
  });
  app.get('/complaints/:id', async (req) => {
    const p = authorize(req, 'complaints.read');
    if (p.realm !== 'staff') throw notFound('Route');
    return complaints.get(idParam(req));
  });
  app.post('/complaints/:id/assign', async (req) => {
    const p = authorize(req, 'complaints.handle');
    return complaints.assign(p, idParam(req), z.object({ assignee: z.string().min(2).max(120) }).parse(req.body).assignee);
  });
  app.post('/complaints/:id/notes', async (req) => {
    const p = authorize(req, 'complaints.handle');
    const b = z.object({ text: z.string().min(2).max(5000), toCustomer: z.boolean().default(false) }).parse(req.body);
    return complaints.note(p, idParam(req), b.text, b.toCustomer);
  });
  app.post('/complaints/:id/resolve', async (req) => {
    const p = authorize(req, 'complaints.handle');
    const b = z.object({ outcome: z.enum(['upheld', 'partially_upheld', 'not_upheld']), response: z.string().min(10).max(5000), remedy: z.string().max(2000).optional() }).parse(req.body);
    return complaints.resolve(p, idParam(req), b.outcome, b.response, b.remedy);
  });

  // --- Regulatory reports (maker-checker, frozen once approved) ---------------------------------------------
  const reportTypes = z.enum(['fra_portfolio', 'fra_complaints', 'aml_summary', 'outsourcing_register']);
  app.post('/compliance/reports', async (req, reply) => {
    authorize(req, 'reports.manage');
    const b = z.object({ type: reportTypes, period: z.string().min(7).max(10) }).parse(req.body);
    return reply.status(201).send(await reports.generate(actor(req), b.type, b.period));
  });
  app.get('/compliance/reports', async (req) => { authorize(req, 'reports.manage'); return reports.list(); });
  app.get('/compliance/reports/:id', async (req) => { authorize(req, 'reports.manage'); return reports.get(idParam(req)); });
  app.get('/compliance/reports/:id/csv', async (req, reply) => {
    authorize(req, 'reports.manage');
    const r = await reports.get(idParam(req));
    return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${r.ref}.csv"`).send(reports.csv(r));
  });
  app.post('/compliance/reports/:id/submit-for-approval', async (req, reply) => {
    const p = authorize(req, 'reports.manage');
    return reply.status(202).send(await reports.submitForApproval(p, idParam(req)));
  });
  app.post('/compliance/reports/:id/submitted', async (req) => {
    const p = authorize(req, 'reports.manage');
    return reports.markSubmitted(p, idParam(req), z.object({ submissionRef: z.string().min(2).max(100) }).parse(req.body).submissionRef);
  });

  // --- Data protection (Law 151/2020) -------------------------------------------------------------------------
  app.get('/me/consents', async (req) => { const p = principalOf(req); assertCustomer(p); return privacy.consents(p.subject); });
  app.post('/me/consents', async (req, reply) => {
    const p = principalOf(req); assertCustomer(p);
    const b = z.object({ purpose: z.enum(['privacy_notice', 'credit_bureau', 'marketing', 'data_sharing_banks']), granted: z.boolean(), version: z.string().min(1).max(40),
      channel: z.enum(['web', 'mobile', 'api']).default('web') }).parse(req.body);
    return reply.status(201).send(await privacy.recordConsent(p, b.purpose, b.granted, b.version, b.channel));
  });
  app.post('/me/data-requests', async (req, reply) => {
    const p = principalOf(req); assertCustomer(p);
    const b = z.object({ type: z.enum(['access', 'correction', 'erasure', 'objection']), details: z.string().min(3).max(4000) }).parse(req.body);
    return reply.status(201).send(await privacy.request(p, b.type, b.details));
  });
  app.get('/me/data-requests', async (req) => { const p = principalOf(req); assertCustomer(p); return privacy.mine(p.subject); });
  app.get('/me/data-requests/:id/export', async (req, reply) => {
    const p = principalOf(req); assertCustomer(p);
    const data = await privacy.exportOf(p.subject, idParam(req));
    await deps.store.audit.append({ actor: p.subject, action: 'privacy.export_downloaded', entity: 'data_request', entityId: idParam(req), details: {} });
    return reply.header('content-disposition', 'attachment; filename="tadfuq-my-data.json"').send(data);
  });
  app.get('/compliance/data-requests', async (req) => { authorize(req, 'privacy.manage'); return privacy.queue(); });
  app.post('/compliance/data-requests/:id/complete', async (req) => {
    const p = authorize(req, 'privacy.manage');
    return privacy.complete(p, idParam(req), z.object({ response: z.string().min(5).max(4000) }).parse(req.body).response);
  });
  app.post('/compliance/data-requests/:id/refuse', async (req) => {
    const p = authorize(req, 'privacy.manage');
    return privacy.refuse(p, idParam(req), z.object({ response: z.string().min(10).max(4000) }).parse(req.body).response);
  });
  app.post('/compliance/data-requests/:id/erasure', async (req) => { const p = authorize(req, 'privacy.manage'); return privacy.decideErasure(p, idParam(req)); });
  app.get('/compliance/breaches', async (req) => { authorize(req, 'privacy.manage'); return privacy.breaches(); });
  app.post('/compliance/breaches', async (req, reply) => {
    const p = authorize(req, 'privacy.manage');
    const b = z.object({ discoveredAt: z.string().datetime(), description: z.string().min(10).max(8000), dataCategories: z.array(z.string()).min(1),
      recordsAffected: z.number().int().min(0), containment: z.string().min(5).max(4000) }).parse(req.body);
    return reply.status(201).send(await privacy.recordBreach(p, b));
  });
  app.post('/compliance/breaches/:id', async (req) => {
    const p = authorize(req, 'privacy.manage');
    const b = z.object({ pdpcRef: z.string().max(100).optional(), customersNotified: z.boolean().optional(), close: z.boolean().optional(), lessons: z.string().max(4000).optional() }).parse(req.body);
    return privacy.updateBreach(p, idParam(req), b);
  });
  app.get('/compliance/vendors', async (req) => { authorize(req, 'outsourcing.read'); return privacy.vendors(); });
  app.post('/compliance/vendors', async (req, reply) => {
    const p = authorize(req, 'outsourcing.manage');
    const b = z.object({
      id: z.string().optional(), name: z.string().min(2).max(120), service: z.string().min(2).max(200), dataCategories: z.array(z.string()).default([]),
      storesCustomerData: z.boolean(), location: z.object({ country: z.string().length(2), city: z.string().max(60).optional() }), critical: z.boolean(),
      contractStart: isoDay.optional(), contractEnd: isoDay.optional(), fraNotifiedOn: isoDay.optional(), exitPlan: z.string().max(4000).optional(),
      status: z.enum(['active', 'retired']).optional(),
    }).parse(req.body);
    return reply.status(202).send(await privacy.proposeVendor(p, b));
  });
  app.get('/compliance/data-residency', async (req) => { authorize(req, 'outsourcing.read'); return privacy.residency(); });

  // --- Development only: personas and the mock inbox, so the web apps can be tried without Keycloak or a phone ---
  if (deps.config.auth.mode === 'dev' && deps.config.env !== 'production') {
    app.get('/dev/personas', { config: { public: true } }, async () => {
      const [sme] = await deps.store.smes.byStatus('active');
      const buyers = (await deps.store.counterparties.all()).filter((c) => c.buyerPortalStatus && c.buyerPortalStatus !== 'not_registered');
      const [bank] = await deps.store.banks.all();
      return { smeId: sme?.id, smeName: sme?.legalName, buyerId: buyers[0]?.id, bankId: bank?.id, customers: PERSONAS, staff: STAFF_PERSONAS };
    });
    /** What the mock SMS and e-signature providers would have sent to this phone. */
    app.get('/dev/inbox', { config: { public: true } }, async (req) => {
      const { phone } = z.object({ phone: z.string() }).parse(req.query);
      const sms = (deps.sms as { sent?: { to: string; text: string }[] }).sent ?? [];
      return { messages: sms.filter((m) => m.to === phone).slice(-10).reverse(), signingCode: (deps.esign as { lastCode?: string }).lastCode };
    });
  }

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

const viewPosition = (p: AdvancePosition & { ledger: unknown[] }, withLedger = true) => ({
  advance: toEgp(p.advancePiastres), principalOutstanding: toEgp(p.principalOutstandingPiastres),
  lateInterestOutstanding: toEgp(p.interestOutstandingPiastres), totalDue: toEgp(p.totalDuePiastres),
  repaid: toEgp(p.principalRepaidPiastres), writtenOff: toEgp(p.writtenOffPiastres), recovered: toEgp(p.recoveredPiastres),
  rebateDue: toEgp(p.rebateDuePiastres), rebatesPaid: toEgp(p.rebatesPaidPiastres), dilution: toEgp(p.dilutionPiastres),
  ...(withLedger ? { ledger: p.ledger } : {}),
});
