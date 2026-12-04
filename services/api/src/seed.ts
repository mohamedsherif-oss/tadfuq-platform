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

// ------------------------------------------------------------------------------------------
// Platform demo: the companies of the system manual's appendix A, each in a
// different state, so every screen can be shown without waiting for time to pass.
// ------------------------------------------------------------------------------------------

export const DEMO_PASSWORD = 'Nile river at dawn 2026';

export const DEMO_PERSONAS = [
  { key: 'atlas', company: 'Atlas Packaging (demo)', taxNo: '512340001', mobile: '010 1234 5678', mobileE164: '+201012345678', password: undefined as string | undefined,
    story: 'Active, advance model. First sign-in by SMS code, then set a password. A credited invoice (dilution), a client at its limit, a registry duplicate.' },
  { key: 'pyramid', company: 'Pyramid Foods (demo)', taxNo: '512340002', mobile: '010 5556 6677', mobileE164: '+201055566677', password: DEMO_PASSWORD,
    story: 'An overdue advance with late-payment interest and a partial payment.' },
  { key: 'horizon', company: 'Horizon Building Materials (demo)', taxNo: '512340003', mobile: '010 6667 7788', mobileE164: '+201066677788', password: DEMO_PASSWORD,
    story: 'Financing paused: one advance in default, another accelerated.' },
  { key: 'lotus', company: 'Lotus Foods (demo)', taxNo: '512340004', mobile: '011 1222 3344', mobileE164: '+201112223344', password: DEMO_PASSWORD,
    story: 'Application in review; its test transfer is waiting for the next payout batch.' },
  { key: 'nile', company: DEMO.sme.legalName, taxNo: DEMO.sme.taxRegistrationNo, mobile: '010 9998 8877', mobileE164: '+201099988877', password: DEMO_PASSWORD,
    story: 'Active on the factoring model: the buyers pay Tadfuq at the due date. Cash-flow forecast with a shortfall.' },
];

export async function seedPlatformDemo(deps: Deps) {
  if (!deps.demo) return;
  const { DemoProvisioner } = await import('./demo.js');
  void DemoProvisioner;
  const { hashPassword } = await import('./modules/access/access-service.js');
  const { ApplicationService } = await import('./modules/applications/application-service.js');
  const { AdvanceService } = await import('./modules/financing/advance-service.js');
  const today = deps.today();
  const invoices = new InvoiceService(deps.store, deps.eta);
  const applications = new ApplicationService(deps.store, deps.eta, invoices, { send: async () => ({ providerRef: 'seed' }) }, deps.platform, deps.today, (t, n) => deps.demo!.provisionTaxpayer(t, n));
  const quiet = { send: async () => ({ providerRef: 'seed' }) };
  const advances = new AdvanceService(deps.store, invoices, deps.registry, deps.loanCore, deps.payments, deps.esign, quiet, deps.bankFeed, deps.platform, deps.config.credit, deps.today, true);

  // The kiosk distributor is at its limit with Tadfuq.
  const kiosk = deps.store.counterparties.byTaxNo(DEMO.buyers.kiosk.taxRegistrationNo);
  if (kiosk) deps.store.counterparties.put({ ...kiosk, limitPiastres: toPiastres(50_000) });

  for (const p of DEMO_PERSONAS) {
    const user = deps.store.users.put({
      id: deps.store.newId(), fullName: p.key === 'atlas' ? '' : `${p.company.split(' ')[0]} Owner`, mobile: p.mobileE164, email: `${p.key}@demo.tadfuq.test`,
      emailConfirmed: p.key !== 'atlas', passwordHash: p.password ? hashPassword(p.password) : undefined, secondSteps: p.password ? ['sms_location'] : [],
      smsLocationEnabled: true, lang: 'en', role: 'owner', failedLogins: [], createdAt: new Date().toISOString(),
    });
    let sme = deps.store.smes.all().find((s) => s.taxRegistrationNo === p.taxNo);
    if (!sme) sme = await applications.linkEta(user, { taxRegistrationNo: p.taxNo, legalName: p.company, sector: 'Food & beverage' }, 'seed');
    else {
      // Nile Snacks already exists (seedDemo): link it to its owner and give it the platform fields.
      const link = { linkedAt: new Date().toISOString(), turnover12mPiastres: toPiastres(6_500_000), monthsHistory: 24, invoicesIssued: 26, proposedLimitPiastres: toPiastres(1_600_000) };
      sme = deps.store.smes.put({ ...sme, etaLink: link, owners: [], status: 'draft' });
    }
    user.smeId = sme.id;
    if (p.key !== 'atlas') user.fullName = ({ pyramid: 'Karim Fathy', horizon: 'Hany Rizk', lotus: 'Laila Saad', nile: 'Omar Nabil' } as Record<string, string>)[p.key] ?? user.fullName;
    else user.fullName = 'Nadia Samir';
    user.identityPhotoSha256 = 'demo-selfie';
    deps.store.users.put(user);

    // Identity, owners, documents, payout account.
    const nid = p.key === 'atlas' ? '28507150100123' : '28805152101249';
    deps.store.kycSessions.put({ id: deps.store.newId(), smeId: sme.id, userId: user.id, provider: 'mock-ekyc', providerRef: 'SEED', nationalIdNo: nid, status: 'verified', documents: [],
      result: { status: 'verified', checks: [], reasons: [], extracted: { fullName: user.fullName, dateOfBirth: p.key === 'atlas' ? '1985-07-15' : '1988-05-15' } }, createdAt: new Date().toISOString() });
    const iban = makeEgyptianIban(`0019000500000${p.taxNo.slice(-4)}00${p.taxNo.slice(0, 6)}`);
    sme = {
      ...deps.store.smes.get(sme.id)!, kycStatus: 'verified', payoutIban: iban,
      owners: [{ id: deps.store.newId(), fullName: user.fullName, roles: ['owner', 'director', 'signatory'], nationality: 'Egyptian', idNumber: nid, dateOfBirth: '1985-07-15', sharePct: 60, pep: false }],
      payoutAccount: { bank: 'National Bank of Egypt', holder: p.company, iban, status: p.key === 'lotus' ? 'pending' : 'verified', testRef: `TQV-${p.taxNo.slice(-6)}`, testAmountPiastres: 37, attempts: 0, createdAt: new Date().toISOString(), verifiedAt: p.key === 'lotus' ? undefined : new Date().toISOString() },
      submittedAt: new Date().toISOString(),
    };
    deps.store.smes.put(sme);
    deps.demo.attachBank(sme);
    const { BankService } = await import('./modules/banking/bank-service.js');
    await new BankService(deps.store, deps.bankFeed, invoices).reconcile(sme, { from: addDays(today, -400), to: today }, 'system:bank-feed');
    if (p.key === 'lotus') { deps.store.smes.put({ ...sme, status: 'in_review' }); continue; }

    deps.store.smes.put({ ...sme, status: 'in_review' });
    sme = await applications.decide(sme.id, { outcome: 'approved', terms: { model: p.key === 'nile' ? 'factoring' : 'advance', creditLimitPiastres: toPiastres(p.key === 'nile' ? 1_500_000 : 2_000_000) }, note: 'Demo approval' }, 'seed:credit-officer');

    // Past invoices from the company's paid history are the collateral of the seeded advances.
    const inv = (id: string) => deps.store.invoices.bySme(sme!.id).find((i) => i.internalId === id)!;
    const past = async (ids: string[], paidOutDaysAgo: number, termDays: number) => {
      const picked = ids.map(inv);
      const total = picked.reduce((s, i) => s + i.totalPiastres, 0);
      const adv = Math.round((total * sme!.terms!.advanceRateBps) / 10_000);
      const paidOutAt = addDays(today, -paidOutDaysAgo);
      const a = {
        id: deps.store.newId(), ref: deps.store.nextRef('advance'), smeId: sme!.id, model: 'advance' as const, invoiceIds: picked.map((i) => i.id),
        invoiceNets: picked.map((i) => ({ invoiceId: i.id, netPiastres: i.totalPiastres, counterpartyId: i.counterpartyId })), invoiceTotalPiastres: total,
        advanceRateBps: sme!.terms!.advanceRateBps, advancePiastres: adv, termDays, monthlyFeeBps: sme!.terms!.monthlyFeeBps,
        feePiastres: Math.round((adv * sme!.terms!.monthlyFeeBps * termDays) / 300_000), discountPiastres: 0, assessmentIds: [], repayDate: addDays(paidOutAt, termDays),
        status: 'active' as const, quoteExpiresAt: new Date().toISOString(), agreementVersion: 'RFA-2026-12', registryFreezeRefs: [] as string[], payments: [], dilutions: [], remindersSent: ['before3', 'due', 'after1', 'after7'],
        lateInterestRateMonthlyBps: sme!.terms!.lateInterestMonthlyBps, createdAt: new Date(Date.parse(paidOutAt) - 86_400_000).toISOString(),
        signature: { provider: 'mock-esign', ref: `SIG-SEED-${p.key.toUpperCase()}`, at: new Date(Date.parse(paidOutAt) - 86_400_000).toISOString(), ip: '197.0.0.1', device: 'Seed', lang: 'en' as const, agreementSha256: 'seed', signerName: user.fullName, signerMobile: user.mobile },
        payout: { preparedBy: 'seed:operations', preparedAt: paidOutAt, approvedBy: 'seed:finance', approvedAt: paidOutAt, bankRef: `BNK-SEED-${paidOutDaysAgo}`, paidOutAt },
      };
      for (const i of picked) a.registryFreezeRefs.push((await deps.registry.freeze(i.etaUuid, a.ref, addDays(a.repayDate, 120))).freezeRef);
      deps.store.advances.put(a);
      return a;
    };

    if (p.key === 'atlas') {
      const a = await past(['INV-2026-104', 'INV-2026-105'], 20, 60);
      // The client credited part of INV-2026-105 on the ETA: a dilution claim follows.
      const i105 = inv('INV-2026-105');
      const buyer = deps.store.counterparties.get(i105.counterpartyId)!;
      if (deps.eta instanceof MockEtaClient) deps.eta.addDocuments([{ uuid: `${i105.etaUuid}-cn`, internalId: 'CN-2026-014', typeName: 'C', status: 'Valid', issuerId: sme.taxRegistrationNo, issuerName: sme.legalName, receiverId: buyer.taxRegistrationNo, receiverName: buyer.legalName, dateTimeIssued: `${addDays(today, -1)}T10:00:00Z`, total: 30_000, referencesUuid: i105.etaUuid }]);
      await invoices.syncFromEta(sme, { from: addDays(today, -400), to: today }, 'seed');
      await advances.detectDilutions(sme, 'system:eta-sync');
      void a;
    }
    if (p.key === 'pyramid') {
      const a = await past(['INV-8'], 73, 60);
      await advances.recordPayment(advances.get(a.id), { amountPiastres: toPiastres(50_000), date: addDays(today, -5), bankRef: 'STMT-PARTIAL-1' }, 'seed:finance');
    }
    if (p.key === 'horizon') {
      await past(['INV-14'], 30, 90);
      const d = await past(['INV-15'], 160, 60);           // the kiosk distributor's invoice: its watchlisting doesn't block other demos
      await advances.refresh(today, 'system:jobs');
      await advances.declareDefault(d.id, 'Unpaid 90 days after the repayment date', 'system:jobs');
    }
  }
  await advances.refresh(today, 'system:jobs');
}
