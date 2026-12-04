import type { ForecastClient, ForecastRequest, ForecastResponse, RecurringOutflow } from '../../adapters/forecast.js';
import type { Sme } from '../../domain/types.js';
import { toEgp } from '../../lib/money.js';
import type { Store } from '../../repositories/store.js';
import { netAmount } from '../credit/scoring.js';
import { balancesAt } from '../financing/balances.js';

export interface CashflowInput {
  openingBalanceEgp: number;          // from the SME's bank feed, or entered by the SME
  minBufferEgp: number;               // the SME's safety cushion
  horizonDays?: number;
  recurringOutflows?: RecurringOutflow[]; // salaries, rent, loan installments
}

/**
 * Cash-flow manager: turns the SME's open receivables and payables into a
 * forecast request, calls the Python forecasting service, and links any
 * predicted gap back to invoices Tadfuq could finance.
 */
export class CashflowService {
  constructor(private readonly store: Store, private readonly client: ForecastClient) {}

  buildRequest(sme: Sme, input: CashflowInput, today: string): ForecastRequest {
    const all = this.store.invoices.bySme(sme.id).filter((i) => i.etaStatus === 'Valid');
    const adjustments = all.filter((i) => i.docType !== 'I');
    const open = all.filter((i) => i.docType === 'I' && !i.paidAt);
    const name = (id: string) => this.store.counterparties.get(id)?.taxRegistrationNo ?? id;

    // A financed invoice has already brought its advance in; only the remainder is still to come.
    const advanced = new Map<string, number>();
    for (const r of this.store.factoring.bySme(sme.id).filter((f) => f.kind === 'factoring' && ['accepted', 'disbursed'].includes(f.status))) {
      for (const aId of r.assessmentIds) {
        const a = this.store.assessments.get(aId);
        if (a) advanced.set(a.invoiceId, (advanced.get(a.invoiceId) ?? 0) + a.advancePiastres);
      }
    }
    // Platform advances. Factoring model: the advance came in, the buyer pays Tadfuq, the remainder comes later.
    // Advance model: the buyer still pays the client, and the client repays Tadfuq on the repayment date.
    const repayments: { id: string; counterparty: string; amount: number; due_date: string }[] = [];
    for (const a of this.store.advances.bySme(sme.id).filter((x) => ['active', 'overdue'].includes(x.status))) {
      const b = balancesAt(a, today);
      if (a.model === 'factoring') {
        const sum = a.invoiceNets.reduce((s, n) => s + n.netPiastres, 0) || 1;
        for (const n of a.invoiceNets) advanced.set(n.invoiceId, (advanced.get(n.invoiceId) ?? 0) + Math.round((b.principalOutstanding * n.netPiastres) / sum));
      } else if (b.settleToday > 0) {
        const due = b.effectiveDue < today ? today : b.effectiveDue;
        repayments.push({ id: a.id, counterparty: 'TADFUQ', amount: toEgp(b.daysPastDue > 0 ? b.settleToday : b.scheduledRepay - b.paid), due_date: due });
      }
    }
    const item = (i: (typeof open)[number]) => ({
      id: i.id, counterparty: name(i.counterpartyId),
      amount: toEgp(Math.max(0, netAmount(i, adjustments) - (advanced.get(i.id) ?? 0))), due_date: i.dueDate,
    });
    const history = this.store.invoices.all()
      .filter((i) => i.direction === 'receivable' && i.docType === 'I' && i.etaStatus === 'Valid'
        && open.some((o) => o.direction === 'receivable' && o.counterpartyId === i.counterpartyId))
      .map((i) => ({ counterparty: name(i.counterpartyId), due_date: i.dueDate, paid_date: i.paidAt ?? null }));

    return {
      as_of: today,
      opening_balance: input.openingBalanceEgp,
      horizon_days: input.horizonDays ?? 90,
      min_buffer: input.minBufferEgp,
      receivables: open.filter((i) => i.direction === 'receivable').map(item),
      payables: [...open.filter((i) => i.direction === 'payable').map(item), ...repayments],
      history,
      recurring_outflows: input.recurringOutflows ?? [],
    };
  }

  async forecast(sme: Sme, input: CashflowInput, today: string): Promise<ForecastResponse> {
    return this.client.forecast(this.buildRequest(sme, input, today));
  }
}
