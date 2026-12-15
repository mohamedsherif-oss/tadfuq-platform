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
export async function seedDemo(deps: Deps): Promise<{ smeId: string }> {
  if (!(deps.eta instanceof MockEtaClient)) throw new Error('Demo seed needs the mock ETA client');
  const today = deps.today();
  const { docs, payments } = demoData(today);
  deps.eta.setDocuments(docs);

  const existing = await deps.store.smes.byTaxNo(DEMO.sme.taxRegistrationNo);
  if (existing) return { smeId: existing.id };   // already seeded (PostgreSQL keeps data between runs)

  const smeId = deps.store.newId();
  const sme = await deps.store.smes.put({
    id: smeId, ...DEMO.sme, status: 'active', facility: { status: 'active', limitPiastres: 5_000_000 * 100, reviewDueOn: '2027-12-01' }, etaOnboardedOn: addDays(today, -900), iscoreScore: 650, kycStatus: 'verified',
    payoutIban: makeEgyptianIban('0019000500000000263180002'),
    etaCredentials: { clientId: 'demo', clientSecret: 'demo' }, createdAt: new Date().toISOString(),
  });
  for (const b of Object.values(DEMO.buyers)) {
    if (!(await deps.store.counterparties.byTaxNo(b.taxRegistrationNo))) {
      await deps.store.counterparties.put({ id: deps.store.newId(), ...b, iscoreCheckedAt: new Date().toISOString(), blocked: false, defaultPaymentTermsDays: 60 });
    }
  }

  const invoices = new InvoiceService(deps.store, deps.eta);
  await invoices.syncFromEta(sme, { from: addDays(today, -400), to: today }, 'seed');
  const all = await deps.store.invoices.bySme(smeId);
  for (const p of payments) {
    const inv = all.find((i) => i.internalId === p.internalId);
    if (inv) await invoices.markPaid(inv.id, p.paidAt, 'seed');
  }
  return { smeId };
}
