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

  await seedFunding(deps, today);
  await seedVendors(deps);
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

/** A demo partner bank and its line, so advances can be funded (added once, also to older demo databases). */
async function seedFunding(deps: Deps, today: string) {
  if ((await deps.store.banks.all()).length) return;
  const bankId = deps.store.newId();
  await deps.store.banks.put({ id: bankId, name: 'Partner Bank (demo)', code: 'DEMO', createdBy: 'seed', createdAt: new Date().toISOString() });
  await deps.store.fundingLines.put({
    id: deps.store.newId(), bankId, name: 'Demo revolving line', limitPiastres: 50_000_000 * 100, costBps: 2_400, advanceRateBps: 9_000,
    eligibility: { grades: ['A', 'B', 'C', 'D'], maxTenorDays: 120, maxDaysPastDue: 30, excludedSectors: [], routes: ['buyer_direct', 'notified', 'undisclosed'] },
    covenants: { maxPar30Bps: 500, maxSingleBuyerShareBps: 2_500, maxLeverage: 9, shareTestsFromPiastres: 20_000_000 * 100 },
    startsOn: addDays(today, -30), maturesOn: addDays(today, 700), status: 'active', priority: 100, createdAt: new Date().toISOString(),
  });
}

/** The outsourcing register (FRA Decree 141) as planned; dates and notifications are filled in as contracts are signed. */
async function seedVendors(deps: Deps) {
  if ((await deps.store.vendors.all()).length) return;
  const at = new Date().toISOString();
  const v = (name: string, service: string, dataCategories: string[], critical: boolean, city = 'Cairo') => deps.store.vendors.put({
    id: deps.store.newId(), status: 'active', name, service, dataCategories, storesCustomerData: dataCategories.length > 0,
    location: { country: 'EG', city }, critical, createdAt: at, updatedAt: at,
  });
  await v('Huawei Cloud (Cairo region)', 'Hosting of the platform and databases', ['all customer data'], true);
  await v('Cequens', 'SMS one-time codes and notices', ['mobile numbers', 'message text'], false);
  await v('Valify or Digified (to choose)', 'eKYC and e-signature (FRA Decree 140)', ['ID documents', 'selfies', 'signatures'], true);
  await v('I-Score', 'Credit bureau reports', ['company and owner identifiers', 'credit history'], true);
  await v('e-finance (FRA factoring registry)', 'Invoice check and freeze (FRA Decision 51/2026)', ['invoice identifiers'], true);
}
