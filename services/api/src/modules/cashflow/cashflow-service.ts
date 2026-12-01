import type { ForecastClient, ForecastRequest, ForecastResponse, RecurringOutflow } from '../../adapters/forecast.js';
import type { Sme } from '../../domain/types.js';
import { toEgp } from '../../lib/money.js';
import type { Store } from '../../repositories/store.js';
import { netAmount } from '../credit/scoring.js';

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
      payables: open.filter((i) => i.direction === 'payable').map(item),
      history,
      recurring_outflows: input.recurringOutflows ?? [],
    };
  }

  async forecast(sme: Sme, input: CashflowInput, today: string): Promise<ForecastResponse> {
    return this.client.forecast(this.buildRequest(sme, input, today));
  }
}
