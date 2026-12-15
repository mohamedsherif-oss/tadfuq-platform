import type { FactoringRegistry } from '../../adapters/fra-registry.js';
import type { CreditInsurer } from '../../adapters/insurance.js';
import type { LoanCore } from '../../adapters/loan-core.js';
import type { PaymentProvider } from '../../adapters/payments.js';
import type { Principal } from '../../auth/authenticate.js';
import type { CreditPolicy } from '../../config/index.js';
import type { Approval, BankTransaction, FactoringRequest, LedgerEntry, PayoutBatch, PayoutItem } from '../../domain/types.js';
import { parseAmount } from '../../lib/bank-statement.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { findReferences } from '../../lib/reference.js';
import type { Store } from '../../repositories/store.js';
import type { ApprovalService } from '../approvals/approval-service.js';
import { allocate, dailyLateInterest, pastDue, position, type AdvancePosition } from './advance-account.js';

export interface OperationsDeps {
  store: Store;
  approvals: ApprovalService;
  loanCore: LoanCore;
  payments: PaymentProvider;
  registry: FactoringRegistry;
  insurer: CreditInsurer;
  policy: CreditPolicy;
  creditLineId: string;
  collectionAccount: string;
  today: () => string;
  notify: (smeId: string, en: string, ar: string) => Promise<void>;
}

export interface BankLineInput { bankRef: string; valueDate: string; amountPiastres: number; narrative: string; payerName?: string }

/**
 * Factoring operations after signing: payout batches (two people), money
 * received on the collection account and its matching, late interest,
 * dilution, default and acceleration, write-off and recoveries, credit
 * insurance. Everything that moves money writes the advance's ledger.
 */
/** Picks the funding line for an advance at payout (set by the funding module). */
export type LineAllocator = (req: FactoringRequest, pending: Map<string, number>) => Promise<{ lineId?: string; shareBps?: number; reason?: string }>;

export class OperationsService {
  private allocator?: LineAllocator;
  setAllocator(a: LineAllocator) { this.allocator = a; }

  constructor(private readonly d: OperationsDeps) {
    d.approvals.register('payout.approve', (a, c) => this.sendBatch(a, c), (a, c) => this.batchRejected(a, c));
    d.approvals.register('payment.match', (a, c) => this.applyManualMatch(a, c), (a) => this.manualMatchRejected(a));
    d.approvals.register('writeoff.approve', (a, c) => this.applyWriteOff(a, c));
  }

  // --- Position -------------------------------------------------------------------------------------
  async positionOf(req: FactoringRequest): Promise<AdvancePosition & { ledger: LedgerEntry[] }> {
    const ledger = await this.d.store.ledger.byRequest(req.id);
    const received = (await this.d.store.bankTransactions.byRequest(req.id))
      .filter((t) => t.status === 'matched').reduce((a, t) => a + t.amountPiastres, 0);
    return { ...position(req, ledger, received), ledger };
  }

  // --- Payout batches ---------------------------------------------------------------------------------
  /** Collects every signed advance and every rebate due into one batch, for a second person to approve. */
  async prepareBatch(staff: Principal): Promise<{ batch: PayoutBatch; approval: Approval; unfunded: { requestId: string; reference: string; reason: string }[] }> {
    const items: PayoutItem[] = [];
    const unfunded: { requestId: string; reference: string; reason: string }[] = [];
    const lineFor = new Map<string, { lineId: string; shareBps: number }>();
    const pending = new Map<string, number>();
    const signed = await this.d.store.factoring.byStatus(['accepted']);
    for (const req of signed.filter((r) => r.kind === 'factoring')) {
      const sme = (await this.d.store.smes.get(req.smeId))!;
      if (!sme.payoutIban) continue;
      if (this.allocator) {
        // Each advance is funded by a partner bank line with room; without one it waits for the next batch.
        const a = await this.allocator(req, pending);
        if (!a.lineId) { unfunded.push({ requestId: req.id, reference: req.reference, reason: a.reason ?? 'No funding line' }); continue; }
        lineFor.set(req.id, { lineId: a.lineId, shareBps: a.shareBps ?? 10_000 });
      }
      items.push({ kind: 'advance', requestId: req.id, smeId: sme.id, iban: sme.payoutIban, beneficiary: sme.payoutAccountHolder ?? sme.legalName,
        amountPiastres: req.advancePiastres - req.discountPiastres - req.feePiastres });
    }
    for (const req of await this.d.store.factoring.byStatus(['disbursed', 'settled'])) {
      const p = await this.positionOf(req);
      if (p.rebateDuePiastres <= 0 || p.totalDuePiastres > 0) continue;            // rebates only once nothing is owed
      if ((await this.openBatchItems()).some((i) => i.kind === 'rebate' && i.requestId === req.id)) continue;
      const sme = (await this.d.store.smes.get(req.smeId))!;
      if (!sme.payoutIban) continue;
      items.push({ kind: 'rebate', requestId: req.id, smeId: sme.id, iban: sme.payoutIban, beneficiary: sme.payoutAccountHolder ?? sme.legalName, amountPiastres: p.rebateDuePiastres });
    }
    if (!items.length) throw conflict(unfunded.length ? `Nothing can be paid out: ${unfunded.map((u) => `${u.reference} (${u.reason})`).join('; ')}` : 'Nothing to pay out');
    const batch: PayoutBatch = {
      id: this.d.store.newId(), status: 'prepared', items, totalPiastres: items.reduce((a, i) => a + i.amountPiastres, 0),
      preparedBy: staff.subject, preparedAt: new Date().toISOString(),
    };
    return this.d.store.transaction(async () => {
      for (const it of items.filter((i) => i.kind === 'advance')) {
        const req = (await this.d.store.factoring.get(it.requestId))!;
        req.status = 'in_batch'; req.batchId = batch.id;
        req.fundingLineId = lineFor.get(req.id)?.lineId; req.fundingShareBps = lineFor.get(req.id)?.shareBps;
        await this.d.store.factoring.put(req);
      }
      await this.d.store.payoutBatches.put(batch);
      const approval = await this.d.approvals.propose('payout.approve', 'payout_batch', batch.id, { items: items.length, totalPiastres: batch.totalPiastres }, staff);
      batch.approvalId = approval.id;
      await this.d.store.payoutBatches.put(batch);
      return { batch, approval, unfunded };
    });
  }

  private async openBatchItems() {
    return (await this.d.store.payoutBatches.all()).filter((b) => b.status === 'prepared').flatMap((b) => b.items);
  }

  /** Runs when the second person approves: books each advance, pays it, declares it to the insurer. */
  private async sendBatch(a: Approval, checker: Principal) {
    const batch = await this.d.store.payoutBatches.get(a.entityId);
    if (!batch || batch.status !== 'prepared') throw conflict('This batch is not waiting for approval');
    const today = this.d.today();
    for (const it of batch.items) {
      const req = (await this.d.store.factoring.get(it.requestId))!;
      if (it.kind === 'advance') {
        const sme = (await this.d.store.smes.get(req.smeId))!;
        const invoices = await Promise.all(req.invoiceIds.map((id) => this.d.store.invoices.get(id)));
        const { contractId } = await this.d.loanCore.book({
          externalRef: req.id, smeId: sme.id, smeName: sme.legalName, product: 'factoring',
          principalPiastres: req.advancePiastres, discountPiastres: req.discountPiastres, feePiastres: req.feePiastres,
          disbursementDate: today, maturityDate: req.dueDate!,
          collateral: invoices.map((i) => ({ etaInvoiceUuid: i!.etaUuid, amountPiastres: i!.totalPiastres })),
        });
        req.loanCoreRef = contractId;
        const t = await this.d.payments.submitTransfer({
          reference: `PAY-${req.reference}`, debit: { kind: 'tadfuq_credit_line', lineId: req.fundingLineId ?? this.d.creditLineId }, creditIban: it.iban,
          beneficiaryName: it.beneficiary, amountPiastres: it.amountPiastres, narrative: `Tadfuq advance ${req.reference}`, executionDate: today,
        });
        it.providerRef = t.providerRef; it.status = t.status; it.reason = t.reason;
        if (t.status !== 'accepted') {
          req.status = 'accepted'; req.batchId = undefined; req.fundingLineId = undefined;   // back to the queue for the next batch
          await this.d.store.factoring.put(req);
          continue;
        }
        req.disbursementRef = t.providerRef;
        req.status = 'disbursed';
        req.noticeDue = req.collectionRoute === 'notified';
        const buyers = await Promise.all(invoices.map(async (i) => (await this.d.store.counterparties.get(i!.counterpartyId))!.taxRegistrationNo));
        const cover = await this.d.insurer.cover({ requestId: req.id, smeTaxNo: sme.taxRegistrationNo, buyerTaxNos: [...new Set(buyers)], coveredPiastres: req.advancePiastres, dueDate: req.dueDate! });
        req.insurance = { insurer: cover.insurer, policyRef: cover.policyRef, coveredPiastres: req.advancePiastres, premiumPiastres: cover.premiumPiastres };
        await this.d.store.factoring.put(req);
        await this.ledger(req.id, 'advance', req.advancePiastres, today, t.providerRef, checker.subject);
        await this.d.store.audit.append({ actor: checker.subject, action: 'factoring.disbursed', entity: 'factoring_request', entityId: req.id,
          details: { payout: it.amountPiastres, contractId, providerRef: t.providerRef, batchId: batch.id, insurancePolicy: cover.policyRef } });
        await this.d.notify(req.smeId, `Tadfuq: EGP ${egp(it.amountPiastres)} for advance ${req.reference} is on its way to your account ending ${it.iban.slice(-4)}. Repay by ${req.dueDate} quoting ${req.reference}.`,
          `تدفق: تم إرسال ${egp(it.amountPiastres)} جنيه للتمويل ${req.reference} إلى حسابك المنتهي بـ ${it.iban.slice(-4)}. السداد قبل ${req.dueDate} مع ذكر المرجع ${req.reference}.`);
      } else {
        const t = await this.d.payments.submitTransfer({
          reference: `RBT-${req.reference}-${batch.id.slice(0, 6)}`, debit: { kind: 'tadfuq_account', account: 'collection' }, creditIban: it.iban,
          beneficiaryName: it.beneficiary, amountPiastres: it.amountPiastres, narrative: `Tadfuq rebate ${req.reference}`, executionDate: today,
        });
        it.providerRef = t.providerRef; it.status = t.status; it.reason = t.reason;
        if (t.status === 'accepted') await this.ledger(req.id, 'rebate', it.amountPiastres, today, t.providerRef, checker.subject, 'Balance of what the buyer paid, returned to the SME');
      }
    }
    batch.status = 'sent';
    batch.sentAt = new Date().toISOString();
    await this.d.store.payoutBatches.put(batch);
  }

  private async batchRejected(a: Approval, checker: Principal) {
    const batch = await this.d.store.payoutBatches.get(a.entityId);
    if (!batch) return;
    batch.status = 'rejected';
    await this.d.store.payoutBatches.put(batch);
    for (const it of batch.items.filter((i) => i.kind === 'advance')) {
      const req = (await this.d.store.factoring.get(it.requestId))!;
      if (req.status === 'in_batch') { req.status = 'accepted'; req.batchId = undefined; req.fundingLineId = undefined; await this.d.store.factoring.put(req); }
    }
    await this.d.store.audit.append({ actor: checker.subject, action: 'payout_batch.rejected', entity: 'payout_batch', entityId: batch.id, details: { reason: a.reason } });
  }

  // --- Collection account ---------------------------------------------------------------------------------
  /** Imports bank lines (credits to the collection account). Re-importing a line is ignored. Matches what it can. */
  async importLines(lines: BankLineInput[], staff: Principal) {
    let imported = 0; let matched = 0;
    for (const l of lines) {
      if (l.amountPiastres <= 0) continue;                                       // only money in
      if (await this.d.store.bankTransactions.byBankRef(this.d.collectionAccount, l.bankRef)) continue;
      const t: BankTransaction = {
        id: this.d.store.newId(), account: this.d.collectionAccount, bankRef: l.bankRef, valueDate: l.valueDate, amountPiastres: l.amountPiastres,
        narrative: l.narrative, payerName: l.payerName, status: 'unmatched', importedBy: staff.subject, importedAt: new Date().toISOString(),
      };
      await this.d.store.bankTransactions.put(t);
      imported++;
      if (await this.autoMatch(t, staff.subject)) matched++;
    }
    return { imported, matched, unmatched: imported - matched };
  }

  /** Parses the bank's CSV export of the collection account: date, reference, description, credit (and optionally payer). */
  static parseCollectionCsv(text: string): BankLineInput[] {
    const rows = text.replace(/^﻿/, '').split(/\r?\n/).filter((r) => r.trim());
    const head = rows[0].toLowerCase().split(',').map((h) => h.trim());
    const col = (...names: string[]) => head.findIndex((h) => names.includes(h));
    const [iDate, iRef, iDesc, iCredit, iPayer] = [col('date', 'value date'), col('reference', 'bank reference', 'ref'), col('description', 'narrative', 'details'), col('credit', 'amount'), col('payer', 'payer name', 'remitter')];
    if ([iDate, iRef, iDesc, iCredit].some((i) => i < 0)) throw unprocessable('The file needs date, reference, description and credit columns');
    return rows.slice(1).map((r) => splitCsvLine(r)).map((c, n) => ({
      valueDate: /^\d{4}-\d{2}-\d{2}$/.test(c[iDate]) ? c[iDate] : (() => { throw unprocessable(`Line ${n + 2}: date must be YYYY-MM-DD`); })(),
      bankRef: c[iRef], narrative: c[iDesc] ?? '', amountPiastres: parseAmount(c[iCredit] ?? '', n + 2), payerName: iPayer >= 0 ? c[iPayer] : undefined,
    }));
  }

  /** Matches by the TQ- reference first, then by a financed invoice's number. Only unambiguous matches apply. */
  private async autoMatch(t: BankTransaction, actor: string): Promise<boolean> {
    let candidates: FactoringRequest[] = [];
    let method: BankTransaction['matchMethod'] = 'reference';
    for (const ref of findReferences(t.narrative)) {
      const r = await this.d.store.factoring.byReference(ref);
      if (r) candidates.push(r);
    }
    if (!candidates.length) {
      method = 'invoice';
      const open = await this.d.store.factoring.byStatus(['disbursed', 'defaulted', 'written_off']);
      for (const r of open) {
        const invs = await Promise.all(r.invoiceIds.map((id) => this.d.store.invoices.get(id)));
        if (invs.some((i) => i && ((i.internalId && t.narrative.includes(i.internalId)) || t.narrative.includes(i.etaUuid)))) candidates.push(r);
      }
    }
    candidates = candidates.filter((r) => ['disbursed', 'settled', 'defaulted', 'written_off'].includes(r.status));
    if (candidates.length !== 1) return false;
    await this.applyPayment(t, candidates[0], method, actor);
    return true;
  }

  /** Puts money received against an advance: late interest, then the advance; recoveries after a write-off. */
  private async applyPayment(t: BankTransaction, req: FactoringRequest, method: NonNullable<BankTransaction['matchMethod']>, actor: string) {
    await this.d.store.transaction(async () => {
      t.status = 'matched'; t.matchedRequestId = req.id; t.matchMethod = method;
      await this.d.store.bankTransactions.put(t);
      const p = await this.positionOf(req);
      if (req.status === 'written_off') {
        await this.ledger(req.id, 'recovery', t.amountPiastres, t.valueDate, t.bankRef, actor);
        if (req.loanCoreRef) await this.d.loanCore.recordRecovery({ contractId: req.loanCoreRef, amountPiastres: t.amountPiastres, date: t.valueDate, reference: t.bankRef });
      } else {
        const a = allocate(t.amountPiastres, p);
        if (a.interest) await this.ledger(req.id, 'repayment_interest', a.interest, t.valueDate, t.bankRef, actor);
        if (a.principal) await this.ledger(req.id, 'repayment_principal', a.principal, t.valueDate, t.bankRef, actor);
        if (req.loanCoreRef && a.principal) await this.d.loanCore.recordRepayment({ contractId: req.loanCoreRef, amountPiastres: a.principal, date: t.valueDate, reference: t.bankRef });
      }
      await this.d.store.audit.append({ actor, action: 'payment.matched', entity: 'factoring_request', entityId: req.id,
        details: { bankRef: t.bankRef, amount: t.amountPiastres, method } });
      await this.settleIfRepaid(req, t.valueDate, actor);
    });
  }

  /** Closes an advance once nothing is owed: releases the FRA registry freezes. */
  private async settleIfRepaid(req: FactoringRequest, valueDate: string, actor: string) {
    const fresh = (await this.d.store.factoring.get(req.id))!;
    if (!['disbursed', 'defaulted'].includes(fresh.status)) return;
    const p = await this.positionOf(fresh);
    if (p.totalDuePiastres > 0) return;
    for (const ref of fresh.registryFreezeRefs) await this.d.registry.release(ref);
    fresh.registryFreezeRefs = [];
    fresh.status = 'settled';
    fresh.closedAt = new Date().toISOString();
    await this.d.store.factoring.put(fresh);
    // Where the buyer paid Tadfuq, the invoices are paid: this feeds the buyer's payment record.
    if (fresh.collectionRoute !== 'undisclosed') {
      for (const id of fresh.invoiceIds) {
        const inv = await this.d.store.invoices.get(id);
        if (inv && !inv.paidAt) await this.d.store.invoices.put({ ...inv, paidAt: valueDate });
      }
    }
    await this.d.store.audit.append({ actor, action: 'factoring.settled', entity: 'factoring_request', entityId: fresh.id, details: { rebateDue: p.rebateDuePiastres } });
    await this.d.notify(fresh.smeId, `Tadfuq: advance ${fresh.reference} is fully repaid. Thank you.${p.rebateDuePiastres ? ` EGP ${egp(p.rebateDuePiastres)} will be returned to you.` : ''}`,
      `تدفق: تم سداد التمويل ${fresh.reference} بالكامل. شكرًا لك.${p.rebateDuePiastres ? ` سيتم رد ${egp(p.rebateDuePiastres)} جنيه إليك.` : ''}`);
  }

  /** Manual match: one person proposes, another approves (maker-checker on payment matching). */
  async proposeMatch(transactionId: string, requestId: string, note: string, staff: Principal) {
    const t = await this.d.store.bankTransactions.get(transactionId);
    if (!t) throw notFound('Bank line');
    if (t.status !== 'unmatched') throw conflict(`This line is ${t.status}`);
    const req = await this.d.store.factoring.get(requestId);
    if (!req || !['disbursed', 'settled', 'defaulted', 'written_off'].includes(req.status)) throw unprocessable('Match to an advance that has been paid out');
    t.status = 'pending_approval';
    await this.d.store.bankTransactions.put(t);
    return this.d.approvals.propose('payment.match', 'bank_transaction', t.id, { requestId, note, amount: t.amountPiastres }, staff);
  }

  private async applyManualMatch(a: Approval, checker: Principal) {
    const t = (await this.d.store.bankTransactions.get(a.entityId))!;
    const req = (await this.d.store.factoring.get(String(a.payload.requestId)))!;
    await this.applyPayment(t, req, 'manual', checker.subject);
  }

  private async manualMatchRejected(a: Approval) {
    const t = await this.d.store.bankTransactions.get(a.entityId);
    if (t?.status === 'pending_approval') { t.status = 'unmatched'; await this.d.store.bankTransactions.put(t); }
  }

  // --- Daily run: dilution, late interest, default, acceleration ---------------------------------------
  async dailyRun(): Promise<{ dilutions: number; interestEntries: number; defaults: number }> {
    const today = this.d.today();
    const ops = this.d.policy.operations;
    let dilutions = 0; let interestEntries = 0; let defaults = 0;
    for (const req of await this.d.store.factoring.byStatus(['disbursed', 'defaulted'])) {
      if (req.kind !== 'factoring') continue;
      // Dilution: credit notes on financed invoices that were not already netted off when the offer was priced.
      const invoices = await Promise.all(req.invoiceIds.map((id) => this.d.store.invoices.get(id)));
      const assessments = await Promise.all(req.assessmentIds.map((id) => this.d.store.assessments.get(id)));
      const smeDocs = await this.d.store.invoices.bySme(req.smeId);
      const notes = [];
      for (const inv of invoices) {
        if (!inv) continue;
        const assessed = assessments.find((x) => x?.invoiceId === inv.id);
        let netted = assessed ? inv.totalPiastres - assessed.netAmountPiastres : 0;
        for (const n of smeDocs.filter((x) => x.docType === 'C' && x.etaStatus === 'Valid' && x.referencesUuid === inv.etaUuid)
          .sort((x, y) => x.issuedAt.localeCompare(y.issuedAt))) {
          if (netted >= n.totalPiastres) { netted -= n.totalPiastres; continue; }
          notes.push(n);
        }
      }
      for (const n of notes) {
        const p = await this.positionOf(req);
        const amount = Math.min(n.totalPiastres, p.principalOutstandingPiastres);
        if (amount > 0 && await this.ledger(req.id, 'dilution', amount, n.issuedAt.slice(0, 10), n.etaUuid, 'system:jobs',
          `Credit note ${n.internalId ?? n.etaUuid}: repay within ${ops.dilutionRepayBusinessDays} business days`)) {
          dilutions++;
          await this.d.notify(req.smeId, `Tadfuq: a credit note of EGP ${egp(n.totalPiastres)} was issued on an invoice financed under ${req.reference}. Please repay EGP ${egp(amount)} within ${ops.dilutionRepayBusinessDays} business days quoting ${req.reference}.`,
            `تدفق: صدر إشعار دائن بقيمة ${egp(n.totalPiastres)} جنيه على فاتورة ممولة بالمرجع ${req.reference}. يرجى سداد ${egp(amount)} جنيه خلال ${ops.dilutionRepayBusinessDays} أيام عمل.`);
        }
      }
      // Late interest for every day past due up to today (one entry per day, so reruns are safe).
      const p = await this.positionOf(req);
      const pd = pastDue(req, p.ledger, p, today, ops.dilutionRepayBusinessDays);
      if (pd.days > 0 && pd.since) {
        for (let k = 1; k <= pd.days; k++) {
          const day = addDaysIso(pd.since, k);
          const amount = dailyLateInterest(pd.basePiastres, this.d.policy.lateInterestMonthlyBps);
          if (amount > 0 && await this.ledger(req.id, 'late_interest', amount, day, undefined, 'system:jobs')) interestEntries++;
        }
      }
      if (req.status === 'disbursed' && pd.days >= ops.defaultDaysPastDue) { await this.markDefault(req, pd.days); defaults++; }
    }
    return { dilutions, interestEntries, defaults };
  }

  /** Default: notice to the buyer becomes due, other advances fall due now, the facility stops, the insurer is claimed. */
  private async markDefault(req: FactoringRequest, days: number) {
    const now = new Date().toISOString();
    const today = this.d.today();
    await this.d.store.transaction(async () => {
      req.status = 'defaulted'; req.defaultedAt = now; req.noticeDue = true;
      const p = await this.positionOf(req);
      if (req.insurance && !req.insurance.claimRef) {
        const c = await this.d.insurer.claim(req.insurance.policyRef, p.principalOutstandingPiastres, `${days} days past due`);
        req.insurance = { ...req.insurance, claimRef: c.claimRef, claimStatus: c.status };
      }
      await this.d.store.factoring.put(req);
      for (const other of await this.d.store.factoring.bySme(req.smeId)) {
        if (other.id === req.id || other.status !== 'disbursed' || other.kind !== 'factoring') continue;
        other.acceleratedAt = now;
        if (!other.dueDate || other.dueDate > today) other.dueDate = today;
        other.noticeDue = true;
        await this.d.store.factoring.put(other);
      }
      const sme = (await this.d.store.smes.get(req.smeId))!;
      if (sme.facility) { sme.facility = { ...sme.facility, status: 'suspended' }; await this.d.store.smes.put(sme); }
      await this.d.store.audit.append({ actor: 'system:jobs', action: 'factoring.defaulted', entity: 'factoring_request', entityId: req.id,
        details: { daysPastDue: days, principalOutstanding: p.principalOutstandingPiastres, claimRef: req.insurance?.claimRef } });
    });
    await this.d.notify(req.smeId, `Tadfuq: advance ${req.reference} is ${days} days overdue and is now in default. All your other advances are due now and new financing is stopped. Call us today.`,
      `تدفق: التمويل ${req.reference} متأخر ${days} يومًا وأصبح متعثرًا. جميع تمويلاتك الأخرى مستحقة الآن وتم إيقاف التمويل الجديد. اتصل بنا اليوم.`);
  }

  // --- Write-off (FRA Decision 137) and recoveries ----------------------------------------------------------
  async proposeWriteOff(requestId: string, reason: string, staff: Principal) {
    const req = await this.d.store.factoring.get(requestId);
    if (!req) throw notFound('Advance');
    if (req.status !== 'defaulted') throw conflict('Only advances in default can be written off');
    const p = await this.positionOf(req);
    return this.d.approvals.propose('writeoff.approve', 'factoring_request', req.id,
      { reason, principalPiastres: p.principalOutstandingPiastres, interestPiastres: p.interestOutstandingPiastres }, staff);
  }

  private async applyWriteOff(a: Approval, checker: Principal) {
    const req = (await this.d.store.factoring.get(a.entityId))!;
    if (req.status !== 'defaulted') throw conflict('This advance is no longer in default');
    const p = await this.positionOf(req);
    const today = this.d.today();
    if (p.principalOutstandingPiastres > 0) await this.ledger(req.id, 'write_off', p.principalOutstandingPiastres, today, a.id, checker.subject, String(a.payload.reason));
    if (req.loanCoreRef) await this.d.loanCore.writeOff(req.loanCoreRef, today, String(a.payload.reason));
    req.status = 'written_off';
    req.closedAt = new Date().toISOString();
    await this.d.store.factoring.put(req);
    await this.d.store.audit.append({ actor: checker.subject, action: 'factoring.written_off', entity: 'factoring_request', entityId: req.id,
      details: { principal: p.principalOutstandingPiastres, maker: a.makerId, reason: a.payload.reason } });
  }

  private async ledger(requestId: string, kind: LedgerEntry['kind'], amount: number, valueDate: string, ref: string | undefined, actor: string, note?: string) {
    if (amount <= 0) return false;
    return this.d.store.ledger.append({ id: this.d.store.newId(), requestId, kind, amountPiastres: amount, valueDate, ref, note, createdBy: actor, createdAt: new Date().toISOString() });
  }

  async get(requestId: string) {
    const r = await this.d.store.factoring.get(requestId);
    if (!r) throw notFound('Advance');
    return r;
  }
}

const egp = (p: number) => (p / 100).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const addDaysIso = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
function splitCsvLine(line: string): string[] {
  const out: string[] = []; let cell = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"' && line[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true; else if (c === ',') { out.push(cell.trim()); cell = ''; } else cell += c;
  }
  out.push(cell.trim());
  return out;
}
