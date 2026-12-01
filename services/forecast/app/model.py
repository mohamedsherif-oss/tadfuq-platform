"""Cash-flow forecasting model, v0.2 (v0.2: overdue invoices are never counted as already paid; known inflows such as factoring payouts).

What it does
------------
1. Learns how late each buyer pays, from that buyer's paid invoices on the
   platform (empirical distribution of days late). Buyers with little history
   borrow strength from the pooled distribution of all buyers (shrinkage).
2. Simulates the SME's daily cash balance many times: each open receivable lands
   on its due date plus a delay drawn from its buyer's distribution; payables and
   recurring outflows (salaries, rent) leave on their dates.
3. Reports P10 / P50 / P90 balance bands, the periods where the median balance
   drops below the SME's safety buffer (cash gaps), and which receivables could
   be factored to cover each gap.

Why this design: it is explainable (every number traces back to invoices and
observed payment behaviour), works from day one with little data, and gives a
probability rather than a single guess. Once Tadfuq holds a few thousand
repayment records, the per-buyer delay estimate can be replaced by a trained
model (e.g. gradient boosting on buyer, sector, season and invoice size)
without changing the simulation or the API.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, timedelta

import numpy as np

MODEL_VERSION = "mc-delay-v0.2"
MIN_SAMPLES = 3           # below this, a buyer's own history is blended with the pool
PRIOR_WEIGHT = 5          # how many "pseudo-observations" the pooled prior is worth
DEFAULT_DELAYS = np.array([0, 0, 5, 10, 15, 30, 45])  # used when nobody has history yet
UNPAID_CENSOR_EXTRA = 30  # unpaid overdue invoices count as at least this much later


@dataclass
class Item:
    id: str
    counterparty: str
    amount: float
    due_date: date


@dataclass
class History:
    counterparty: str
    due_date: date
    paid_date: date | None


@dataclass
class Recurring:
    name: str
    amount: float
    day_of_month: int


def observed_delays(history: list[History], as_of: date) -> dict[str, np.ndarray]:
    """Days late per buyer. Unpaid overdue invoices are included as censored
    observations (at least as late as today, plus a margin), so a buyer who is
    sitting on overdue invoices is not mistaken for a punctual one."""
    out: dict[str, list[int]] = {}
    for h in history:
        if h.paid_date is not None:
            out.setdefault(h.counterparty, []).append(max(0, (h.paid_date - h.due_date).days))
        elif h.due_date < as_of:
            out.setdefault(h.counterparty, []).append((as_of - h.due_date).days + UNPAID_CENSOR_EXTRA)
    return {k: np.array(v) for k, v in out.items()}


def delay_sampler(delays: dict[str, np.ndarray], rng: np.random.Generator):
    pooled = np.concatenate(list(delays.values())) if delays else DEFAULT_DELAYS

    def sample(counterparty: str, n: int) -> np.ndarray:
        own = delays.get(counterparty, np.array([], dtype=int))
        if len(own) >= MIN_SAMPLES:
            return rng.choice(own, size=n)
        # Blend: with probability len(own)/(len(own)+PRIOR_WEIGHT) draw from own history.
        w_own = len(own) / (len(own) + PRIOR_WEIGHT)
        from_own = rng.random(n) < w_own
        draws = rng.choice(pooled, size=n)
        if len(own):
            draws[from_own] = rng.choice(own, size=int(from_own.sum()))
        return draws

    return sample


def recurring_dates(r: Recurring, start: date, end: date) -> list[date]:
    out, d = [], start
    while d <= end:
        if d.day == r.day_of_month:
            out.append(d)
        d += timedelta(days=1)
    return out


def forecast(
    as_of: date,
    opening_balance: float,
    horizon_days: int,
    min_buffer: float,
    receivables: list[Item],
    payables: list[Item],
    history: list[History],
    recurring: list[Recurring],
    scheduled_inflows: list[Item] | None = None,
    runs: int = 1000,
    seed: int = 42,
) -> dict:
    rng = np.random.default_rng(seed)
    end = as_of + timedelta(days=horizon_days)
    days = horizon_days + 1
    delays = observed_delays(history, as_of)
    sample = delay_sampler(delays, rng)

    # Deterministic outflows: payables on their due date (or today if already overdue) and recurring costs.
    outflow = np.zeros(days)
    for p in payables:
        idx = max(0, (p.due_date - as_of).days)
        if idx < days:
            outflow[idx] += p.amount
    for r in recurring:
        for d in recurring_dates(r, as_of, end):
            outflow[(d - as_of).days] += r.amount

    # Stochastic inflows: each receivable arrives at due date + sampled delay.
    inflow = np.zeros((runs, days))
    # Known inflows (e.g. a factoring payout) land on their date in every run.
    for known in scheduled_inflows or []:
        idx = max(0, (known.due_date - as_of).days)
        if idx < days:
            inflow[:, idx] += known.amount
    expected_day: dict[str, float] = {}
    for rec in receivables:
        lateness = sample(rec.counterparty, runs)
        # An invoice already overdue has not been paid yet: a draw that says it was
        # paid in the past is replaced by "paid UNPAID_CENSOR_EXTRA days from now".
        overdue = max(0, (as_of - rec.due_date).days)
        if overdue:
            lateness = np.where(lateness <= overdue, overdue + UNPAID_CENSOR_EXTRA, lateness)
        arrival = np.maximum(0, (rec.due_date - as_of).days + lateness)
        expected_day[rec.id] = float(np.median(arrival))
        inside = arrival < days
        np.add.at(inflow, (np.nonzero(inside)[0], arrival[inside]), rec.amount)

    balances = opening_balance + np.cumsum(inflow, axis=1) - np.cumsum(outflow)[None, :]
    p10, p50, p90 = np.percentile(balances, [10, 50, 90], axis=0)
    below = balances < min_buffer

    daily = [
        {"date": (as_of + timedelta(days=i)).isoformat(), "p10": round(float(p10[i]), 2),
         "p50": round(float(p50[i]), 2), "p90": round(float(p90[i]), 2)}
        for i in range(days)
    ]

    gaps = []
    i = 0
    while i < days:
        if p50[i] < min_buffer:
            j = i
            while j + 1 < days and p50[j + 1] < min_buffer:
                j += 1
            lowest = float(p50[i:j + 1].min())
            gaps.append({
                "start": (as_of + timedelta(days=i)).isoformat(),
                "end": (as_of + timedelta(days=j)).isoformat(),
                "lowest_p50": round(lowest, 2),
                "shortfall": round(min_buffer - lowest, 2),
                "probability": round(float(below[:, i:j + 1].any(axis=1).mean()), 3),
            })
            i = j + 1
        else:
            i += 1

    # Candidates: receivables expected to arrive after the gap starts. Factoring
    # them brings the cash forward. Largest first, until the shortfall is covered.
    candidates = []
    for g in gaps:
        start_idx = (date.fromisoformat(g["start"]) - as_of).days
        pool = sorted((r for r in receivables if expected_day[r.id] >= start_idx), key=lambda r: -r.amount)
        covered = 0.0
        for r in pool:
            if covered >= g["shortfall"]:
                break
            candidates.append({"receivable_id": r.id, "amount": r.amount, "covers_gap_starting": g["start"]})
            covered += r.amount

    buyer_delays = [
        {"counterparty": k, "median_days_late": float(np.median(v)), "samples": int(len(v))}
        for k, v in sorted(delays.items())
    ]
    return {"model_version": MODEL_VERSION, "daily": daily, "gaps": gaps,
            "financing_candidates": candidates, "buyer_delays": buyer_delays}
