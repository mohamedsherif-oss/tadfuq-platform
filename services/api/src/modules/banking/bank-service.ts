import type { BankFeed } from '../../adapters/bank-feed.js';
import type { Sme } from '../../domain/types.js';
import { toEgp } from '../../lib/money.js';
import { unprocessable } from '../../lib/errors.js';
import type { Store } from '../../repositories/store.js';
import type { InvoiceService } from '../invoices/invoice-service.js';

export interface ReconcileResult { credits: number; matched: number; unmatched: number }

/** Reads the SME's own bank account: balance for the forecast, incoming payments to mark invoices paid. */
export class BankService {
  constructor(private readonly store: Store, private readonly feed: BankFeed, private readonly invoices: InvoiceService) {}

  async balance(sme: Sme) {
    if (!sme.payoutIban) return undefined;
    const b = await this.feed.balance(sme.payoutIban);
    return b && { balance: toEgp(b.balancePiastres), asOf: b.asOf, iban: sme.payoutIban };
  }

  /** Matches each incoming payment to an open receivable by invoice number and amount. */
  async reconcile(sme: Sme, range: { from: string; to: string }, actor: string): Promise<ReconcileResult> {
    if (!sme.payoutIban) throw unprocessable('Add the company bank account first');
    const credits = await this.feed.credits(sme.payoutIban, range);
    const open = this.store.invoices.bySme(sme.id, 'receivable').filter((i) => i.docType === 'I' && !i.paidAt);
    let matched = 0;
    for (const c of credits) {
      const inv = open.find((i) => i.internalId && c.reference.includes(i.internalId)
        && Math.abs(i.totalPiastres - c.amountPiastres) <= 100);
      if (!inv) continue;
      this.invoices.markPaid(inv.id, c.valueDate, actor);
      open.splice(open.indexOf(inv), 1);
      matched++;
    }
    const result = { credits: credits.length, matched, unmatched: credits.length - matched };
    this.store.audit.append({ actor, action: 'bank.reconciled', entity: 'sme', entityId: sme.id, details: { ...range, ...result } });
    return result;
  }
}
