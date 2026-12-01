import type { FactoringRegistry } from '../../adapters/fra-registry.js';
import type { LoanCore } from '../../adapters/loan-core.js';
import type { PaymentProvider } from '../../adapters/payments.js';
import type { CreditPolicy } from '../../config/index.js';
import type { CreditAssessment, FactoringRequest, Invoice, Sme } from '../../domain/types.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import type { Store } from '../../repositories/store.js';
import { assessInvoice } from '../credit/scoring.js';
import type { InvoiceService } from '../invoices/invoice-service.js';

const ACTIVE: FactoringRequest['status'][] = ['accepted', 'disbursed'];

export interface OfferResult {
  request?: FactoringRequest;
  assessments: CreditAssessment[];
  declined: { invoiceId: string; reasons: string[] }[];
}

/**
 * Factoring flow: assess → offer → SME accepts (FRA registry check and freeze)
 * → analyst approves in the Ops Console (booking in the loan core, payout from
 * the bank line) → settle when the buyer pays.
 * The discount and fee are deducted from the advance at payout.
 */
export class FactoringService {
  constructor(
    private readonly store: Store,
    private readonly invoices: InvoiceService,
    private readonly registry: FactoringRegistry,
    private readonly loanCore: LoanCore,
    private readonly payments: PaymentProvider,
    private readonly policy: CreditPolicy,
    private readonly creditLineId: string,
  ) {}

  /** Exposure on a buyer = advances outstanding on that buyer's invoices. */
  buyerExposure(counterpartyId: string): number {
    let total = 0;
    for (const req of this.store.factoring.all().filter((r) => r.kind === 'factoring' && ACTIVE.includes(r.status))) {
      for (const aId of req.assessmentIds) {
        const a = this.store.assessments.get(aId);
        const inv = a && this.store.invoices.get(a.invoiceId);
        if (a && inv?.counterpartyId === counterpartyId) total += a.advancePiastres;
      }
    }
    return total;
  }

  async assess(sme: Sme, invoiceIds: string[], today: string, actor: string): Promise<CreditAssessment[]> {
    const smeInvoices = this.store.invoices.bySme(sme.id);
    const adjustments = smeInvoices.filter((i) => i.docType !== 'I');
    const out: CreditAssessment[] = [];
    for (const invoiceId of invoiceIds) {
      const invoice = smeInvoices.find((i) => i.id === invoiceId);
      if (!invoice) throw notFound(`Invoice ${invoiceId}`);
      const buyer = this.store.counterparties.get(invoice.counterpartyId)!;
      const registry = await this.registry.check(invoice.etaUuid);
      const r = assessInvoice({
        invoice, adjustments, sme, smeInvoices, buyer,
        buyerHistory: this.invoices.buyerHistory(buyer.id).filter((h) => h.dueDate < invoice.dueDate || h.paidAt),
        buyerExposurePiastres: this.buyerExposure(buyer.id),
        alreadyFinanced: registry.alreadyFinanced,
        today, policy: this.policy,
      });
      const assessment: CreditAssessment = {
        id: this.store.newId(), invoiceId, engineVersion: this.policy.engineVersion,
        eligible: r.eligible, reasons: r.reasons, notes: r.notes,
        buyerScore: r.buyerScore, sellerScore: r.sellerScore, grade: r.grade,
        advanceRateBps: r.advanceRateBps, annualRateBps: r.annualRateBps,
        netAmountPiastres: r.netAmountPiastres, advancePiastres: r.advancePiastres,
        discountPiastres: r.discountPiastres, feePiastres: r.feePiastres,
        tenorDays: r.tenorDays, inputs: r.inputs, createdAt: new Date().toISOString(),
      };
      this.store.assessments.put(assessment);
      this.store.audit.append({ actor, action: 'credit.assessed', entity: 'invoice', entityId: invoiceId, details: { eligible: r.eligible, grade: r.grade, reasons: r.reasons } });
      out.push(assessment);
    }
    return out;
  }

  async createOffer(sme: Sme, invoiceIds: string[], today: string, actor: string): Promise<OfferResult> {
    if (!invoiceIds.length) throw unprocessable('Select at least one invoice');
    const assessments = await this.assess(sme, invoiceIds, today, actor);
    const ok = assessments.filter((a) => a.eligible);
    const declined = assessments.filter((a) => !a.eligible).map((a) => ({ invoiceId: a.invoiceId, reasons: a.reasons }));
    if (!ok.length) return { assessments, declined };

    const request: FactoringRequest = {
      id: this.store.newId(), smeId: sme.id, kind: 'factoring', status: 'offered',
      invoiceIds: ok.map((a) => a.invoiceId), assessmentIds: ok.map((a) => a.id),
      advancePiastres: sum(ok.map((a) => a.advancePiastres)),
      discountPiastres: sum(ok.map((a) => a.discountPiastres)),
      feePiastres: sum(ok.map((a) => a.feePiastres)),
      offerExpiresAt: new Date(Date.now() + this.policy.offerValidityHours * 3_600_000).toISOString(),
      registryFreezeRefs: [], createdAt: new Date().toISOString(),
    };
    this.store.factoring.put(request);
    this.store.audit.append({ actor, action: 'factoring.offered', entity: 'factoring_request', entityId: request.id, details: { advance: request.advancePiastres } });
    return { request, assessments, declined };
  }

  /**
   * SME accepts the offer (the maker). The invoices are re-checked and frozen on
   * the FRA registry so nobody else can finance them, and the request waits in
   * the Ops Console for an analyst's approval before any money moves.
   */
  async accept(requestId: string, actor: string): Promise<FactoringRequest> {
    const req = this.get(requestId);
    if (req.kind !== 'factoring') throw conflict('Supplier finance is approved through its supplier payment');
    if (req.status !== 'offered') throw conflict(`Request is ${req.status}, not offered`);
    if (Date.parse(req.offerExpiresAt) < Date.now()) {
      req.status = 'expired'; this.store.factoring.put(req);
      this.store.audit.append({ actor, action: 'factoring.expired', entity: 'factoring_request', entityId: req.id, details: {} });
      throw conflict('Offer has expired: request a new one');
    }
    const sme = this.store.smes.get(req.smeId)!;
    if (!sme.payoutIban) throw unprocessable('SME has no payout account on file');

    // Re-check and freeze every invoice on the FRA registry (mandatory before paying).
    for (const inv of this.invoicesOf(req)) {
      if ((await this.registry.check(inv.etaUuid)).alreadyFinanced) {
        await this.releaseAll(req);
        req.status = 'cancelled'; this.store.factoring.put(req);
        this.store.audit.append({ actor, action: 'factoring.cancelled', entity: 'factoring_request', entityId: req.id, details: { reason: 'financed_elsewhere', invoice: inv.etaUuid } });
        throw conflict(`Invoice ${inv.internalId ?? inv.etaUuid} was financed elsewhere since the offer`);
      }
      const { freezeRef } = await this.registry.freeze(inv.etaUuid, req.id, inv.dueDate);
      req.registryFreezeRefs.push(freezeRef);
    }
    req.status = 'accepted';
    req.acceptedBy = actor;
    req.acceptedAt = new Date().toISOString();
    this.store.factoring.put(req);
    this.store.audit.append({ actor, action: 'factoring.accepted', entity: 'factoring_request', entityId: req.id, details: { registryFreezeRefs: req.registryFreezeRefs } });
    return req;
  }

  /**
   * Analyst approval (the checker): books the contract in the loan core and
   * pays the SME from the bank line. Maker-checker: the approver cannot be the
   * person who accepted the offer.
   */
  async approve(requestId: string, today: string, actor: string, note?: string): Promise<FactoringRequest> {
    const req = this.pendingDecision(requestId, actor);
    const sme = this.store.smes.get(req.smeId)!;
    if (!sme.payoutIban) throw unprocessable('SME has no payout account on file');
    const invoices = this.invoicesOf(req);
    const paid = invoices.find((i) => i.paidAt);
    if (paid) throw conflict(`Invoice ${paid.internalId ?? paid.etaUuid} has already been paid by the buyer`);
    if (req.registryFreezeRefs.length !== invoices.length) throw conflict('Invoices are not frozen on the FRA registry');

    // 1. Book the contract in the loan-management core (system of record).
    const maturity = invoices.map((i) => i.dueDate).sort().at(-1)!;
    const { contractId } = await this.loanCore.book({
      externalRef: req.id, smeId: sme.id, product: 'factoring',
      principalPiastres: req.advancePiastres, discountPiastres: req.discountPiastres, feePiastres: req.feePiastres,
      disbursementDate: today, maturityDate: maturity,
      collateral: invoices.map((i) => ({ etaInvoiceUuid: i.etaUuid, amountPiastres: i.totalPiastres })),
    });
    req.loanCoreRef = contractId;
    req.decidedBy = actor;
    req.decidedAt = new Date().toISOString();
    req.decisionNote = note;
    this.store.factoring.put(req);
    this.store.audit.append({ actor, action: 'factoring.approved', entity: 'factoring_request', entityId: req.id, details: { contractId, acceptedBy: req.acceptedBy, note } });

    // 2. Pay the SME from the bank line: advance minus discount and fee.
    const payout = req.advancePiastres - req.discountPiastres - req.feePiastres;
    const transfer = await this.payments.submitTransfer({
      reference: `FAC-${req.id}`, debit: { kind: 'tadfuq_credit_line', lineId: this.creditLineId },
      creditIban: sme.payoutIban, beneficiaryName: sme.legalName, amountPiastres: payout,
      narrative: `Tadfuq factoring advance ${req.id.slice(0, 8)}`, executionDate: today,
    });
    if (transfer.status !== 'accepted') throw conflict(`Payout rejected by bank: ${transfer.reason ?? 'unknown'}`);
    req.disbursementRef = transfer.providerRef;
    req.disbursedOn = today;
    req.status = 'disbursed';
    this.store.factoring.put(req);
    this.store.audit.append({ actor, action: 'factoring.disbursed', entity: 'factoring_request', entityId: req.id, details: { payout, contractId, providerRef: transfer.providerRef } });
    return req;
  }

  /** Analyst declines an accepted request: the registry freezes are released and nothing is paid. */
  async reject(requestId: string, actor: string, note: string): Promise<FactoringRequest> {
    const req = this.pendingDecision(requestId, actor);
    await this.releaseAll(req);
    req.status = 'declined';
    req.decidedBy = actor;
    req.decidedAt = new Date().toISOString();
    req.decisionNote = note;
    this.store.factoring.put(req);
    this.store.audit.append({ actor, action: 'factoring.declined', entity: 'factoring_request', entityId: req.id, details: { note, acceptedBy: req.acceptedBy } });
    return req;
  }

  /** When every financed invoice is paid by the buyer, close the request and release the freezes. */
  async settleIfPaid(requestId: string, actor: string): Promise<FactoringRequest> {
    const req = this.get(requestId);
    if (req.status !== 'disbursed') return req;
    const allPaid = req.invoiceIds.every((id) => this.store.invoices.get(id)?.paidAt);
    if (allPaid) {
      await this.releaseAll(req);
      req.status = 'settled';
      this.store.factoring.put(req);
      this.store.audit.append({ actor, action: 'factoring.settled', entity: 'factoring_request', entityId: req.id, details: {} });
    }
    return req;
  }

  get(requestId: string): FactoringRequest {
    const req = this.store.factoring.get(requestId);
    if (!req) throw notFound('Factoring request');
    return req;
  }

  private pendingDecision(requestId: string, actor: string): FactoringRequest {
    const req = this.get(requestId);
    if (req.kind !== 'factoring') throw conflict('Supplier finance is approved through its supplier payment');
    if (req.status !== 'accepted') throw conflict(`Request is ${req.status}, not awaiting approval`);
    if (req.acceptedBy === actor) throw conflict('Maker-checker: the person who accepted the offer cannot approve it');
    return req;
  }

  private invoicesOf(req: FactoringRequest): Invoice[] {
    return req.invoiceIds.map((id) => this.store.invoices.get(id)!);
  }

  private async releaseAll(req: FactoringRequest) {
    for (const ref of req.registryFreezeRefs) await this.registry.release(ref);
    req.registryFreezeRefs = [];
  }
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
