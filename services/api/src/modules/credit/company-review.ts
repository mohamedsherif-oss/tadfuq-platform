// Company credit review, v0.2: the SME as a whole, at onboarding and every 12
// months. Pure functions: the service gathers the data (ETA invoices, I-Score
// report, bank statements) and stores the result with its inputs, so every
// decision can be explained to the head of credit, the FRA or a bank.

import type { BureauResult } from '../../adapters/bureau.js';
import type { CreditPolicy, Grade, OnboardingPolicy } from '../../config/index.js';
import type { Invoice, Sme } from '../../domain/types.js';
import type { StatementAnalysis } from '../../lib/bank-statement.js';
import { daysBetween, monthsBetween } from '../../lib/dates.js';
import { gradeFor } from './scoring.js';

export interface CompanyReviewInput {
  sme: Sme;
  invoices: Invoice[];               // the SME's own invoices from the ETA
  bureau?: BureauResult;
  bank?: StatementAnalysis;          // from CSV statements
  pdfStatements: number;             // statements the officer reads by hand
  ownersPep: boolean;
  payoutVerified: boolean;
  today: string;
  credit: CreditPolicy;
  onboarding: OnboardingPolicy;
}

export interface CompanyReviewResult {
  sellerScore: number;
  sellerGrade: Grade;
  breakdown: Record<string, number>;
  turnover12mPiastres: number;
  ruleLimitPiastres: number;
  hardStops: string[];
  flags: string[];
  recommendation: 'approve' | 'decline';
  inputs: Record<string, unknown>;
}

export function reviewCompany(x: CompanyReviewInput): CompanyReviewResult {
  const { today, credit, onboarding: ob } = x;
  const rp = credit.review;
  const hardStops: string[] = [];
  const flags: string[] = [];
  const breakdown: Record<string, number> = {};

  // ETA: turnover, history, dilution, steadiness ---------------------------------------
  const lastYear = x.invoices.filter((i) => i.direction === 'receivable' && i.etaStatus === 'Valid' && daysBetween(i.issuedAt, today) <= 365);
  const total = (t: Invoice['docType']) => lastYear.filter((i) => i.docType === t).reduce((a, i) => a + i.totalPiastres, 0);
  const invoiced = total('I');
  const turnover = Math.max(0, invoiced + total('D') - total('C'));
  const creditNoteRatio = invoiced ? total('C') / invoiced : 0;
  const monthsOnEta = x.sme.etaOnboardedOn ? monthsBetween(x.sme.etaOnboardedOn, today) : 0;
  const activeMonths = Math.min(6, new Set(lastYear.filter((i) => daysBetween(i.issuedAt, today) <= 183).map((i) => i.issuedAt.slice(0, 7))).size);
  breakdown.etaHistory = round1(20 * Math.min(1, monthsOnEta / 24));
  breakdown.creditNotes = round1(15 * Math.max(0, 1 - creditNoteRatio / 0.2));
  breakdown.activity = round1(15 * (activeMonths / 6));
  if (monthsOnEta < ob.minMonthsHistory) hardStops.push(`Only ${monthsOnEta} months on the ETA: ${ob.minMonthsHistory} required`);
  if (turnover < ob.minTurnover12mPiastres) hardStops.push(`12-month turnover EGP ${egp(turnover)} is below EGP ${egp(ob.minTurnover12mPiastres)}`);
  if (creditNoteRatio > 0.15) flags.push(`Credit notes are ${pct(creditNoteRatio)} of invoicing: check for disputes`);

  // Bureau (I-Score) --------------------------------------------------------------------
  const b = x.bureau;
  if (!b || !b.found) {
    breakdown.bureau = 10;
    flags.push(b ? 'No I-Score file (thin file): rely on ETA and bank data' : 'I-Score report not available');
  } else {
    const s = b.score ?? 0;
    breakdown.bureau = (s >= 700 ? 25 : s >= 640 ? 20 : s >= 580 ? 14 : 6) - (b.summary.overdueAccounts > 0 ? 8 : 0);
    if (b.summary.writtenOff) hardStops.push('I-Score shows a written-off account or legal action');
    if (b.summary.worstDaysPastDue > rp.maxWorstDaysPastDue) hardStops.push(`I-Score shows ${b.summary.worstDaysPastDue} days past due (limit ${rp.maxWorstDaysPastDue})`);
    if (b.summary.returnedCheques12m >= rp.maxReturnedCheques12m) hardStops.push(`I-Score shows ${b.summary.returnedCheques12m} returned cheques in 12 months`);
    else if (b.summary.returnedCheques12m > 0) flags.push(`${b.summary.returnedCheques12m} returned cheque(s) at the bureau`);
    if (b.summary.overdueAccounts > 0) flags.push(`${b.summary.overdueAccounts} account(s) currently overdue at the bureau`);
    if (b.summary.inquiries6m >= 5) flags.push(`${b.summary.inquiries6m} credit inquiries in 6 months: the company may be shopping for credit`);
  }

  // Bank statements ----------------------------------------------------------------------
  const bank = x.bank;
  let coverage: number | undefined;
  if (!bank) {
    breakdown.bank = 8;
    flags.push(x.pdfStatements ? `${x.pdfStatements} PDF statement(s) to read by hand: no machine-readable statement` : 'No bank statements on file');
  } else {
    coverage = turnover ? (bank.avgMonthlyInflowPiastres * 12) / turnover : 0;
    const returned = bank.returnedCheques;
    breakdown.bank = (returned === 0 ? 10 : returned < rp.maxReturnedCheques12m ? 4 : 0)
      + (coverage >= 0.7 ? 10 : coverage >= rp.minBankInflowCoverageBps / 10_000 ? 5 : 0)
      + (bank.avgMonthEndBalancePiastres !== undefined && bank.avgMonthEndBalancePiastres >= bank.avgMonthlyInflowPiastres * 0.1 ? 5 : 0);
    if (returned >= rp.maxReturnedCheques12m) hardStops.push(`${returned} returned cheques on the bank statements`);
    else if (returned > 0) flags.push(`${returned} returned cheque(s) on the bank statements`);
    if (coverage < rp.minBankInflowCoverageBps / 10_000) flags.push(`Bank inflows are ${pct(coverage)} of ETA turnover: sales may be collected elsewhere`);
    if (bank.monthsCovered < rp.minStatementMonths) flags.push(`Statements cover ${bank.monthsCovered} month(s): ${rp.minStatementMonths} expected`);
    if (bank.monthsWithNegativeBalance > 0) flags.push(`Overdrawn in ${bank.monthsWithNegativeBalance} month(s)`);
  }

  if (x.ownersPep) flags.push('A politically exposed person is among the owners or controllers: enhanced due diligence');
  if (!x.payoutVerified) flags.push('The payout account test transfer is not confirmed yet');

  const sellerScore = Math.max(0, Math.min(100, Math.round(Object.values(breakdown).reduce((a, v) => a + v, 0))));
  const sellerGrade = gradeFor(sellerScore);
  if (sellerGrade === 'D') hardStops.push(`Company score ${sellerScore} is below the financing threshold`);

  const ruleLimit = Math.min(ob.maxLimitPiastres,
    Math.floor((turnover * ob.limitShareBps) / 10_000 / ob.limitRoundingPiastres) * ob.limitRoundingPiastres);

  return {
    sellerScore, sellerGrade, breakdown, turnover12mPiastres: turnover, ruleLimitPiastres: ruleLimit,
    hardStops, flags, recommendation: hardStops.length ? 'decline' : 'approve',
    inputs: {
      policyVersion: credit.engineVersion,
      eta: { turnover12mPiastres: turnover, invoicedPiastres: invoiced, creditNoteRatio: round4(creditNoteRatio), monthsOnEta, activeMonths, invoices12m: lastYear.length },
      bureau: b && { provider: b.provider, providerRef: b.providerRef, found: b.found, score: b.score, band: b.band, ...b.summary },
      bank: bank && { ...bank, inflowCoverage: coverage === undefined ? undefined : round4(coverage) },
      pdfStatements: x.pdfStatements,
      ownersPep: x.ownersPep,
      payoutVerified: x.payoutVerified,
    },
  };
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
const pct = (r: number) => `${Math.round(r * 100)}%`;
const egp = (p: number) => (p / 100).toLocaleString('en');
