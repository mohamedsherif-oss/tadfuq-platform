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

export const JOBS = {
  'offers.expire': { every: '*/15 * * * *', run: (d: Deps) => expireOffers(d) },
  'eta.sync-all': { every: '30 1 * * *', run: (d: Deps) => syncAllEta(d) },
  'factoring.daily': { every: '30 6 * * *', run: (d: Deps) => factoringDailyRun(d) },                         // 06:30 Cairo, after the ETA sync
  'funding.line-checks': { every: '45 6 * * *', run: (d: Deps) => checkFundingLines(d) },                    // 06:45 Cairo, after the factoring run
  'supplier-payments.run': { every: '*/20 7-18 * * 0-4', run: (d: Deps) => runSupplierPayments(d) },          // Cairo banking hours, Sun–Thu
  'cashflow.daily': { every: '0 7 * * *', run: (d: Deps) => cashflowDaily(d) },                               // 07:00 Cairo, after the ETA sync and the factoring run
  'notices.send': { every: '15 * * * *', run: (d: Deps) => sendNotices(d) },                                  // hourly
  'credit.reviews-due': { every: '5 7 * * *', run: (d: Deps) => checkReviewsDue(d) },                          // 07:05 Cairo
  'payout-verifications.send': { every: '*/30 8-17 * * 0-4', run: (d: Deps) => sendPayoutVerifications(d) },   // Cairo banking hours, Sun–Thu   // 01:30 Cairo, after the ETA's daily cut
} as const;
export type JobName = keyof typeof JOBS;
