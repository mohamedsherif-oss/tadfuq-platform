import type { EtaClient, EtaDocumentSummary } from '../../adapters/eta.js';
import type { Counterparty, Invoice, PaymentRecord, Sme } from '../../domain/types.js';
import { addDays } from '../../lib/dates.js';
import { unprocessable } from '../../lib/errors.js';
import { toPiastres } from '../../lib/money.js';
import type { Store } from '../../repositories/store.js';

const DEFAULT_TERMS_DAYS = 60;

export interface SyncResult { fetched: number; created: number; updated: number; skipped: number }

/** Invoice & data hub: pulls e-invoices from the ETA and keeps one clean record per document. */
export class InvoiceService {
  constructor(private readonly store: Store, private readonly eta: EtaClient) {}

  async syncFromEta(sme: Sme, range: { from: string; to: string }, actor: string): Promise<SyncResult> {
    if (!sme.etaCredentials) throw unprocessable('SME has not connected its ETA account');
    const docs = await this.eta.listDocuments(sme.etaCredentials, range);
    const result: SyncResult = { fetched: docs.length, created: 0, updated: 0, skipped: 0 };

    for (const doc of docs) {
      const direction = doc.issuerId === sme.taxRegistrationNo ? 'receivable'
        : doc.receiverId === sme.taxRegistrationNo ? 'payable' : undefined;
      if (!direction) { result.skipped++; continue; }   // not this SME's document

      const cp = this.upsertCounterparty(
        direction === 'receivable' ? doc.receiverId : doc.issuerId,
        direction === 'receivable' ? doc.receiverName : doc.issuerName,
      );
      const existing = this.store.invoices.byEtaUuid(doc.uuid);
      const record = this.toInvoice(doc, sme.id, direction, cp, existing);
      this.store.invoices.put(record);
      if (existing) result.updated++; else result.created++;
    }

    this.store.audit.append({ actor, action: 'invoices.synced', entity: 'sme', entityId: sme.id, details: { ...range, ...result } });
    return result;
  }

  private toInvoice(doc: EtaDocumentSummary, smeId: string, direction: Invoice['direction'], cp: Counterparty, existing?: Invoice): Invoice {
    const issuedDay = doc.dateTimeIssued.slice(0, 10);
    const terms = doc.paymentTermsDays;
    return {
      id: existing?.id ?? this.store.newId(),
      smeId,
      etaUuid: doc.uuid,
      internalId: doc.internalId,
      docType: doc.typeName,
      etaStatus: doc.status,
      direction,
      counterpartyId: cp.id,
      issuedAt: doc.dateTimeIssued,
      dueDate: existing?.dueDateSource === 'manual' ? existing.dueDate
        : addDays(issuedDay, terms ?? cp.defaultPaymentTermsDays),
      dueDateSource: existing?.dueDateSource === 'manual' ? 'manual'
        : terms !== undefined ? 'eta_payment_terms' : 'buyer_default_terms',
      totalPiastres: toPiastres(doc.total),
      referencesUuid: doc.referencesUuid,
      paidAt: existing?.paidAt,
    };
  }

  private upsertCounterparty(taxNo: string, name: string): Counterparty {
    const found = this.store.counterparties.byTaxNo(taxNo);
    if (found) return found;
    return this.store.counterparties.put({
      id: this.store.newId(), taxRegistrationNo: taxNo, legalName: name, blocked: false,
      defaultPaymentTermsDays: DEFAULT_TERMS_DAYS,
    });
  }

  /** Records a payment (from bank reconciliation in production). */
  markPaid(invoiceId: string, paidAt: string, actor: string): Invoice {
    const inv = this.store.invoices.get(invoiceId);
    if (!inv) throw unprocessable('Unknown invoice');
    inv.paidAt = paidAt;
    this.store.invoices.put(inv);
    this.store.audit.append({ actor, action: 'invoice.paid', entity: 'invoice', entityId: inv.id, details: { paidAt } });
    return inv;
  }

  /** Every buyer's payment record across ALL SMEs on the platform: the network effect. */
  buyerHistory(counterpartyId: string): PaymentRecord[] {
    return this.store.invoices.all()
      .filter((i) => i.counterpartyId === counterpartyId && i.direction === 'receivable' && i.docType === 'I' && i.etaStatus === 'Valid')
      .map((i) => ({ counterpartyId, dueDate: i.dueDate, paidAt: i.paidAt, totalPiastres: i.totalPiastres }));
  }
}
