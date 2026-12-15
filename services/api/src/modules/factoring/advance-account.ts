// The money position of one advance, computed from its ledger. Pure functions.
//
// What the SME owes Tadfuq on an advance is the advance itself (the discount
// and fee were taken at payout) plus any late interest. Repayments pay late
// interest first, then the advance. Anything received beyond that (typically a
// buyer paying the full invoice to Tadfuq) is a rebate owed back to the SME.
// A credit note on a financed invoice (dilution) makes that part of the advance
// due within 5 business days instead of at maturity.

import type { FactoringRequest, LedgerEntry } from '../../domain/types.js';
import { addBusinessDays, daysBetween } from '../../lib/dates.js';

export interface AdvancePosition {
  advancePiastres: number;
  principalRepaidPiastres: number;
  principalOutstandingPiastres: number;
  lateInterestAccruedPiastres: number;
  interestOutstandingPiastres: number;
  writtenOffPiastres: number;
  recoveredPiastres: number;
  dilutionPiastres: number;
  rebatesPaidPiastres: number;
  /** Received and not applied (surplus); owed back to the SME, less what was already rebated. */
  rebateDuePiastres: number;
  totalDuePiastres: number;
}

const total = (ledger: LedgerEntry[], kind: LedgerEntry['kind']) => ledger.filter((e) => e.kind === kind).reduce((a, e) => a + e.amountPiastres, 0);

/** `receivedPiastres`: everything matched to this advance from the collection account. */
export function position(req: FactoringRequest, ledger: LedgerEntry[], receivedPiastres: number): AdvancePosition {
  const advance = total(ledger, 'advance') || (['disbursed', 'settled', 'defaulted', 'written_off'].includes(req.status) ? req.advancePiastres : 0);
  const principalRepaid = total(ledger, 'repayment_principal');
  const writtenOff = total(ledger, 'write_off');
  const accrued = total(ledger, 'late_interest');
  const interestRepaid = total(ledger, 'repayment_interest');
  const recovered = total(ledger, 'recovery');
  const rebates = total(ledger, 'rebate');
  const applied = principalRepaid + interestRepaid + recovered;
  const principalOutstanding = Math.max(0, advance - principalRepaid - writtenOff);
  const interestOutstanding = Math.max(0, accrued - interestRepaid);
  return {
    advancePiastres: advance,
    principalRepaidPiastres: principalRepaid,
    principalOutstandingPiastres: principalOutstanding,
    lateInterestAccruedPiastres: accrued,
    interestOutstandingPiastres: interestOutstanding,
    writtenOffPiastres: writtenOff,
    recoveredPiastres: recovered,
    dilutionPiastres: total(ledger, 'dilution'),
    rebatesPaidPiastres: rebates,
    rebateDuePiastres: Math.max(0, receivedPiastres - applied - rebates),
    totalDuePiastres: principalOutstanding + interestOutstanding,
  };
}

/** Splits money received: late interest first, then the advance, the rest is surplus. */
export function allocate(amount: number, p: AdvancePosition) {
  const interest = Math.min(amount, p.interestOutstandingPiastres);
  const principal = Math.min(amount - interest, p.principalOutstandingPiastres);
  return { interest, principal, surplus: amount - interest - principal };
}

export interface PastDue {
  days: number;
  since?: string;
  /** The amount late interest runs on today. */
  basePiastres: number;
  cause?: 'maturity' | 'dilution';
}

/** How late an advance is on `today`, from its due date and any unpaid dilution. */
export function pastDue(req: FactoringRequest, ledger: LedgerEntry[], p: AdvancePosition, today: string, dilutionBusinessDays: number): PastDue {
  if (p.principalOutstandingPiastres <= 0) return { days: 0, basePiastres: 0 };
  if (req.dueDate && req.dueDate < today) {
    return { days: daysBetween(req.dueDate, today), since: req.dueDate, basePiastres: p.principalOutstandingPiastres, cause: 'maturity' };
  }
  // Dilution: each credit note's amount must be repaid within N business days.
  let owedSoFar = 0;
  for (const d of ledger.filter((e) => e.kind === 'dilution').sort((a, b) => a.valueDate.localeCompare(b.valueDate))) {
    owedSoFar += d.amountPiastres;
    const deadline = addBusinessDays(d.valueDate, dilutionBusinessDays);
    const unpaid = Math.min(p.principalOutstandingPiastres, owedSoFar - p.principalRepaidPiastres);
    if (deadline < today && unpaid > 0) {
      return { days: daysBetween(deadline, today), since: deadline, basePiastres: unpaid, cause: 'dilution' };
    }
  }
  return { days: 0, basePiastres: 0 };
}

/** One day of late interest at a monthly rate (30-day month), rounded to the piastre. */
export const dailyLateInterest = (basePiastres: number, monthlyBps: number) => Math.round((basePiastres * monthlyBps) / 10_000 / 30);
