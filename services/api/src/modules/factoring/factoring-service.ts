import { createHash } from 'node:crypto';
import type { CreditBureau } from '../../adapters/bureau.js';
import type { ESignatureProvider, SignatureError } from '../../adapters/esign.js';
import type { FactoringRegistry } from '../../adapters/fra-registry.js';
import type { LoanCore } from '../../adapters/loan-core.js';
import type { PaymentProvider } from '../../adapters/payments.js';
import type { CreditPolicy } from '../../config/index.js';
import type { CollectionRoute, Counterparty, CreditAssessment, FactoringRequest, Invoice, Sme } from '../../domain/types.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { canonical } from '../../repositories/store.js';
import { requestReference } from '../../lib/reference.js';
import type { Store } from '../../repositories/store.js';
import { assessInvoice } from '../credit/scoring.js';
import type { InvoiceService } from '../invoices/invoice-service.js';

const ACTIVE: FactoringRequest['status'][] = ['accepted', 'in_batch', 'disbursed', 'defaulted'];

export interface OfferResult {
  request?: FactoringRequest;
  assessments: CreditAssessment[];
  declined: { invoiceId: string; reasons: string[] }[];
}

/**
 * Factoring flow: assess → offer → accept (FRA registry freeze, booking in the
 * loan core, payout from the bank line) → settle when the buyer pays.
 * The discount and fee are deducted from the advance at payout.
 */
/** Extra limits checked at offer time (funding module: concentration, funding available). */
export type ConcentrationCheck = (buyer: Counterparty, advancePiastres: number, pendingInOffer: number) => Promise<string[]>;

export class FactoringService {
  private concentration?: ConcentrationCheck;
  setConcentrationCheck(c: ConcentrationCheck) { this.concentration = c; }
  /** Company-level holds (AML/CFT): any reason stops new offers. */
  private smeCheck?: (smeId: string) => Promise<string[]>;
  setSmeCheck(c: (smeId: string) => Promise<string[]>) { this.smeCheck = c; }

  constructor(
    private readonly store: Store,
    private readonly invoices: InvoiceService,
    private readonly registry: FactoringRegistry,
    private readonly loanCore: LoanCore,
    private readonly payments: PaymentProvider,
    private readonly policy: CreditPolicy,
    private readonly creditLineId: string,
    private readonly bureau?: CreditBureau,
    private readonly esign?: ESignatureProvider,
  ) {}

  /** Advances outstanding for an SME, counted against its facility limit. */
  async smeOutstanding(smeId: string): Promise<number> {
    return (await this.store.factoring.bySme(smeId))
      .filter((r) => r.kind === 'factoring' && ACTIVE.includes(r.status))
      .reduce((a, r) => a + r.advancePiastres, 0);
  }

  /** Refreshes a buyer's I-Score band when it is missing or older than the policy allows. */
  async refreshBuyerBureau(buyer: Counterparty, actor: string): Promise<Counterparty> {
    if (!this.bureau) return buyer;
    const maxAgeMs = this.policy.review.bureauMaxAgeDays * 86_400_000;
    if (buyer.iscoreCheckedAt && Date.now() - Date.parse(buyer.iscoreCheckedAt) < maxAgeMs) return buyer;
    const r = await this.bureau.companyReport({ taxNo: buyer.taxRegistrationNo, legalName: buyer.legalName });
    const pulledAt = new Date().toISOString();
    await this.store.bureauReports.put({
      id: this.store.newId(), subjectType: 'buyer', subjectId: buyer.id, taxNo: buyer.taxRegistrationNo, provider: r.provider,
      providerRef: r.providerRef, score: r.score, band: r.band, summary: r.summary, pulledBy: actor, pulledAt,
    });
    buyer.iscoreBand = r.found ? r.band : undefined;
    buyer.iscoreCheckedAt = pulledAt;
    // A written-off or 90+ days late buyer is blocked until credit reviews it.
    if (r.summary.writtenOff || r.summary.worstDaysPastDue > this.policy.review.maxWorstDaysPastDue) buyer.blocked = true;
    await this.store.counterparties.put(buyer);
    await this.store.audit.append({ actor, action: 'buyer.bureau_refreshed', entity: 'counterparty', entityId: buyer.id,
      details: { providerRef: r.providerRef, band: r.band, blocked: buyer.blocked } });
    return buyer;
  }

  /** Exposure on a buyer = advances outstanding on that buyer's invoices. */
  async buyerExposure(counterpartyId: string): Promise<number> {
    let total = 0;
    for (const req of (await this.store.factoring.byStatus(ACTIVE)).filter((r) => r.kind === 'factoring')) {
      for (const aId of req.assessmentIds) {
        const a = await this.store.assessments.get(aId);
        const inv = a && await this.store.invoices.get(a.invoiceId);
        if (a && inv?.counterpartyId === counterpartyId) total += a.advancePiastres;
      }
    }
    return total;
  }

  async assess(sme: Sme, invoiceIds: string[], today: string, actor: string, route: CollectionRoute = 'undisclosed'): Promise<CreditAssessment[]> {
    const smeInvoices = await this.store.invoices.bySme(sme.id);
    const outstanding = await this.smeOutstanding(sme.id);
    let acceptedInThisOffer = 0;
    const adjustments = smeInvoices.filter((i) => i.docType !== 'I');
    const out: CreditAssessment[] = [];
    for (const invoiceId of invoiceIds) {
      const invoice = smeInvoices.find((i) => i.id === invoiceId);
      if (!invoice) throw notFound(`Invoice ${invoiceId}`);
      const buyer = await this.refreshBuyerBureau((await this.store.counterparties.get(invoice.counterpartyId))!, actor);
      const registry = await this.registry.check(invoice.etaUuid);
      const r = assessInvoice({
        invoice, adjustments, sme, smeInvoices, buyer,
        buyerHistory: (await this.invoices.buyerHistory(buyer.id)).filter((h) => h.dueDate < invoice.dueDate || h.paidAt),
        buyerExposurePiastres: await this.buyerExposure(buyer.id),
        alreadyFinanced: registry.alreadyFinanced,
        today, policy: this.policy,
        smeOutstandingPiastres: outstanding + acceptedInThisOffer,
        route,
      });
      if (r.eligible && this.concentration) {
        const extra = await this.concentration(buyer, r.advancePiastres, acceptedInThisOffer);
        if (extra.length) { r.reasons.push(...extra); r.eligible = false; r.advancePiastres = 0; r.discountPiastres = 0; r.feePiastres = 0; }
      }
      if (r.eligible) acceptedInThisOffer += r.advancePiastres;
      const assessment: CreditAssessment = {
        id: this.store.newId(), invoiceId, engineVersion: this.policy.engineVersion,
        eligible: r.eligible, reasons: r.reasons, notes: r.notes,
        buyerScore: r.buyerScore, sellerScore: r.sellerScore, grade: r.grade,
        advanceRateBps: r.advanceRateBps, annualRateBps: r.annualRateBps,
        netAmountPiastres: r.netAmountPiastres, advancePiastres: r.advancePiastres,
        discountPiastres: r.discountPiastres, feePiastres: r.feePiastres,
        tenorDays: r.tenorDays, inputs: r.inputs, createdAt: new Date().toISOString(),
      };
      await this.store.assessments.put(assessment);
      await this.store.audit.append({ actor, action: 'credit.assessed', entity: 'invoice', entityId: invoiceId, details: { eligible: r.eligible, grade: r.grade, route, reasons: r.reasons } });
      out.push(assessment);
    }
    return out;
  }

  async createOffer(sme: Sme, invoiceIds: string[], today: string, actor: string, route: CollectionRoute = 'undisclosed'): Promise<OfferResult> {
    const held = this.smeCheck ? await this.smeCheck(sme.id) : [];
    if (held.length) throw unprocessable(held[0]);
    if (!invoiceIds.length) throw unprocessable('Select at least one invoice');
    const assessments = await this.assess(sme, invoiceIds, today, actor, route);
    const ok = assessments.filter((a) => a.eligible);
    const declined = assessments.filter((a) => !a.eligible).map((a) => ({ invoiceId: a.invoiceId, reasons: a.reasons }));
    if (!ok.length) return { assessments, declined };

    const request: FactoringRequest = {
      id: this.store.newId(), smeId: sme.id, kind: 'factoring', status: 'offered',
      invoiceIds: ok.map((a) => a.invoiceId), assessmentIds: ok.map((a) => a.id),
      advancePiastres: sum(ok.map((a) => a.advancePiastres)),
      discountPiastres: sum(ok.map((a) => a.discountPiastres)),
      feePiastres: sum(ok.map((a) => a.feePiastres)),
      // Route 1 waits for the buyer to confirm each invoice in the Buyer Portal.
      offerExpiresAt: new Date(Date.now() + (route === 'buyer_direct' ? this.policy.operations.buyerConfirmationDays * 24 : this.policy.offerValidityHours) * 3_600_000).toISOString(),
      registryFreezeRefs: [], collectionRoute: route, reference: '', createdAt: new Date().toISOString(),
    };
    request.reference = requestReference(request.id);
    await this.store.factoring.put(request);
    await this.store.audit.append({ actor, action: 'factoring.offered', entity: 'factoring_request', entityId: request.id, details: { advance: request.advancePiastres } });
    return { request, assessments, declined };
  }

  /**
   * The signing step: builds the assignment agreement for this offer, fixes its
   * hash, and asks the e-signature provider to send the signer a code.
   */
  async startSigning(requestId: string, signer: { subject: string; phone?: string; name?: string }) {
    const req = await this.get(requestId);
    if (req.status !== 'offered') throw conflict(`Request is ${req.status}, not offered`);
    if (Date.parse(req.offerExpiresAt) < Date.now()) throw conflict('Offer has expired: request a new one');
    if (!this.esign) throw new Error('No e-signature provider configured');
    if (!signer.phone) throw unprocessable('Your account has no verified mobile number to receive the signing code');
    await this.requireBuyerConfirmation(req);
    const sme = (await this.store.smes.get(req.smeId))!;
    const agreement = await this.agreementFor(req, sme);
    const session = await this.esign.start({ signerId: signer.subject, signerPhone: signer.phone, signerName: signer.name ?? signer.subject,
      documentHash: agreement.hash, title: `Assignment of receivables ${req.reference}` });
    await this.store.audit.append({ actor: signer.subject, action: 'factoring.signing_started', entity: 'factoring_request', entityId: req.id,
      details: { documentHash: agreement.hash, sessionId: session.sessionId } });
    return { sessionId: session.sessionId, expiresAt: session.expiresAt, documentHash: agreement.hash, terms: agreement.terms };
  }

  /**
   * Signed: verify the code with the provider, then check and freeze every
   * invoice on the FRA registry (Decision 51 of 2026). The advance waits for
   * the next payout batch, which two people approve.
   */
  async accept(requestId: string, today: string, signer: { subject: string }, sessionId: string, code: string): Promise<FactoringRequest> {
    const req = await this.get(requestId);
    if (req.status !== 'offered') throw conflict(`Request is ${req.status}, not offered`);
    if (Date.parse(req.offerExpiresAt) < Date.now()) {
      req.status = 'expired'; await this.store.factoring.put(req);
      throw conflict('Offer has expired: request a new one');
    }
    const sme = (await this.store.smes.get(req.smeId))!;
    if (!sme.payoutIban) throw unprocessable('SME has no payout account on file');
    const payout = (await this.store.payoutVerifications.bySme(sme.id))[0];
    if (payout && payout.status !== 'verified') throw unprocessable('Confirm the test transfer to your payout account first');
    await this.requireBuyerConfirmation(req);
    const agreement = await this.agreementFor(req, sme);
    let evidence;
    try { evidence = await this.esign!.complete(sessionId, code); }
    catch (e) { throw new AppError(422, (e as SignatureError).code ?? 'signature_failed', (e as Error).message); }
    if (evidence.documentHash !== agreement.hash) throw conflict('The signed document does not match this offer. Start signing again');

    const invoices = (await Promise.all(req.invoiceIds.map((id) => this.store.invoices.get(id)))) as Invoice[];
    for (const inv of invoices) {
      if ((await this.registry.check(inv.etaUuid)).alreadyFinanced) {
        await this.releaseAll(req);
        req.status = 'cancelled'; await this.store.factoring.put(req);
        throw conflict(`Invoice ${inv.internalId ?? inv.etaUuid} was financed elsewhere since the offer`);
      }
      const { freezeRef } = await this.registry.freeze(inv.etaUuid, req.id, inv.dueDate);
      req.registryFreezeRefs.push(freezeRef);
    }
    req.agreement = { documentHash: agreement.hash, signatureRef: evidence.signatureRef, signedBy: signer.subject, signedAt: evidence.signedAt, version: this.policy.operations.agreementVersion };
    req.dueDate = invoices.map((i) => i.dueDate).sort().at(-1)!;
    req.status = 'accepted';
    await this.store.factoring.put(req);
    await this.store.audit.append({ actor: signer.subject, action: 'factoring.signed', entity: 'factoring_request', entityId: req.id,
      details: { signatureRef: evidence.signatureRef, documentHash: agreement.hash, freezeRefs: req.registryFreezeRefs, dueDate: req.dueDate, today } });
    return req;
  }

  /** Route 1: every invoice must be confirmed by its (still registered) buyer before signing. */
  private async requireBuyerConfirmation(req: FactoringRequest) {
    if (req.collectionRoute !== 'buyer_direct') return;
    const confirmed = new Set((await this.store.confirmations.byRequest(req.id)).filter((c) => c.status === 'confirmed').map((c) => c.invoiceId));
    const waiting = req.invoiceIds.filter((id) => !confirmed.has(id));
    if (waiting.length) throw conflict(`Waiting for the buyer to confirm ${waiting.length} invoice(s) in the Buyer Portal`);
    for (const id of req.invoiceIds) {
      const inv = await this.store.invoices.get(id);
      const buyer = inv && await this.store.counterparties.get(inv.counterpartyId);
      if (buyer?.buyerPortalStatus !== 'registered') throw conflict(`${buyer?.legalName ?? 'The buyer'} is no longer registered on the Buyer Portal`);
    }
  }

  /** The assignment agreement's terms and their hash: what the signer sees and signs. */
  async agreementFor(req: FactoringRequest, sme: Sme) {
    const invoices = (await Promise.all(req.invoiceIds.map((id) => this.store.invoices.get(id)))) as Invoice[];
    const buyers = new Map<string, string>();
    for (const i of invoices) buyers.set(i.counterpartyId, (await this.store.counterparties.get(i.counterpartyId))?.legalName ?? '');
    const terms = {
      version: this.policy.operations.agreementVersion,
      reference: req.reference,
      assignor: { name: sme.legalName, taxRegistrationNo: sme.taxRegistrationNo },
      assignee: 'Tadfuq',
      invoices: invoices.map((i) => ({ etaUuid: i.etaUuid, internalId: i.internalId, buyer: buyers.get(i.counterpartyId), amountPiastres: i.totalPiastres, dueDate: i.dueDate })),
      advancePiastres: req.advancePiastres,
      discountPiastres: req.discountPiastres,
      feePiastres: req.feePiastres,
      payoutPiastres: req.advancePiastres - req.discountPiastres - req.feePiastres,
      payoutIbanLast4: sme.payoutIban?.slice(-4),
      repaymentDue: invoices.map((i) => i.dueDate).sort().at(-1),
      collectionRoute: req.collectionRoute,
      recourse: true,
      lateInterestMonthlyBps: this.policy.lateInterestMonthlyBps,
      dilution: `Credit notes on these invoices are repaid within ${this.policy.operations.dilutionRepayBusinessDays} business days`,
      default: `${this.policy.operations.defaultDaysPastDue} days past due is a default: other advances become due and new financing stops`,
    };
    return { terms, hash: createHash('sha256').update(JSON.stringify(canonical(terms))).digest('hex') };
  }

  async get(requestId: string): Promise<FactoringRequest> {
    const req = await this.store.factoring.get(requestId);
    if (!req) throw notFound('Factoring request');
    return req;
  }

  private async releaseAll(req: FactoringRequest) {
    for (const ref of req.registryFreezeRefs) await this.registry.release(ref);
    req.registryFreezeRefs = [];
  }
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
