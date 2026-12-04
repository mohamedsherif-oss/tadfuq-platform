import type { BankFeed } from './adapters/bank-feed.js';
import { MockBankFeed } from './adapters/bank-feed.js';
import type { EtaClient } from './adapters/eta.js';
import { MockEtaClient } from './adapters/eta.js';
import type { FactoringRegistry } from './adapters/fra-registry.js';
import { InMemoryFactoringRegistry } from './adapters/fra-registry.js';
import type { Sme } from './domain/types.js';
import { demoData, REGISTRY_ELSEWHERE, REGISTRY_MISSING, type DemoPayment } from './fixtures.js';
import { toPiastres } from './lib/money.js';

/**
 * Demo mode only (mock ETA + mock bank feed, never production): a company that
 * links its tax number gets a year of fictional ETA invoices under its own name,
 * and its bank account gets the matching incoming payments, so applying,
 * forecasting and financing can be shown end to end with any name.
 *
 * Special tax numbers show the reasons a link fails:
 *   900000001 not registered on the ETA · 900000002 below EGP 5m a year · 900000003 less than 6 months
 */
export class DemoProvisioner {
  private payments = new Map<string, DemoPayment[]>();
  constructor(private readonly eta: EtaClient, private readonly bank: BankFeed, private readonly today: () => string, private readonly registry?: FactoringRegistry) {}

  static enabled(eta: EtaClient, bank: BankFeed) {
    return eta instanceof MockEtaClient && bank instanceof MockBankFeed;
  }

  /** Fictional ETA history for a tax number (idempotent). */
  provisionTaxpayer(taxNo: string, legalName: string) {
    if (!(this.eta instanceof MockEtaClient) || this.payments.has(taxNo) || taxNo === '900000001') return;
    let { docs, payments } = demoData(this.today(), { taxRegistrationNo: taxNo, legalName });
    if (taxNo === '900000002') docs = docs.map((d) => ({ ...d, total: Math.round(d.total * 0.3) }));
    if (taxNo === '900000003') docs = docs.filter((d) => d.dateTimeIssued.slice(0, 10) >= new Date(Date.parse(this.today()) - 120 * 86_400_000).toISOString().slice(0, 10));
    this.eta.addDocuments(docs);
    this.payments.set(taxNo, payments);
    if (this.registry instanceof InMemoryFactoringRegistry) {
      const uuid = (id: string) => docs.find((d) => d.internalId === id && d.issuerId === taxNo)?.uuid;
      const e = uuid(REGISTRY_ELSEWHERE), m = uuid(REGISTRY_MISSING);
      if (e) this.registry.markFinancedElsewhere(e);
      if (m) this.registry.markNotRegistered(m);
    }
  }

  /** The company's bank account shows a balance and the buyers' past payments. */
  attachBank(sme: Sme) {
    if (!(this.bank instanceof MockBankFeed) || !sme.payoutIban) return;
    this.bank.setAccount(sme.payoutIban, toPiastres(150_000), (this.payments.get(sme.taxRegistrationNo) ?? []).map((p) => ({
      valueDate: p.paidAt, amountPiastres: toPiastres(p.total), payerName: p.payerName, reference: `Payment ${p.internalId}`,
    })));
  }

  /** Earlier API: provision and attach in one call. */
  provision(sme: Sme) {
    this.provisionTaxpayer(sme.taxRegistrationNo, sme.legalName);
    this.attachBank(sme);
  }
}
