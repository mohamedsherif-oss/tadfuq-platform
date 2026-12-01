// Customer portal API: everything is scoped to the signed-in user and their company.

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ADVISORY_SERVICES, COMPLAINT_CATEGORIES } from '../domain/platform.js';
import { addDays } from '../lib/dates.js';
import { AppError, notFound } from '../lib/errors.js';
import { toEgp } from '../lib/money.js';
import { AccessService } from '../modules/access/access-service.js';
import { ADVISORY_CATALOGUE, ADVISORY_RETAINER_EGP } from '../modules/advisory/advisory-service.js';
import { ApplicationService } from '../modules/applications/application-service.js';
import { ComplaintService } from '../modules/complaints/complaint-service.js';
import { netAmount } from '../modules/credit/scoring.js';
import { EkycService } from '../modules/kyc/ekyc-service.js';
import { SmeService } from '../modules/smes/sme-service.js';
import { egp, IMAGE_BODY, isoDay, type Ctx } from './context.js';

const step = z.enum(['sms_location', 'sms_selfie', 'email_location', 'passkey']);
const location = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });

export function registerPortalRoutes(app: FastifyInstance, c: Ctx) {
  const { deps } = c;
  const { access, applications, advances, ekyc, invoices, cashflow, supplierPayments, advisory, complaints, bank } = c.services;
  const P = '/portal';

  const meView = (userId: string, scope: 'setup' | 'full') => {
    const user = access.get(userId);
    const sme = user.smeId ? deps.store.smes.get(user.smeId) : undefined;
    return { user: AccessService.view(user), scope, needs: access.setupNeeds(user), sme: sme && SmeService.view(sme), methods: access.methodsFor(user) };
  };

  // --- First sign-in and set-up ---------------------------------------------------------------
  app.post(`${P}/auth/first`, async (req) => {
    const b = z.object({ mobile: z.string().min(8).max(20), lang: z.enum(['en', 'ar']).default('en') }).parse(req.body);
    return access.startFirstSignIn(b.mobile, b.lang, c.actorOf(req));
  });
  app.post(`${P}/auth/first/verify`, async (req) => {
    const b = z.object({ mobile: z.string(), code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const r = access.verifyFirstSignIn(b.mobile, b.code, c.client(req));
    return { token: r.token, ...meView(r.user.id, 'setup') };
  });
  app.post(`${P}/auth/setup/password`, async (req) => {
    const s = c.setupUser(req);
    const { password } = z.object({ password: z.string().max(200) }).parse(req.body);
    access.setPassword(s.user, password, c.actorOf(req));
    return meView(s.user.id, s.scope);
  });
  app.post(`${P}/auth/password/check`, async (req) => {
    const s = c.setupUser(req);
    const { password } = z.object({ password: z.string().max(200) }).parse(req.body);
    try { access.checkPasswordRules(s.user, password); return { ok: true }; } catch (e) { return { ok: false, code: (e as AppError).code, message: (e as Error).message }; }
  });
  app.post(`${P}/auth/setup/second-steps`, async (req) => {
    const s = c.setupUser(req);
    const { steps } = z.object({ steps: z.array(step).min(1) }).parse(req.body);
    access.setSecondSteps(s.user, steps, c.actorOf(req));
    return meView(s.user.id, s.scope);
  });
  app.post(`${P}/auth/email`, async (req) => {
    const s = c.setupUser(req);
    const { email } = z.object({ email: z.string().max(200) }).parse(req.body);
    return access.setEmail(s.user, email, c.actorOf(req));
  });
  app.post(`${P}/auth/email/confirm`, async (req) => {
    const s = c.setupUser(req);
    const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    access.confirmEmail(s.user, code, c.actorOf(req));
    return meView(s.user.id, s.scope);
  });
  app.post(`${P}/auth/setup/finish`, async (req) => {
    const s = c.setupUser(req);
    const token = access.finishSetup(s.token, s.user);
    return { token, ...meView(s.user.id, 'full') };
  });

  // --- Password + second step -----------------------------------------------------------------
  app.post(`${P}/auth/login`, async (req) => {
    const b = z.object({ identifier: z.string().min(3), password: z.string().min(1) }).parse(req.body);
    return access.login(b.identifier, b.password, c.client(req));
  });
  app.post(`${P}/auth/login/start`, async (req) => {
    const b = z.object({ challengeId: z.string(), method: step }).parse(req.body);
    return access.startSecondStep(b.challengeId, b.method);
  });
  app.post(`${P}/auth/login/verify`, IMAGE_BODY, async (req) => {
    const b = z.object({ challengeId: z.string(), code: z.string().regex(/^\d{6}$/), location: location.optional(), selfie: z.string().max(8_000_000).optional() }).parse(req.body);
    const r = await access.verifySecondStep(b.challengeId, b, c.client(req));
    return { token: r.token, ...meView(r.user.id, 'full') };
  });
  app.post(`${P}/auth/forgot`, async (req) => {
    const { mobile } = z.object({ mobile: z.string() }).parse(req.body);
    return access.forgotPassword(mobile);
  });
  app.post(`${P}/auth/reset`, async (req) => {
    const b = z.object({ mobile: z.string(), code: z.string().regex(/^\d{6}$/), nidLast4: z.string().regex(/^\d{4}$/), dateOfBirth: isoDay, password: z.string().max(200) }).parse(req.body);
    await access.resetPassword(b, (u) => ekyc.identityOf(u.smeId), c.client(req));
    return { ok: true };
  });
  app.post(`${P}/auth/logout`, async (req) => {
    const s = c.session(req);
    if (s) access.logout(s.token);
    return { ok: true };
  });
  app.get(`${P}/me`, async (req) => {
    const s = c.setupUser(req);
    return meView(s.user.id, s.scope);
  });
  app.put(`${P}/me/lang`, async (req) => {
    const s = c.setupUser(req);
    access.setLang(s.user, z.object({ lang: z.enum(['en', 'ar']) }).parse(req.body).lang);
    return { ok: true };
  });

  // --- Sign-in and security page ---------------------------------------------------------------
  app.get(`${P}/security`, async (req) => {
    const { user } = c.user(req);
    return { steps: user.secondSteps, methods: access.methodsFor(user), smsLocationEnabled: user.smsLocationEnabled, email: user.email, emailConfirmed: user.emailConfirmed,
      identityPhoto: Boolean(user.identityPhotoSha256), signIns: access.signIns(user.id) };
  });
  app.post(`${P}/security/password`, async (req) => {
    const s = c.user(req);
    const b = z.object({ current: z.string(), next: z.string().max(200) }).parse(req.body);
    await access.changePassword(s.token, s.user, b.current, b.next, c.actorOf(req));
    return { ok: true };
  });
  app.put(`${P}/security/methods`, async (req) => {
    const s = c.user(req);
    const b = z.object({ smsLocationEnabled: z.boolean().optional(), steps: z.array(step).optional(), password: z.string().optional() }).parse(req.body);
    await access.updateMethods(s.token, s.user, b, c.actorOf(req));
    return { ok: true };
  });

  // --- Application ------------------------------------------------------------------------------
  const applicationView = (smeId: string, userId: string) => {
    const sme = applications.get(smeId);
    const user = access.get(userId);
    const kyc = ekyc.latest(sme.id);
    return {
      sme: SmeService.view(sme), checklist: applications.checklist(sme, user),
      documents: applications.documents(sme.id).map(({ id, kind, fileName, bytes, mime, uploadedAt }) => ({ id, kind, fileName, bytes, mime, uploadedAt })),
      owners: (sme.owners ?? []).map(ApplicationService.ownerView),
      payoutAccount: ApplicationService.payoutView(sme.payoutAccount), testDaysLeft: applications.daysToDeadline(sme.payoutAccount),
      kyc: kyc && EkycService.view(kyc), kycAttemptsLeft: 3 - (sme.kycAttempts ?? []).filter((t) => Date.now() - Date.parse(t) < 86_400_000).length,
      user: { fullName: user.fullName, email: user.email, emailConfirmed: user.emailConfirmed },
    };
  };
  app.post(`${P}/application/link`, async (req) => {
    const { user } = c.user(req);
    const b = z.object({ taxRegistrationNo: z.string(), legalName: z.string().min(2).max(160), sector: z.string().max(60).optional() }).parse(req.body);
    const sme = await applications.linkEta(user, b, c.actorOf(req));
    return applicationView(sme.id, user.id);
  });
  app.get(`${P}/application`, async (req) => {
    const { user, sme } = c.company(req);
    return applicationView(sme.id, user.id);
  });
  app.put(`${P}/application/payout-account`, async (req) => {
    const { user, sme } = c.company(req);
    const b = z.object({ bank: z.string().min(2).max(80), holder: z.string().min(2).max(160), iban: z.string().max(40) }).parse(req.body);
    const updated = await applications.setPayoutAccount(sme, b, c.actorOf(req));
    deps.demo?.attachBank(updated);
    // Incoming payments on the account mark the buyers' past invoices paid (daily job in production).
    await bank.reconcile(updated, { from: addDays(deps.today(), -400), to: deps.today() }, 'system:bank-feed').catch(() => undefined);
    return applicationView(sme.id, user.id);
  });
  app.post(`${P}/payout-account/confirm`, async (req) => {
    const { user, sme } = c.company(req);
    const { amount } = z.object({ amount: z.string().max(10) }).parse(req.body);
    applications.confirmTestAmount(sme, amount, c.actorOf(req));
    return applicationView(sme.id, user.id);
  });
  app.post(`${P}/application/documents`, { bodyLimit: 8_000_000 }, async (req) => {
    const { user, sme } = c.company(req);
    const b = z.object({ kind: z.enum(['commercial_register', 'tax_card', 'signatory_id', 'bank_letter', 'other']), fileName: z.string().min(1).max(200), data: z.string().max(7_500_000) }).parse(req.body);
    applications.uploadDocument(sme, b, c.actorOf(req));
    return applicationView(sme.id, user.id);
  });
  app.delete(`${P}/application/documents/:id`, async (req) => {
    const { user, sme } = c.company(req);
    applications.removeDocument(sme, (req.params as { id: string }).id, c.actorOf(req));
    return applicationView(sme.id, user.id);
  });
  app.post(`${P}/application/owners`, async (req) => {
    const { user, sme } = c.company(req);
    const b = z.object({
      id: z.string().optional(), fullName: z.string().min(3).max(160), roles: z.array(z.enum(['owner', 'director', 'signatory'])).min(1),
      nationality: z.string().min(2).max(60), idNumber: z.string().min(6).max(30), dateOfBirth: isoDay, sharePct: z.number().min(0).max(100), pep: z.boolean(),
    }).parse(req.body);
    applications.saveOwner(sme, b, c.actorOf(req));
    return applicationView(sme.id, user.id);
  });
  app.delete(`${P}/application/owners/:id`, async (req) => {
    const { user, sme } = c.company(req);
    applications.removeOwner(sme, (req.params as { id: string }).id, c.actorOf(req));
    return applicationView(sme.id, user.id);
  });
  app.post(`${P}/application/kyc`, async (req) => {
    const { user, sme } = c.company(req);
    const b = z.object({ fullName: z.string().min(3).max(160), nationalIdNo: z.string() }).parse(req.body);
    return EkycService.view(await ekyc.start(sme, { ...b, userId: user.id }, c.actorOf(req)));
  });
  const ownSession = (smeId: string, sessionId: string) => {
    const s = ekyc.get(sessionId);
    if (s.smeId !== smeId) throw notFound('KYC session');
    return s;
  };
  app.post(`${P}/application/kyc/:sessionId/images`, IMAGE_BODY, async (req) => {
    const { sme } = c.company(req);
    const id = (req.params as { sessionId: string }).sessionId;
    ownSession(sme.id, id);
    const b = z.object({ side: z.enum(['front', 'back', 'selfie']), image: z.string().max(8_000_000) }).parse(req.body);
    return EkycService.view(await ekyc.submitImage(id, b.side, b.image, c.actorOf(req)));
  });
  app.post(`${P}/application/kyc/:sessionId/complete`, async (req) => {
    const { sme } = c.company(req);
    const id = (req.params as { sessionId: string }).sessionId;
    ownSession(sme.id, id);
    return EkycService.view(await ekyc.complete(id, c.actorOf(req)));
  });
  app.post(`${P}/application/submit`, async (req) => {
    const { user, sme } = c.company(req);
    await applications.submit(sme, user, c.actorOf(req));
    return applicationView(sme.id, user.id);
  });

  // --- Home, invoices, financing ------------------------------------------------------------------
  app.get(`${P}/home`, async (req) => {
    const { sme } = c.company(req);
    await advances.refresh();
    return advances.home(applications.get(sme.id));
  });

  app.get(`${P}/invoices`, async (req) => {
    const { sme } = c.company(req);
    const el = sme.status === 'active' ? await advances.eligibility(sme) : [];
    const byId = new Map(el.map((e) => [e.invoice.id, e]));
    const all = deps.store.invoices.bySme(sme.id);
    const adjustments = all.filter((i) => i.docType !== 'I');
    const adv = deps.store.advances.bySme(sme.id).filter((a) => !['quoted', 'cancelled'].includes(a.status));
    return all.map((i) => {
      const a = adv.find((x) => x.invoiceIds.includes(i.id));
      const e = byId.get(i.id);
      return {
        id: i.id, etaUuid: i.etaUuid, internalId: i.internalId, docType: i.docType, etaStatus: i.etaStatus, direction: i.direction,
        counterparty: deps.store.counterparties.get(i.counterpartyId)?.legalName, counterpartyTaxNo: deps.store.counterparties.get(i.counterpartyId)?.taxRegistrationNo,
        issuedAt: i.issuedAt, dueDate: i.dueDate, total: toEgp(i.totalPiastres), net: i.docType === 'I' ? toEgp(netAmount(i, adjustments)) : toEgp(i.totalPiastres), paidAt: i.paidAt,
        eligible: e?.eligible ?? false, reasons: e?.reasons ?? [], advance: a && { id: a.id, ref: a.ref, status: a.status },
      };
    }).sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
  });

  app.post(`${P}/invoices/sync`, async (req) => {
    const { sme } = c.company(req);
    const today = deps.today();
    const r = await invoices.syncFromEta(sme, { from: addDays(today, -400), to: today }, c.actorOf(req));
    const dilutions = await advances.detectDilutions(sme, 'system:eta-sync');
    return { ...r, dilutions: dilutions.length };
  });

  app.post(`${P}/financing/preview`, async (req) => {
    const { sme } = c.company(req);
    const { invoiceIds } = z.object({ invoiceIds: z.array(z.string()).min(1).max(50) }).parse(req.body);
    return advances.preview(sme, invoiceIds);
  });

  const ownAdvance = (smeId: string, id: string) => {
    const a = advances.get(id);
    if (a.smeId !== smeId) throw notFound('Advance');
    return a;
  };
  app.post(`${P}/advances`, async (req, reply) => {
    const { user, sme } = c.company(req);
    const b = z.object({ invoiceIds: z.array(z.string()).min(1).max(50), termDays: z.number().int().optional(), attest: z.boolean() }).parse(req.body);
    const a = await advances.createQuote(sme, user, b, c.actorOf(req));
    return reply.status(201).send({ ...advances.view(a), agreement: advances.agreement(a, user.fullName) });
  });
  app.get(`${P}/advances`, async (req) => {
    const { sme } = c.company(req);
    await advances.refresh();
    return deps.store.advances.bySme(sme.id).filter((a) => a.status !== 'quoted' && !(a.status === 'cancelled' && !a.signature))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((a) => advances.view(a));
  });
  app.get(`${P}/advances/:id`, async (req) => {
    const { user, sme } = c.company(req);
    const a = ownAdvance(sme.id, (req.params as { id: string }).id);
    return { ...advances.view(a), agreement: advances.agreement(a, a.signature?.signerName ?? user.fullName) };
  });
  app.post(`${P}/advances/:id/signing-code`, async (req) => {
    const { user, sme } = c.company(req);
    const a = ownAdvance(sme.id, (req.params as { id: string }).id);
    const { lang } = z.object({ lang: z.enum(['en', 'ar']) }).parse(req.body);
    return advances.requestSigningCode(a, user, lang, c.actorOf(req));
  });
  app.post(`${P}/advances/:id/sign`, async (req) => {
    const { user, sme } = c.company(req);
    const a = ownAdvance(sme.id, (req.params as { id: string }).id);
    const b = z.object({ code: z.string().regex(/^\d{6}$/), lang: z.enum(['en', 'ar']), agreementSha256: z.string().length(64) }).parse(req.body);
    return advances.view(await advances.sign(a, user, b, c.client(req), c.actorOf(req)));
  });

  // --- Cash flow and suppliers (Tadfuq) ------------------------------------------------------------
  app.post(`${P}/cashflow/forecast`, async (req) => {
    const { sme } = c.company(req);
    const b = z.object({ minBuffer: z.number().min(0), recurringOutflows: z.array(z.object({ name: z.string(), amount: egp, day_of_month: z.number().int().min(1).max(28) })).default([]) }).parse(req.body);
    const balance = await bank.balance(sme);
    const result = await cashflow.forecast(sme, { openingBalanceEgp: balance?.balance ?? 0, minBufferEgp: b.minBuffer, recurringOutflows: b.recurringOutflows }, deps.today());
    return {
      ...result, openingBalance: balance?.balance ?? 0,
      financing_candidates: result.financing_candidates.map((x) => ({ ...x, internalId: deps.store.invoices.get(x.receivable_id)?.internalId })),
    };
  });
  app.get(`${P}/suppliers`, async (req) => {
    const { sme } = c.company(req);
    return deps.store.suppliers.bySme(sme.id).map((s) => {
      const cp = deps.store.counterparties.get(s.counterpartyId);
      return { ...s, legalName: cp?.legalName, taxRegistrationNo: cp?.taxRegistrationNo };
    });
  });
  app.post(`${P}/suppliers`, async (req, reply) => {
    const { sme } = c.company(req);
    const b = z.object({ taxRegistrationNo: z.string().regex(/^\d{9}$/), legalName: z.string().min(2), iban: z.string(), accountName: z.string().min(2) }).parse(req.body);
    return reply.status(201).send(await supplierPayments.addSupplier(sme, b, c.actorOf(req)));
  });
  app.get(`${P}/supplier-payments`, async (req) => {
    const { sme } = c.company(req);
    return deps.store.supplierPayments.bySme(sme.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((p) => ({ ...p, amount: toEgp(p.amountPiastres) }));
  });
  app.post(`${P}/supplier-payments`, async (req, reply) => {
    const { sme } = c.company(req);
    const b = z.object({ supplierId: z.string(), amount: egp, scheduledFor: isoDay, etaInvoiceUuid: z.string().optional(), mode: z.enum(['own_funds', 'supplier_finance']), repaymentDate: isoDay.optional() }).parse(req.body);
    const r = await supplierPayments.createPayment(sme, { ...b, amountPiastres: Math.round(b.amount * 100) }, deps.today(), c.actorOf(req));
    return reply.status(201).send({ payment: { ...r.payment, amount: toEgp(r.payment.amountPiastres) } });
  });
  app.post(`${P}/supplier-payments/:id/approve`, async (req) => {
    const { sme, user } = c.company(req);
    const id = (req.params as { id: string }).id;
    const p = deps.store.supplierPayments.get(id);
    if (!p || p.smeId !== sme.id) throw notFound('Payment');
    // In the demo a second approver is simulated; in production each approver signs in as themselves.
    const as = z.object({ as: z.string().optional() }).parse(req.body ?? {}).as;
    const actor = as && deps.demo ? `demo:${as}` : `user:${user.mobile}`;
    return supplierPayments.approve(id, actor, actor);
  });

  // --- Advisory, complaints, account ---------------------------------------------------------------
  app.get(`${P}/advisory`, async (req) => {
    const { sme } = c.company(req);
    return { catalogue: ADVISORY_CATALOGUE, retainerEgp: ADVISORY_RETAINER_EGP, requests: advisory.forSme(sme.id) };
  });
  app.post(`${P}/advisory`, async (req, reply) => {
    const { sme, user } = c.company(req);
    const b = z.object({ plan: z.enum(['per_engagement', 'retainer']), services: z.array(z.enum(ADVISORY_SERVICES)).default([]), message: z.string().max(2_000).default('') }).parse(req.body);
    return reply.status(201).send(await advisory.request({ smeId: sme.id, ...b }, c.actorOf(req), { mobile: user.mobile, lang: user.lang }));
  });
  app.post(`${P}/advisory/:id/cancel`, async (req) => {
    const { sme } = c.company(req);
    return advisory.cancel(sme.id, (req.params as { id: string }).id, c.actorOf(req));
  });

  app.get(`${P}/complaints`, async (req) => {
    const { sme } = c.company(req);
    return complaints.forSme(sme.id).map(ComplaintService.view);
  });
  app.post(`${P}/complaints`, async (req, reply) => {
    const { sme, user } = c.company(req);
    const b = z.object({ category: z.enum(COMPLAINT_CATEGORIES), subject: z.string().max(160), text: z.string().max(4_000), advanceRef: z.string().max(20).optional() }).parse(req.body);
    return reply.status(201).send(ComplaintService.view(await complaints.create({ smeId: sme.id, userId: user.id, ...b }, c.actorOf(req), { mobile: user.mobile, lang: user.lang })));
  });
  app.post(`${P}/complaints/:id/messages`, async (req) => {
    const { sme } = c.company(req);
    const { text } = z.object({ text: z.string().max(4_000) }).parse(req.body);
    return ComplaintService.view(complaints.addMessage(sme.id, (req.params as { id: string }).id, text, c.actorOf(req)));
  });

  app.get(`${P}/account`, async (req) => {
    const { sme, user } = c.company(req);
    const kyc = ekyc.latest(sme.id);
    return {
      signatory: { fullName: user.fullName, mobile: user.mobile, email: user.email, emailConfirmed: user.emailConfirmed, lang: user.lang },
      identity: { status: sme.kycStatus, name: kyc?.result?.extracted.fullName, nidLast4: kyc?.nationalIdNo.slice(-4), dateOfBirth: kyc?.result?.extracted.dateOfBirth, at: kyc?.result ? kyc.createdAt : undefined, provider: kyc?.provider },
      business: { legalName: sme.legalName, taxRegistrationNo: sme.taxRegistrationNo, sector: sme.sector, status: sme.status, etaLinked: Boolean(sme.etaLink), etaLinkedAt: sme.etaLink?.linkedAt },
      payoutAccount: ApplicationService.payoutView(sme.payoutAccount),
      owners: (sme.owners ?? []).map(ApplicationService.ownerView),
      terms: sme.terms && { model: sme.terms.model, creditLimit: toEgp(sme.terms.creditLimitPiastres), advanceRateBps: sme.terms.advanceRateBps, monthlyFeeBps: sme.terms.monthlyFeeBps, termsDays: sme.terms.termsDays, lateInterestMonthlyBps: sme.terms.lateInterestMonthlyBps },
      team: applications.usersOf(sme.id).map((u) => ({ id: u.id, fullName: u.fullName, mobile: `${u.mobile.slice(0, 5)}*****${u.mobile.slice(-3)}`, role: u.role, you: u.id === user.id })),
      decision: sme.decision && { outcome: sme.decision.outcome, note: sme.decision.note, at: sme.decision.at },
    };
  });

  app.get(`${P}/activity`, async (req) => {
    const { sme } = c.company(req);
    const ids = new Set<string>([sme.id]);
    for (const t of [deps.store.invoices.bySme(sme.id), deps.store.advances.bySme(sme.id), deps.store.suppliers.bySme(sme.id), deps.store.supplierPayments.bySme(sme.id), deps.store.kycSessions.bySme(sme.id), deps.store.documents.bySme(sme.id)]) for (const r of t) ids.add(r.id);
    for (const u of applications.usersOf(sme.id)) ids.add(u.id);
    for (const x of [...complaints.forSme(sme.id), ...advisory.forSme(sme.id)]) ids.add(x.id);
    return deps.store.audit.all().filter((e) => ids.has(e.entityId)).reverse().slice(0, 300).map(({ hash, prevHash, ...e }) => e);
  });
}
