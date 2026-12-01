import type { ForecastClient, ForecastItem, ForecastRequest, ForecastResponse, RecurringOutflow } from '../../adapters/forecast.js';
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
 * Cash-flow manager: turns the SME's open receivables and payables, adjusted
 * for financing and scheduled supplier payments, into a forecast request, calls the Python forecasting service, and links any
 * predicted gap back to invoices Tadfuq could finance.
 */
export class CashflowService {
  constructor(private readonly store: Store, private readonly client: ForecastClient) {}

  buildRequest(sme: Sme, input: CashflowInput, today: string): ForecastRequest {
    const all = this.store.invoices.bySme(sme.id).filter((i) => i.etaStatus === 'Valid');
    const adjustments = all.filter((i) => i.docType !== 'I');
    const open = all.filter((i) => i.docType === 'I' && !i.paidAt);
    const name = (id: string) => this.store.counterparties.get(id)?.taxRegistrationNo ?? id;
    const item = (i: (typeof open)[number], amountPiastres = netAmount(i, adjustments), id = i.id, dueDate = i.dueDate) => ({
      id, counterparty: name(i.counterpartyId), amount: toEgp(amountPiastres), due_date: dueDate,
    });

    // Factored invoices: the advance has been paid out, so only the reserve
    // (net amount minus advance) is still to come when the buyer pays.
    const receivables: ForecastItem[] = [];
    const scheduledInflows: ForecastItem[] = [];
    const disbursed = this.store.factoring.bySme(sme.id).filter((r) => r.kind === 'factoring' && r.status === 'disbursed');
    const advanced = new Map<string, number>();
    for (const r of disbursed) {
      r.assessmentIds.forEach((aId) => {
        const a = this.store.assessments.get(aId);
        if (a) advanced.set(a.invoiceId, a.advancePiastres);
      });
      // The opening balance is taken at the start of today, so a payout made today is still to come.
      if (r.disbursedOn && r.disbursedOn >= today) {
        scheduledInflows.push({ id: `payout:${r.id}`, counterparty: 'TADFUQ', amount: toEgp(r.advancePiastres - r.discountPiastres - r.feePiastres), due_date: r.disbursedOn });
      }
    }
    for (const i of open.filter((x) => x.direction === 'receivable')) {
      const adv = advanced.get(i.id);
      if (adv === undefined) receivables.push(item(i));
      else if (netAmount(i, adjustments) > adv) receivables.push(item(i, netAmount(i, adjustments) - adv, `reserve:${i.id}`));
    }

    // Supplier bills with a payment set up leave on the payment date; financed
    // ones are repaid to Tadfuq (with discount and fee) on the repayment date.
    const payables: ForecastItem[] = [];
    const payments = this.store.supplierPayments.bySme(sme.id).filter((p) => !['failed', 'cancelled'].includes(p.status));
    for (const i of open.filter((x) => x.direction === 'payable')) {
      const net = netAmount(i, adjustments);
      let covered = 0;
      for (const p of payments.filter((x) => x.etaInvoiceUuid === i.etaUuid)) {
        covered += p.amountPiastres;
        if (p.mode === 'supplier_finance' && p.financingRequestId) {
          const fin = this.store.factoring.get(p.financingRequestId);
          const cost = fin ? fin.discountPiastres + fin.feePiastres : 0;
          payables.push(item(i, p.amountPiastres + cost, `repay:${p.id}`, p.repaymentDate ?? i.dueDate));
        } else if (!(p.status === 'submitted' && p.scheduledFor < today)) {
          payables.push(item(i, p.amountPiastres, `pay:${p.id}`, p.scheduledFor));
        }
      }
      if (net > covered) payables.push(item(i, net - covered));
    }

    const history = this.store.invoices.all()
      .filter((i) => i.direction === 'receivable' && i.docType === 'I' && i.etaStatus === 'Valid'
        && open.some((o) => o.direction === 'receivable' && o.counterpartyId === i.counterpartyId))
      .map((i) => ({ counterparty: name(i.counterpartyId), due_date: i.dueDate, paid_date: i.paidAt ?? null }));

    return {
      as_of: today,
      opening_balance: input.openingBalanceEgp,
      horizon_days: input.horizonDays ?? 90,
      min_buffer: input.minBufferEgp,
      receivables,
      payables,
      scheduled_inflows: scheduledInflows,
      history,
      recurring_outflows: input.recurringOutflows ?? [],
    };
  }

  async forecast(sme: Sme, input: CashflowInput, today: string): Promise<ForecastResponse> {
    return this.client.forecast(this.buildRequest(sme, input, today));
  }
}
