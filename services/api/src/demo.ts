import type { BankFeed } from './adapters/bank-feed.js';
import { MockBankFeed } from './adapters/bank-feed.js';
import type { EtaClient } from './adapters/eta.js';
import { MockEtaClient } from './adapters/eta.js';
import type { Sme } from './domain/types.js';
import { demoData } from './fixtures.js';
import { toPiastres } from './lib/money.js';

/**
 * Demo mode only (mock ETA + mock bank feed, never production): when a company
 * registers through the portal, give its mock ETA account and bank account a
 * year of realistic history under its own name, so onboarding → forecast →
 * financing can be shown end to end with any company the presenter types in.
 */
export class DemoProvisioner {
  constructor(private readonly eta: EtaClient, private readonly bank: BankFeed, private readonly today: () => string) {}

  static enabled(eta: EtaClient, bank: BankFeed) {
    return eta instanceof MockEtaClient && bank instanceof MockBankFeed;
  }

  provision(sme: Sme) {
    if (!(this.eta instanceof MockEtaClient) || !(this.bank instanceof MockBankFeed)) return;
    const { docs, payments } = demoData(this.today(), sme);
    this.eta.addDocuments(docs);
    if (sme.payoutIban) {
      this.bank.setAccount(sme.payoutIban, toPiastres(150_000), payments.map((p) => ({
        valueDate: p.paidAt, amountPiastres: toPiastres(p.total), payerName: p.payerName, reference: `Payment ${p.internalId}`,
      })));
    }
  }
}
