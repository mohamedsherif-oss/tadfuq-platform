import type { Deps } from '../app.js';
import { addDays } from '../lib/dates.js';
import { InvoiceService } from '../modules/invoices/invoice-service.js';

/**
 * Background work. Plain functions so they are tested without Redis; the
 * worker (src/worker.ts) runs them from BullMQ queues on a schedule.
 */

/** Marks offers past their expiry as expired. */
export async function expireOffers(deps: Deps): Promise<{ expired: number }> {
  const now = Date.now();
  let expired = 0;
  for (const r of await deps.store.factoring.byStatus(['offered'])) {
    if (Date.parse(r.offerExpiresAt) < now) {
      await deps.store.transaction(async () => {
        r.status = 'expired';
        await deps.store.factoring.put(r);
        await deps.store.audit.append({ actor: 'system:jobs', action: 'factoring.expired', entity: 'factoring_request', entityId: r.id, details: {} });
      });
      expired++;
    }
  }
  return { expired };
}

/** Pulls the last N days of e-invoices for every applicant and active SME connected to the ETA. */
export async function syncAllEta(deps: Deps, days = 30): Promise<{ smes: number; failed: { smeId: string; error: string }[] }> {
  const invoices = new InvoiceService(deps.store, deps.eta);
  const to = deps.today();
  const failed: { smeId: string; error: string }[] = [];
  let count = 0;
  for (const sme of await deps.store.smes.all()) {
    if (!['draft', 'in_review', 'active'].includes(sme.status) || !sme.etaCredentials) continue;
    count++;
    try { await invoices.syncFromEta(sme, { from: addDays(to, -days), to }, 'system:jobs'); }
    catch (e) { failed.push({ smeId: sme.id, error: (e as Error).message }); }
  }
  return { smes: count, failed };
}

/** Sends waiting payout-account test transfers. Uses the same service as the API. */
export async function sendPayoutVerifications(deps: Deps) {
  const { OnboardingService } = await import('../modules/onboarding/onboarding-service.js');
  const { FieldCipher } = await import('../lib/secrets.js');
  const svc = new OnboardingService({
    store: deps.store, kv: deps.kv, eta: deps.eta, invoices: new InvoiceService(deps.store, deps.eta), directory: deps.directory,
    identity: deps.identity, payments: deps.payments, sms: deps.sms, storage: deps.storage, cipher: new FieldCipher(deps.config.fieldKey),
    policy: deps.config.onboarding, today: deps.today,
  });
  return svc.sendPendingVerifications();
}

/** Annual reviews: notice before the date, pause the facility after it. */
export async function checkReviewsDue(deps: Deps) {
  const { ApprovalService } = await import('../modules/approvals/approval-service.js');
  const { CreditReviewService } = await import('../modules/credit/credit-review-service.js');
  const { OnboardingService } = await import('../modules/onboarding/onboarding-service.js');
  const { FieldCipher } = await import('../lib/secrets.js');
  const onboarding = new OnboardingService({
    store: deps.store, kv: deps.kv, eta: deps.eta, invoices: new InvoiceService(deps.store, deps.eta), directory: deps.directory,
    identity: deps.identity, payments: deps.payments, sms: deps.sms, storage: deps.storage, cipher: new FieldCipher(deps.config.fieldKey),
    policy: deps.config.onboarding, today: deps.today,
  });
  const svc = new CreditReviewService({
    store: deps.store, kv: deps.kv, bureau: deps.bureau, storage: deps.storage, approvals: new ApprovalService(deps.store),
    credit: deps.config.credit, onboarding: deps.config.onboarding, today: deps.today, notify: (id, en, ar) => onboarding.notifyCompany(id, en, ar),
  });
  return svc.checkReviewsDue();
}

/** Factoring daily run: dilution from new credit notes, late interest, default and acceleration. */
export async function factoringDailyRun(deps: Deps) {
  const { ApprovalService } = await import('../modules/approvals/approval-service.js');
  const { OperationsService } = await import('../modules/factoring/operations-service.js');
  const { OnboardingService } = await import('../modules/onboarding/onboarding-service.js');
  const { FieldCipher } = await import('../lib/secrets.js');
  const onboarding = new OnboardingService({
    store: deps.store, kv: deps.kv, eta: deps.eta, invoices: new InvoiceService(deps.store, deps.eta), directory: deps.directory,
    identity: deps.identity, payments: deps.payments, sms: deps.sms, storage: deps.storage, cipher: new FieldCipher(deps.config.fieldKey),
    policy: deps.config.onboarding, today: deps.today,
  });
  const ops = new OperationsService({
    store: deps.store, approvals: new ApprovalService(deps.store), loanCore: deps.loanCore, payments: deps.payments, registry: deps.registry,
    insurer: deps.insurer, policy: deps.config.credit, creditLineId: 'BANK-LINE-1', collectionAccount: 'TADFUQ-COLLECTION-1', today: deps.today,
    notify: (id, en, ar) => onboarding.notifyCompany(id, en, ar),
  });
  return ops.dailyRun();
}

/** Notices of assignment that are due (route 2 notified at payout; any route at default or acceleration). */
export async function sendNotices(deps: Deps) {
  const { BuyerService } = await import('../modules/buyers/buyer-service.js');
  const { OnboardingService } = await import('../modules/onboarding/onboarding-service.js');
  const { FieldCipher } = await import('../lib/secrets.js');
  const onboarding = new OnboardingService({
    store: deps.store, kv: deps.kv, eta: deps.eta, invoices: new InvoiceService(deps.store, deps.eta), directory: deps.directory,
    identity: deps.identity, payments: deps.payments, sms: deps.sms, storage: deps.storage, cipher: new FieldCipher(deps.config.fieldKey),
    policy: deps.config.onboarding, today: deps.today,
  });
  const svc = new BuyerService({ store: deps.store, esign: deps.esign, sms: deps.sms, email: deps.email, policy: deps.config.credit,
    collectionAccount: deps.config.collectionAccount, today: deps.today, notifySme: (id, en, ar) => onboarding.notifyCompany(id, en, ar) });
  return svc.sendDueNotices();
}

/** Daily covenant and borrowing-base test of every funding line. */
export async function checkFundingLines(deps: Deps) {
  const { ApprovalService } = await import('../modules/approvals/approval-service.js');
  const { OperationsService } = await import('../modules/factoring/operations-service.js');
  const { FundingService } = await import('../modules/funding/funding-service.js');
  const approvals = new ApprovalService(deps.store);
  const ops = new OperationsService({
    store: deps.store, approvals, loanCore: deps.loanCore, payments: deps.payments, registry: deps.registry, insurer: deps.insurer,
    policy: deps.config.credit, creditLineId: 'BANK-LINE-1', collectionAccount: 'TADFUQ-COLLECTION-1', today: deps.today, notify: async () => {},
  });
  return new FundingService({ store: deps.store, approvals, ops, sms: deps.sms, email: deps.email, policy: deps.config.credit, today: deps.today }).checkLines();
}

async function paymentServices(deps: Deps) {
  const { ApprovalService } = await import('../modules/approvals/approval-service.js');
  const { OperationsService } = await import('../modules/factoring/operations-service.js');
  const { SupplierPaymentService } = await import('../modules/payments/supplier-payment-service.js');
  const { CashflowService } = await import('../modules/cashflow/cashflow-service.js');
  const approvals = new ApprovalService(deps.store);
  const ops = new OperationsService({
    store: deps.store, approvals, loanCore: deps.loanCore, payments: deps.payments, registry: deps.registry, insurer: deps.insurer,
    policy: deps.config.credit, creditLineId: 'BANK-LINE-1', collectionAccount: 'TADFUQ-COLLECTION-1', today: deps.today, notify: async () => {},
  });
  const supplier = new SupplierPaymentService({
    store: deps.store, payments: deps.payments, screening: deps.screening, registry: deps.registry, loanCore: deps.loanCore, esign: deps.esign,
    sms: deps.sms, approvals, invoices: new InvoiceService(deps.store, deps.eta), credit: deps.config.credit, policy: deps.config.payments,
    creditLineId: 'BANK-LINE-1', today: deps.today,
  });
  const cashflow = new CashflowService({ store: deps.store, client: deps.forecast, sms: deps.sms, policy: deps.config.cashflow, positionOf: (r) => ops.positionOf(r), today: deps.today });
  return { supplier, cashflow };
}

/** Sends approved supplier payments whose date has come and follows sent ones until paid or failed. */
export async function runSupplierPayments(deps: Deps) { return (await paymentServices(deps)).supplier.run(); }

/** Re-forecasts every SME with saved inputs and sends alerts for new likely gaps. */
export async function cashflowDaily(deps: Deps) { return (await paymentServices(deps)).cashflow.dailyRun(); }

async function accountingService(deps: Deps) {
  const { AccountingService } = await import('../modules/accounting/accounting-service.js');
  return new AccountingService({ store: deps.store, gl: deps.accounting, loanCore: deps.loanCore, policy: deps.config.accounting, today: deps.today });
}

/** Posts yesterday's journal to Odoo (and retries failed ones), then reconciles sub-ledger, GL and loan core. */
export async function accountingDaily(deps: Deps) {
  const { AccountingService } = await import('../modules/accounting/accounting-service.js');
  const svc = await accountingService(deps);
  const day = AccountingService.journalDateFor(deps.today());
  const posted = await svc.postDay(day, 'system:jobs');
  const rec = await svc.reconcile(day, 'system:jobs');
  return { day, journal: posted.journal?.ref ?? null, status: posted.journal?.status ?? 'nothing to post', retried: posted.retried, reconciliation: rec.status };
}

/** Raises fee tax invoices in Odoo for new payouts and follows their ETA status. */
export async function feeInvoices(deps: Deps) {
  const svc = await accountingService(deps);
  return { ...(await svc.issueFeeInvoices()), eta: await svc.refreshEtaStatus() };
}

async function complianceServices(deps: Deps) {
  const { ApprovalService } = await import('../modules/approvals/approval-service.js');
  const { AmlService } = await import('../modules/compliance/aml-service.js');
  const { ComplaintsService } = await import('../modules/compliance/complaints-service.js');
  const { PrivacyService } = await import('../modules/compliance/privacy-service.js');
  const { ReportsService } = await import('../modules/compliance/reports-service.js');
  const { OperationsService } = await import('../modules/factoring/operations-service.js');
  const { FundingService } = await import('../modules/funding/funding-service.js');
  const approvals = new ApprovalService(deps.store);
  const c = deps.config.compliance;
  const aml = new AmlService({ store: deps.store, screening: deps.screening, approvals, policy: c.aml, today: deps.today });
  const complaints = new ComplaintsService({ store: deps.store, sms: deps.sms, policy: c.complaints, today: deps.today });
  const privacy = new PrivacyService({ store: deps.store, approvals, policy: c.privacy, today: deps.today });
  const ops = new OperationsService({
    store: deps.store, approvals, loanCore: deps.loanCore, payments: deps.payments, registry: deps.registry, insurer: deps.insurer,
    policy: deps.config.credit, creditLineId: 'BANK-LINE-1', collectionAccount: 'TADFUQ-COLLECTION-1', today: deps.today, notify: async () => {},
  });
  const funding = new FundingService({ store: deps.store, approvals, ops, sms: deps.sms, email: deps.email, policy: deps.config.credit, today: deps.today });
  const reports = new ReportsService({ store: deps.store, approvals, aml, complaints, portfolio: () => funding.portfolio() });
  return { aml, complaints, privacy, reports };
}

/** Daily: sanctions re-screening and periodic AML reviews, transaction monitoring, complaint and privacy deadlines. */
export async function complianceDaily(deps: Deps) {
  const s = await complianceServices(deps);
  return { screening: await s.aml.screenAll(), monitoring: await s.aml.monitor(), complaints: await s.complaints.dailyRun(), privacy: await s.privacy.dailyRun() };
}

/** 1st of the month: drafts last month's FRA portfolio report; at a quarter start also the complaints and AML summaries. Two people still approve each. */
export async function complianceReports(deps: Deps) {
  const s = await complianceServices(deps);
  const [y, m] = deps.today().split('-').map(Number);
  const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
  const made: string[] = [];
  const draft = async (type: 'fra_portfolio' | 'fra_complaints' | 'aml_summary', period: string) => {
    try { made.push((await s.reports.generate('system:jobs', type, period)).ref!); } catch { /* already approved or submitted */ }
  };
  await draft('fra_portfolio', prev);
  if ([1, 4, 7, 10].includes(m)) {
    const q = `${m === 1 ? y - 1 : y}-Q${m === 1 ? 4 : (m - 1) / 3}`;
    await draft('fra_complaints', q);
    await draft('aml_summary', q);
  }
  return { drafted: made };
}

export const JOBS = {
  'offers.expire': { every: '*/15 * * * *', run: (d: Deps) => expireOffers(d) },
  'eta.sync-all': { every: '30 1 * * *', run: (d: Deps) => syncAllEta(d) },
  'factoring.daily': { every: '30 6 * * *', run: (d: Deps) => factoringDailyRun(d) },                         // 06:30 Cairo, after the ETA sync
  'funding.line-checks': { every: '45 6 * * *', run: (d: Deps) => checkFundingLines(d) },                    // 06:45 Cairo, after the factoring run
  'supplier-payments.run': { every: '*/20 7-18 * * 0-4', run: (d: Deps) => runSupplierPayments(d) },          // Cairo banking hours, Sun–Thu
  'cashflow.daily': { every: '0 7 * * *', run: (d: Deps) => cashflowDaily(d) },                               // 07:00 Cairo, after the ETA sync and the factoring run
  'accounting.daily': { every: '30 2 * * *', run: (d: Deps) => accountingDaily(d) },                         // 02:30 Cairo: yesterday's journal and reconciliation
  'accounting.fee-invoices': { every: '10 * * * *', run: (d: Deps) => feeInvoices(d) },                       // hourly
  'compliance.daily': { every: '15 3 * * *', run: (d: Deps) => complianceDaily(d) },                          // 03:15 Cairo
  'compliance.reports': { every: '0 4 1 * *', run: (d: Deps) => complianceReports(d) },                       // 04:00 on the 1st
  'notices.send': { every: '15 * * * *', run: (d: Deps) => sendNotices(d) },                                  // hourly
  'credit.reviews-due': { every: '5 7 * * *', run: (d: Deps) => checkReviewsDue(d) },                          // 07:05 Cairo
  'payout-verifications.send': { every: '*/30 8-17 * * 0-4', run: (d: Deps) => sendPayoutVerifications(d) },   // Cairo banking hours, Sun–Thu   // 01:30 Cairo, after the ETA's daily cut
} as const;
export type JobName = keyof typeof JOBS;
