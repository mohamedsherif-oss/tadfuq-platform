// Credit & risk engine, v0.1: transparent rules and scorecards.
//
// Design choices:
//  - The BUYER is the main credit risk in factoring, so the buyer score carries
//    65% of the combined score; the seller (the SME) carries 35%.
//  - Every decision returns plain-language reasons and an input snapshot, so a
//    credit officer, the FRA or a bank can see why an invoice was accepted or
//    declined (explainability and audit trail).
//  - Pure functions only: no I/O, easy to test, easy to replace with a model
//    once Tadfuq has its own repayment history.

import type { CreditPolicy, Grade } from '../../config/index.js';
import { daysBetween, monthsBetween } from '../../lib/dates.js';
import { applyBps, discountFor } from '../../lib/money.js';
import type { CollectionRoute, Counterparty, Invoice, PaymentRecord, Sme } from '../../domain/types.js';

const BUREAU_POINTS: Record<NonNullable<Counterparty['iscoreBand']>, number> = { A: 15, B: 12, C: 8, D: 4, E: 0 };

export interface BuyerScoreResult { score: number; samples: number; onTimeRatio?: number; avgDaysLate?: number; notes: string[] }

/** 0–100 score of how reliably a buyer pays, from payment history plus iScore band. */
export function scoreBuyer(history: PaymentRecord[], buyer: Counterparty, today: string): BuyerScoreResult {
  const notes: string[] = [];
  const paid = history.filter((h) => h.paidAt);
  let points = 0;
  let onTimeRatio: number | undefined;
  let avgDaysLate: number | undefined;

  if (paid.length >= 3) {
    const late = paid.map((h) => Math.max(0, daysBetween(h.dueDate, h.paidAt!)));
    onTimeRatio = late.filter((d) => d <= 5).length / paid.length;
    avgDaysLate = late.reduce((a, b) => a + b, 0) / late.length;
    points += 50 * onTimeRatio;
    points += 20 * Math.max(0, 1 - avgDaysLate / 60);
  } else {
    points += 30 + 12; // neutral prior until there is enough history
    notes.push(`Only ${paid.length} paid invoices on record: neutral payment score used`);
  }

  if (history.length) {
    const first = history.map((h) => h.dueDate).sort()[0];
    points += 15 * Math.min(1, monthsBetween(first, today) / 24);
  }

  if (buyer.iscoreBand) points += BUREAU_POINTS[buyer.iscoreBand];
  else { points += 7; notes.push('No iScore band on file: neutral bureau score used'); }

  const seriouslyOverdue = history.some((h) => !h.paidAt && daysBetween(h.dueDate, today) > 30);
  if (seriouslyOverdue) { points -= 20; notes.push('Buyer has an invoice more than 30 days overdue'); }

  return { score: clamp(Math.round(points)), samples: paid.length, onTimeRatio, avgDaysLate, notes };
}

export interface SellerScoreResult { score: number; monthsOnEta: number; creditNoteRatio: number; activeMonths: number }

/** 0–100 score of the SME itself: history on ETA, bureau score, disputes, steadiness. */
export function scoreSeller(sme: Sme, smeInvoices: Invoice[], today: string): SellerScoreResult {
  const monthsOnEta = sme.etaOnboardedOn ? monthsBetween(sme.etaOnboardedOn, today) : 0;
  let points = 30 * Math.min(1, monthsOnEta / 24);

  const s = sme.iscoreScore;
  points += s === undefined ? 12 : s >= 700 ? 30 : s >= 600 ? 22 : s >= 500 ? 14 : 6;

  const lastYear = smeInvoices.filter((i) => i.direction === 'receivable' && i.etaStatus === 'Valid'
    && daysBetween(i.issuedAt, today) <= 365);
  const invoiced = sum(lastYear.filter((i) => i.docType === 'I').map((i) => i.totalPiastres));
  const credited = sum(lastYear.filter((i) => i.docType === 'C').map((i) => i.totalPiastres));
  const creditNoteRatio = invoiced ? credited / invoiced : 0;
  points += 20 * Math.max(0, 1 - creditNoteRatio / 0.2);

  const months = new Set(lastYear.filter((i) => daysBetween(i.issuedAt, today) <= 183).map((i) => i.issuedAt.slice(0, 7)));
  const activeMonths = Math.min(6, months.size);
  points += 20 * (activeMonths / 6);

  return { score: clamp(Math.round(points)), monthsOnEta, creditNoteRatio, activeMonths };
}

export function gradeFor(combined: number): Grade {
  return combined >= 75 ? 'A' : combined >= 60 ? 'B' : combined >= 45 ? 'C' : 'D';
}

/** Invoice value after valid credit notes (−) and debit notes (+) that reference it. */
export function netAmount(invoice: Invoice, adjustments: Invoice[]): number {
  const adj = adjustments.filter((a) => a.referencesUuid === invoice.etaUuid && a.etaStatus === 'Valid');
  return invoice.totalPiastres
    - sum(adj.filter((a) => a.docType === 'C').map((a) => a.totalPiastres))
    + sum(adj.filter((a) => a.docType === 'D').map((a) => a.totalPiastres));
}

export interface AssessmentInput {
  invoice: Invoice;
  adjustments: Invoice[];            // credit/debit notes for the same SME
  sme: Sme;
  smeInvoices: Invoice[];
  buyer: Counterparty;
  buyerHistory: PaymentRecord[];
  buyerExposurePiastres: number;     // what Tadfuq already has outstanding on this buyer
  alreadyFinanced: boolean;          // from the FRA registry
  today: string;
  policy: CreditPolicy;
  /** Advances outstanding for this SME (against its facility limit). */
  smeOutstandingPiastres?: number;
  /** How the invoice will be collected; defaults to undisclosed. */
  route?: CollectionRoute;
}

export interface AssessmentResult {
  eligible: boolean;
  reasons: string[];                 // rules that failed (empty when eligible)
  notes: string[];                   // context for the credit officer
  netAmountPiastres: number;
  tenorDays: number;
  buyerScore: number;
  sellerScore: number;
  grade: Grade;
  advanceRateBps: number;
  annualRateBps: number;
  advancePiastres: number;
  discountPiastres: number;
  feePiastres: number;
  inputs: Record<string, unknown>;
}

export function assessInvoice(x: AssessmentInput): AssessmentResult {
  const { invoice, policy, today } = x;
  const reasons: string[] = [];
  const net = netAmount(invoice, x.adjustments);
  const tenorDays = daysBetween(today, invoice.dueDate);
  const ageDays = daysBetween(invoice.issuedAt, today);

  if (invoice.docType !== 'I') reasons.push('Only invoices can be financed, not credit or debit notes');
  if (invoice.etaStatus !== 'Valid') reasons.push(`ETA status is ${invoice.etaStatus}, not Valid`);
  if (invoice.direction !== 'receivable') reasons.push('Invoice is not a receivable of this SME');
  if (invoice.paidAt) reasons.push('Invoice is already paid');
  if (x.alreadyFinanced) reasons.push('FRA registry shows this invoice is already financed');
  if (x.sme.kycStatus !== 'verified') reasons.push('SME identity checks are not complete');
  const f = x.sme.facility;
  if (!f || f.status !== 'active') reasons.push(f?.status === 'expired' ? 'The annual credit review is overdue: financing is paused until it is done' : 'The SME has no active financing facility');
  else if (f.reviewDueOn && f.reviewDueOn < today) reasons.push('The annual credit review is overdue: financing is paused until it is done');
  const route: CollectionRoute = x.route ?? 'undisclosed';
  if (route === 'buyer_direct' && x.buyer.buyerPortalStatus !== 'registered') reasons.push('The buyer is not registered on the Buyer Portal, so it cannot pay Tadfuq directly');
  if (x.buyer.blocked) reasons.push('Buyer is on the blocked list');
  if (net < policy.minTicketPiastres) reasons.push('Net amount is below the minimum ticket');
  if (tenorDays < policy.minTenorDays) reasons.push(`Due in ${tenorDays} days: below the ${policy.minTenorDays}-day minimum`);
  if (tenorDays > policy.maxTenorDays) reasons.push(`Due in ${tenorDays} days: above the ${policy.maxTenorDays}-day maximum`);
  if (ageDays > policy.maxInvoiceAgeDays) reasons.push(`Issued ${ageDays} days ago: older than ${policy.maxInvoiceAgeDays} days`);
  const worstOverdue = Math.max(0, ...x.buyerHistory.filter((h) => !h.paidAt).map((h) => daysBetween(h.dueDate, today)));
  if (worstOverdue > 60) reasons.push(`Buyer has an unpaid invoice ${worstOverdue} days overdue`);

  const buyer = scoreBuyer(x.buyerHistory, x.buyer, today);
  const seller = scoreSeller(x.sme, x.smeInvoices, today);
  if (seller.monthsOnEta < policy.minSellerMonthsOnEta) {
    reasons.push(`SME has ${seller.monthsOnEta} months on ETA: ${policy.minSellerMonthsOnEta} required`);
  }
  // The seller score from the approved company review (I-Score, bank statements) takes precedence.
  const sellerScore = f?.sellerScore ?? seller.score;

  const combined = Math.round(0.65 * buyer.score + 0.35 * sellerScore);
  const grade = gradeFor(combined);
  const bd = policy.buyerDirect;
  if (grade === 'D' && route !== 'buyer_direct') reasons.push(`Combined risk score ${combined} is below the financing threshold`);

  // Route 1 (buyer pays Tadfuq directly): higher advance, lower margin, grade D allowed.
  const baseAdvance = policy.advanceRateBps[grade];
  const advanceRateBps = route !== 'buyer_direct' ? baseAdvance
    : grade === 'D' ? bd.gradeDAdvanceBps : Math.min(bd.maxAdvanceBps, baseAdvance + bd.advanceUpliftBps);
  const margin = route !== 'buyer_direct' ? policy.riskMarginBps[grade]
    : grade === 'D' ? bd.gradeDMarginBps : Math.max(0, policy.riskMarginBps[grade] - bd.marginDiscountBps);
  const annualRateBps = policy.costOfFundsBps + margin;
  const advance = applyBps(net, advanceRateBps);
  const buyerLimit = grade === 'D' ? policy.buyerLimitPiastres.C : policy.buyerLimitPiastres[grade];
  if ((grade !== 'D' || route === 'buyer_direct') && x.buyerExposurePiastres + advance > buyerLimit) {
    reasons.push('Financing this invoice would exceed the buyer limit');
  }
  if (f?.limitPiastres !== undefined && (x.smeOutstandingPiastres ?? 0) + advance > f.limitPiastres) {
    reasons.push(`Financing this invoice would exceed the SME's credit limit of EGP ${(f.limitPiastres / 100).toLocaleString('en')}`);
  }

  const eligible = reasons.length === 0;
  const discount = eligible ? discountFor(advance, annualRateBps, Math.max(tenorDays, 0)) : 0;
  const fee = eligible ? Math.max(policy.minProcessingFeePiastres, applyBps(advance, policy.processingFeeBps)) : 0;

  return {
    eligible,
    reasons,
    notes: buyer.notes,
    netAmountPiastres: net,
    tenorDays,
    buyerScore: buyer.score,
    sellerScore,
    grade,
    advanceRateBps,
    annualRateBps,
    advancePiastres: eligible ? advance : 0,
    discountPiastres: discount,
    feePiastres: fee,
    inputs: {
      engineVersion: policy.engineVersion,
      combinedScore: combined,
      buyer: { samples: buyer.samples, onTimeRatio: buyer.onTimeRatio, avgDaysLate: buyer.avgDaysLate, iscoreBand: x.buyer.iscoreBand },
      seller: { monthsOnEta: seller.monthsOnEta, creditNoteRatio: seller.creditNoteRatio, activeMonths: seller.activeMonths, iscoreScore: x.sme.iscoreScore,
        fromReview: f?.reviewId, score: sellerScore },
      route,
      facility: f && { limitPiastres: f.limitPiastres, reviewDueOn: f.reviewDueOn, outstandingPiastres: x.smeOutstandingPiastres ?? 0 },
      buyerExposurePiastres: x.buyerExposurePiastres,
      ageDays,
    },
  };
}

export interface SupplierFinanceInput {
  payable: Invoice;                  // the supplier's invoice to the SME, as seen on ETA
  amountPiastres: number;            // what Tadfuq pays the supplier now
  repaymentDate: string;             // when the SME repays Tadfuq
  sme: Sme;
  smeInvoices: Invoice[];
  smePaidPayables: PaymentRecord[];  // how the SME itself has paid its suppliers
  smeExposurePiastres: number;       // supplier finance already outstanding for this SME
  alreadyFinanced: boolean;
  today: string;
  policy: CreditPolicy;
}

/**
 * Supplier finance (reverse factoring): Tadfuq pays the SME's supplier now and
 * the SME repays later, so here the SME is the obligor and is scored as a payer.
 */
export function assessSupplierFinance(x: SupplierFinanceInput) {
  const { payable, policy, today } = x;
  const reasons: string[] = [];
  const tenorDays = daysBetween(today, x.repaymentDate);

  if (payable.docType !== 'I' || payable.direction !== 'payable') reasons.push('Document is not a supplier invoice to this SME');
  if (payable.etaStatus !== 'Valid') reasons.push(`ETA status is ${payable.etaStatus}, not Valid`);
  if (payable.paidAt) reasons.push('Supplier invoice is already paid');
  if (x.alreadyFinanced) reasons.push('FRA registry shows this invoice is already financed');
  if (x.sme.kycStatus !== 'verified') reasons.push('SME identity checks are not complete');
  const f = x.sme.facility;
  if (!f || f.status !== 'active') reasons.push(f?.status === 'expired' ? 'The annual credit review is overdue: financing is paused until it is done' : 'The SME has no active financing facility');
  else if (f.reviewDueOn && f.reviewDueOn < today) reasons.push('The annual credit review is overdue: financing is paused until it is done');
  if (x.amountPiastres > payable.totalPiastres) reasons.push('Amount is larger than the supplier invoice');
  if (tenorDays < policy.minTenorDays || tenorDays > policy.maxTenorDays) {
    reasons.push(`Repayment in ${tenorDays} days is outside ${policy.minTenorDays}–${policy.maxTenorDays} days`);
  }

  const asPayer = scoreBuyer(x.smePaidPayables, {
    id: x.sme.id, taxRegistrationNo: x.sme.taxRegistrationNo, legalName: x.sme.legalName, blocked: false, defaultPaymentTermsDays: 60,
  }, today);
  const seller = scoreSeller(x.sme, x.smeInvoices, today);
  if (seller.monthsOnEta < policy.minSellerMonthsOnEta) {
    reasons.push(`SME has ${seller.monthsOnEta} months on ETA: ${policy.minSellerMonthsOnEta} required`);
  }
  const combined = Math.round(0.5 * asPayer.score + 0.5 * seller.score);
  const grade = gradeFor(combined);
  if (grade === 'D') reasons.push(`SME risk score ${combined} is below the financing threshold`);
  if (grade !== 'D' && x.smeExposurePiastres + x.amountPiastres > policy.buyerLimitPiastres[grade]) {
    reasons.push('Would exceed the SME supplier-finance limit');
  }

  const eligible = reasons.length === 0;
  const annualRateBps = policy.costOfFundsBps + policy.riskMarginBps[grade];
  return {
    eligible, reasons, notes: asPayer.notes, grade, tenorDays, annualRateBps,
    smeScore: combined,
    discountPiastres: eligible ? discountFor(x.amountPiastres, annualRateBps, tenorDays) : 0,
    feePiastres: eligible ? Math.max(policy.minProcessingFeePiastres, applyBps(x.amountPiastres, policy.processingFeeBps)) : 0,
  };
}

const clamp = (n: number) => Math.max(0, Math.min(100, n));
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
