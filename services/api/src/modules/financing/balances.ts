// Pure money arithmetic for an advance: what has accrued and what is owed on a
// given day. Integer piastres throughout; daily accruals are summed exactly and
// rounded once.

import type { Advance } from '../../domain/platform.js';
import { addDays, daysBetween } from '../../lib/dates.js';

export interface Balances {
  asOf: string;
  paidOut: boolean;
  principalOutstanding: number;
  feeAccrued: number;               // advance model: by the day, from payout (min 1 day), up to the term
  feeOutstanding: number;
  lateInterestAccrued: number;
  lateInterestOutstanding: number;
  lateInterestDays: number;
  lateSince?: string;               // first day of late interest
  dilutionOutstanding: number;      // part of the principal, due early
  dilutionOverdue: number;
  settleToday: number;              // closes the advance today
  scheduledRepay: number;           // advance model: advance + full-term fee; factoring: the advance
  effectiveDue: string;             // repay date, or the acceleration date if earlier
  daysPastDue: number;
  dueToday: number;                 // what must be paid now (overdue, accelerated or diluted)
  paid: number;
}

const paidOf = (a: Advance, upTo?: string) => {
  const ps = upTo ? a.payments.filter((p) => p.at <= upTo) : a.payments;
  return {
    principal: ps.reduce((s, p) => s + p.split.principal + p.split.dilution, 0),
    fee: ps.reduce((s, p) => s + p.split.fee, 0),
    late: ps.reduce((s, p) => s + p.split.lateInterest, 0),
    total: ps.reduce((s, p) => s + p.amountPiastres, 0),
  };
};

export function feeFor(a: Advance, asOf: string): number {
  if (a.model !== 'advance') return 0;
  const paidOutAt = a.payout?.paidOutAt;
  if (!paidOutAt) return 0;
  const days = Math.min(a.termDays, Math.max(1, daysBetween(paidOutAt, asOf)));
  return Math.round((a.advancePiastres * a.monthlyFeeBps * days) / (10_000 * 30));
}

export function effectiveDue(a: Advance): string {
  const acc = a.accelerated?.at.slice(0, 10);
  return acc && acc < a.repayDate ? acc : a.repayDate;
}

export function balancesAt(a: Advance, asOf: string): Balances {
  const paidOut = Boolean(a.payout?.paidOutAt);
  const due = effectiveDue(a);
  const p = paidOf(a, asOf);
  const principalOutstanding = paidOut ? Math.max(0, a.advancePiastres - p.principal) : 0;
  // Once due, the fee stops at what had accrued by then (full term, or less if accelerated).
  const feeAccrued = feeFor(a, asOf < due ? asOf : due);
  const feeOutstanding = Math.max(0, feeAccrued - p.fee);

  // Late interest: each day after the due date, on what was still owed that day.
  let lateFloat = 0, lateDays = 0;
  if (paidOut && asOf > due && a.lateInterestRateMonthlyBps > 0) {
    const feeAtDue = feeFor(a, due);
    for (let d = addDays(due, 1); d <= asOf; d = addDays(d, 1)) {
      const before = paidOf(a, addDays(d, -1));
      const base = Math.max(0, a.advancePiastres - before.principal) + Math.max(0, feeAtDue - before.fee);
      if (base <= 0) break;
      lateFloat += (base * a.lateInterestRateMonthlyBps) / (10_000 * 30);
      lateDays++;
    }
  }
  const lateInterestAccrued = Math.round(lateFloat);
  const lateInterestOutstanding = Math.max(0, lateInterestAccrued - p.late);

  const dilutionOutstanding = a.dilutions.filter((x) => x.status === 'to_repay' || x.status === 'overdue').reduce((s, x) => s + (x.amountPiastres - x.paidPiastres), 0);
  const dilutionOverdue = a.dilutions.filter((x) => (x.status === 'to_repay' || x.status === 'overdue') && x.dueDate < asOf).reduce((s, x) => s + (x.amountPiastres - x.paidPiastres), 0);

  const settleToday = principalOutstanding + feeOutstanding + lateInterestOutstanding;
  const daysPastDue = paidOut && settleToday > 0 && asOf > due ? daysBetween(due, asOf) : 0;
  const dueToday = daysPastDue > 0 || (a.accelerated && paidOut) ? settleToday : dilutionOutstanding;
  return {
    asOf, paidOut, principalOutstanding, feeAccrued, feeOutstanding, lateInterestAccrued, lateInterestOutstanding,
    lateInterestDays: lateDays, lateSince: lateDays ? addDays(due, 1) : undefined,
    dilutionOutstanding, dilutionOverdue, settleToday,
    scheduledRepay: a.model === 'advance' ? a.advancePiastres + Math.round((a.advancePiastres * a.monthlyFeeBps * a.termDays) / (10_000 * 30)) : a.advancePiastres,
    effectiveDue: due, daysPastDue, dueToday, paid: p.total,
  };
}

/** Splits a payment: dilution claims first, then late interest, then the fee, then the advance. */
export function allocate(a: Advance, amount: number, asOf: string) {
  const b = balancesAt(a, asOf);
  let left = amount;
  const take = (cap: number) => { const x = Math.min(left, Math.max(0, cap)); left -= x; return x; };
  const dilution = take(Math.min(b.dilutionOutstanding, b.principalOutstanding));
  const lateInterest = take(b.lateInterestOutstanding);
  const fee = take(b.feeOutstanding);
  const principal = take(b.principalOutstanding - dilution);
  return { split: { dilution, lateInterest, fee, principal }, overpaid: left, balances: b };
}
