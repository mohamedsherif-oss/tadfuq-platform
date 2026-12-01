// Staff and system API, keyed by company id. Used by the tests, by Tadfuq staff
// tools and, from stage 2, by the back office (behind staff sign-in and roles).
// The customer portal uses /portal/*, which is scoped to the signed-in user.

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MockBankFeed } from '../adapters/bank-feed.js';
import { addDays } from '../lib/dates.js';
import { toEgp } from '../lib/money.js';
import { netAmount } from '../modules/credit/scoring.js';
import { EkycService } from '../modules/kyc/ekyc-service.js';
import { SmeService } from '../modules/smes/sme-service.js';
import { egp, isoDay, IMAGE_BODY, type Ctx } from './context.js';

export function registerLegacyRoutes(app: FastifyInstance, c: Ctx) {
  const { deps, actorOf } = c;
  const { smes, invoices, factoring, supplierPayments, cashflow, ekyc, bank } = c.services;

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
    const user = c.session(req)?.user;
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

}

const viewAssessment = <T extends { advancePiastres: number; discountPiastres: number; feePiastres: number; netAmountPiastres: number }>(a: T) => ({
  ...a, advance: toEgp(a.advancePiastres), discount: toEgp(a.discountPiastres), fee: toEgp(a.feePiastres), netAmount: toEgp(a.netAmountPiastres),
});
const viewRequest = <T extends { advancePiastres: number; discountPiastres: number; feePiastres: number }>(r: T) => ({
  ...r, advance: toEgp(r.advancePiastres), discount: toEgp(r.discountPiastres), fee: toEgp(r.feePiastres),
  payout: toEgp(r.advancePiastres - r.discountPiastres - r.feePiastres),
});
