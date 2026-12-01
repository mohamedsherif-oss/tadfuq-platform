import { MockEtaClient } from './adapters/eta.js';
import type { Deps } from './app.js';
import { DEMO, demoData } from './fixtures.js';
import { addDays } from './lib/dates.js';
import { makeEgyptianIban } from './lib/iban.js';
import { InvoiceService } from './modules/invoices/invoice-service.js';

/**
 * Development only: loads a fictional SME into the mock ETA and the in-memory
 * store, pulls its documents and records past payments (which in production
 * come from bank reconciliation, not from the ETA).
 */
export async function seedDemo(deps: Deps, opts: { withSupplier?: boolean } = {}): Promise<{ smeId: string }> {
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
  for (const b of Object.values(DEMO.buyers)) {
    deps.store.counterparties.put({ id: deps.store.newId(), ...b, blocked: false, defaultPaymentTermsDays: 60 });
  }

  const invoices = new InvoiceService(deps.store, deps.eta);
  await invoices.syncFromEta(sme, { from: addDays(today, -400), to: today }, 'seed');
  for (const p of payments) {
    const inv = deps.store.invoices.bySme(smeId).find((i) => i.internalId === p.internalId);
    if (inv) invoices.markPaid(inv.id, p.paidAt, 'seed');
  }

  // Demo deployments: the supplier's bank account is already on file, so "Pay suppliers" works straight away.
  if (opts.withSupplier) {
    const cp = deps.store.counterparties.byTaxNo(DEMO.supplier.taxRegistrationNo)!;
    deps.store.suppliers.put({
      id: deps.store.newId(), smeId, counterpartyId: cp.id, iban: makeEgyptianIban('0003000100000000123456789'),
      accountName: 'Packaging Supplies', verification: 'verified', screening: 'clear', createdAt: new Date().toISOString(),
    });
  }
  return { smeId };
}

/** Wipes the in-memory demo data (store and mock adapters) and loads the demo SME again. */
export async function resetDemo(deps: Deps): Promise<void> {
  for (const part of [deps.store, deps.registry, deps.loanCore, deps.payments] as unknown[]) {
    const r = (part as { reset?: () => void }).reset;
    if (typeof r !== 'function') throw new Error('Demo reset needs the in-memory store and mock adapters');
    r.call(part);
  }
  await seedDemo(deps, { withSupplier: true });
}
