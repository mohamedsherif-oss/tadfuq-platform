import type { CreditBureau } from '../../adapters/bureau.js';
import type { FactoringRegistry } from '../../adapters/fra-registry.js';
import type { LoanCore } from '../../adapters/loan-core.js';
import type { PaymentProvider } from '../../adapters/payments.js';
import type { CreditPolicy } from '../../config/index.js';
import type { CollectionRoute, Counterparty, CreditAssessment, FactoringRequest, Invoice, Sme } from '../../domain/types.js';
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
 * Factoring flow: assess → offer → accept (FRA registry freeze, booking in the
 * loan core, payout from the bank line) → settle when the buyer pays.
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
    private readonly bureau?: CreditBureau,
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
      offerExpiresAt: new Date(Date.now() + this.policy.offerValidityHours * 3_600_000).toISOString(),
      registryFreezeRefs: [], collectionRoute: route, createdAt: new Date().toISOString(),
    };
    await this.store.factoring.put(request);
    await this.store.audit.append({ actor, action: 'factoring.offered', entity: 'factoring_request', entityId: request.id, details: { advance: request.advancePiastres } });
    return { request, assessments, declined };
  }

  async accept(requestId: string, today: string, actor: string): Promise<FactoringRequest> {
    const req = await this.get(requestId);
    if (req.status !== 'offered') throw conflict(`Request is ${req.status}, not offered`);
    if (Date.parse(req.offerExpiresAt) < Date.now()) {
      req.status = 'expired'; await this.store.factoring.put(req);
      throw conflict('Offer has expired: request a new one');
    }
    const sme = (await this.store.smes.get(req.smeId))!;
    if (!sme.payoutIban) throw unprocessable('SME has no payout account on file');
    const invoices = (await Promise.all(req.invoiceIds.map((id) => this.store.invoices.get(id)))) as Invoice[];

    // 1. Re-check and freeze every invoice on the FRA registry (mandatory before paying).
    for (const inv of invoices) {
      if ((await this.registry.check(inv.etaUuid)).alreadyFinanced) {
        await this.releaseAll(req);
        req.status = 'cancelled'; await this.store.factoring.put(req);
        throw conflict(`Invoice ${inv.internalId ?? inv.etaUuid} was financed elsewhere since the offer`);
      }
      const { freezeRef } = await this.registry.freeze(inv.etaUuid, req.id, inv.dueDate);
      req.registryFreezeRefs.push(freezeRef);
    }

    // 2. Book the contract in the loan-management core (system of record).
    const maturity = invoices.map((i) => i.dueDate).sort().at(-1)!;
    const { contractId } = await this.loanCore.book({
      externalRef: req.id, smeId: sme.id, smeName: sme.legalName, product: 'factoring',
      principalPiastres: req.advancePiastres, discountPiastres: req.discountPiastres, feePiastres: req.feePiastres,
      disbursementDate: today, maturityDate: maturity,
      collateral: invoices.map((i) => ({ etaInvoiceUuid: i.etaUuid, amountPiastres: i.totalPiastres })),
    });
    req.loanCoreRef = contractId;
    req.status = 'accepted';
    await this.store.factoring.put(req);

    // 3. Pay the SME from the bank line: advance minus discount and fee.
    const payout = req.advancePiastres - req.discountPiastres - req.feePiastres;
    const transfer = await this.payments.submitTransfer({
      reference: `FAC-${req.id}`, debit: { kind: 'tadfuq_credit_line', lineId: this.creditLineId },
      creditIban: sme.payoutIban, beneficiaryName: sme.legalName, amountPiastres: payout,
      narrative: `Tadfuq factoring advance ${req.id.slice(0, 8)}`, executionDate: today,
    });
    if (transfer.status !== 'accepted') throw conflict(`Payout rejected by bank: ${transfer.reason ?? 'unknown'}`);
    req.disbursementRef = transfer.providerRef;
    req.status = 'disbursed';
    await this.store.factoring.put(req);
    await this.store.audit.append({ actor, action: 'factoring.disbursed', entity: 'factoring_request', entityId: req.id, details: { payout, contractId, providerRef: transfer.providerRef } });
    return req;
  }

  /** When every financed invoice is paid by the buyer, close the request and release the freezes. */
  async settleIfPaid(requestId: string, actor: string): Promise<FactoringRequest> {
    const req = await this.get(requestId);
    if (req.status !== 'disbursed') return req;
    const invoices = await Promise.all(req.invoiceIds.map((id) => this.store.invoices.get(id)));
    if (invoices.every((i) => i?.paidAt)) {
      await this.releaseAll(req);
      req.status = 'settled';
      await this.store.factoring.put(req);
      await this.store.audit.append({ actor, action: 'factoring.settled', entity: 'factoring_request', entityId: req.id, details: {} });
    }
    return req;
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
