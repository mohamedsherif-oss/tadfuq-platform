import { MockBankFeed } from './adapters/bank-feed.js';
import { MockEtaClient } from './adapters/eta.js';
import type { Deps } from './app.js';
import { DEMO, demoData } from './fixtures.js';
import { addDays } from './lib/dates.js';
import { makeEgyptianIban } from './lib/iban.js';
import { toPiastres } from './lib/money.js';
import { InvoiceService } from './modules/invoices/invoice-service.js';

/**
 * Development only: loads a fictional SME into the mock ETA and the in-memory
 * store, pulls its documents and records past payments (which in production
 * come from bank reconciliation, not from the ETA).
 */
export async function seedDemo(deps: Deps): Promise<{ smeId: string }> {
  if (!(deps.eta instanceof MockEtaClient)) throw new Error('Demo seed needs the mock ETA client');
  const today = deps.today();
  const { docs, payments } = demoData(today);
  deps.eta.setDocuments(docs);

  const smeId = deps.store.newId();
  const sme = deps.store.smes.put({
    id: smeId, ...DEMO.sme, etaOnboardedOn: addDays(today, -900), iscoreScore: 650, kycStatus: 'verified',
    payoutIban: makeEgyptianIban('0019000500000000263180002'),
    etaCredentials: { clientId: 'demo', clientSecret: 'demo' }, createdAt: new Date().toISOString(),
  });
  if (deps.bankFeed instanceof MockBankFeed) {
    deps.bankFeed.setAccount(sme.payoutIban!, toPiastres(150_000), payments.map((p) => ({
      valueDate: p.paidAt, amountPiastres: toPiastres(p.total), payerName: p.payerName, reference: `Payment ${p.internalId}`,
    })));
  }
  for (const b of Object.values(DEMO.buyers)) {
    deps.store.counterparties.put({ id: deps.store.newId(), ...b, blocked: false, defaultPaymentTermsDays: 60 });
  }

  const invoices = new InvoiceService(deps.store, deps.eta);
  await invoices.syncFromEta(sme, { from: addDays(today, -400), to: today }, 'seed');
  for (const p of payments) {
    const inv = deps.store.invoices.bySme(smeId).find((i) => i.internalId === p.internalId);
    if (inv) invoices.markPaid(inv.id, p.paidAt, 'seed');
  }
  return { smeId };
}
