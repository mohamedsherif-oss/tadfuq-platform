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

  async buildRequest(sme: Sme, input: CashflowInput, today: string): Promise<ForecastRequest> {
    const all = (await this.store.invoices.bySme(sme.id)).filter((i) => i.etaStatus === 'Valid');
    const adjustments = all.filter((i) => i.docType !== 'I');
    const open = all.filter((i) => i.docType === 'I' && !i.paidAt);
    const cpIds = [...new Set(open.map((i) => i.counterpartyId))];
    const cps = new Map((await Promise.all(cpIds.map((id) => this.store.counterparties.get(id))))
      .filter((c) => c !== undefined).map((c) => [c.id, c.taxRegistrationNo]));
    const name = (id: string) => cps.get(id) ?? id;

    const item = (i: (typeof open)[number]) => ({
      id: i.id, counterparty: name(i.counterpartyId), amount: toEgp(netAmount(i, adjustments)), due_date: i.dueDate,
    });
    const buyerIds = [...new Set(open.filter((o) => o.direction === 'receivable').map((o) => o.counterpartyId))];
    const history = (await Promise.all(buyerIds.map((id) => this.store.invoices.byCounterparty(id)))).flat()
      .filter((i) => i.direction === 'receivable' && i.docType === 'I' && i.etaStatus === 'Valid')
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
    return this.client.forecast(await this.buildRequest(sme, input, today));
  }
}
