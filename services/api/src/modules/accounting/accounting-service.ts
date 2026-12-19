import { createHash } from 'node:crypto';
import type { AccountingSystem } from '../../adapters/accounting.js';
import type { LoanCore } from '../../adapters/loan-core.js';
import { ACCOUNTS, type AccountingPolicy, type AccountKey } from '../../config/index.js';
import type { FactoringRequest, FeeInvoice, GlJournal, GlLine, GlReconciliation, LedgerEntry } from '../../domain/types.js';
import { daysBetween } from '../../lib/dates.js';
import { notFound, unprocessable } from '../../lib/errors.js';
import { toEgp } from '../../lib/money.js';
import type { Store } from '../../repositories/store.js';

export interface AccountingDeps {
  store: Store;
  gl: AccountingSystem;
  loanCore: LoanCore;
  policy: AccountingPolicy;
  today: () => string;
}

/** Account balances keyed `code` or `code|analytic`; values are debit − credit in piastres. */
type Balances = Map<string, number>;
const FUNDED: FactoringRequest['status'][] = ['disbursed', 'settled', 'defaulted', 'written_off'];
const code = (k: AccountKey) => ACCOUNTS[k].code;
const nameOf = (c: string) => Object.values(ACCOUNTS).find((a) => a.code === c);
export const lineAnalytic = (lineId: string) => `FL-${lineId.replace(/-/g, '').slice(0, 8).toUpperCase()}`;

/** The VAT inside a VAT-inclusive fee. */
export const feeTax = (fee: number, bps: number) => (bps ? Math.round((fee * bps) / (10_000 + bps)) : 0);

/**
 * Accounting: the factoring ledger is the sub-ledger, Odoo is the general ledger.
 *
 * `snapshot(D)` turns every money event on or before day D into balanced double
 * entries and sums them per account. The journal for D is that snapshot minus
 * everything already journaled, so it is always balanced, a re-run posts nothing,
 * and late or back-dated events land in the next journal. Discount is taken at
 * payout and earned straight-line over the advance's term.
 */
export class AccountingService {
  constructor(private readonly d: AccountingDeps) {}

  // --- Sub-ledger balances ---------------------------------------------------------------------------------
  async snapshot(asOf: string): Promise<Balances> {
    const b: Balances = new Map();
    const post = (dr: string, cr: string, amt: number) => {
      if (!amt) return;
      b.set(dr, (b.get(dr) ?? 0) + amt);
      b.set(cr, (b.get(cr) ?? 0) - amt);
    };
    const taxBps = this.d.policy.feeTaxBps;

    for (const req of await this.d.store.factoring.byStatus(FUNDED)) {
      if (req.kind !== 'factoring') continue;
      const fullLedger = await this.d.store.ledger.byRequest(req.id);
      const ledger = fullLedger.filter((e) => e.valueDate <= asOf);
      const adv = ledger.find((e) => e.kind === 'advance');
      if (!adv) continue;
      const sum = (k: LedgerEntry['kind']) => ledger.filter((e) => e.kind === k).reduce((a, e) => a + e.amountPiastres, 0);
      const A = adv.amountPiastres;
      const tax = feeTax(req.feePiastres, taxBps);

      // Payout: the SME owes the whole advance; it received it less discount and fee.
      post(code('receivables'), code('operatingBank'), A - req.discountPiastres - req.feePiastres);
      post(code('receivables'), code('unearnedDiscount'), req.discountPiastres);
      post(code('receivables'), code('feeIncome'), req.feePiastres - tax);
      post(code('receivables'), code('vatOutput'), tax);
      if (req.insurance?.premiumPiastres) post(code('insuranceExpense'), code('insurancePayable'), req.insurance.premiumPiastres);

      // Late interest, repayments and recoveries (the cash side is the collection account, below).
      post(code('lateInterestReceivable'), code('lateInterestIncome'), sum('late_interest'));
      post(code('collectionBank'), code('lateInterestReceivable'), sum('repayment_interest'));
      post(code('collectionBank'), code('receivables'), sum('repayment_principal'));
      post(code('collectionBank'), code('recoveries'), sum('recovery'));
      const wo = ledger.find((e) => e.kind === 'write_off');
      post(code('creditLosses'), code('receivables'), sum('write_off'));

      // Discount earned straight-line from payout to the due date; all of it at settlement; at
      // write-off what is not yet earned reduces the loss.
      // Settled on the value date of the payment that cleared it (not the day it was processed).
      const settledOn = req.status === 'settled'
        ? fullLedger.filter((e) => e.kind === 'repayment_principal' || e.kind === 'repayment_interest').map((e) => e.valueDate).sort().at(-1)
        : undefined;
      const term = Math.max(1, daysBetween(adv.valueDate, req.dueDate ?? adv.valueDate));
      const until = (day: string) => Math.min(req.discountPiastres, Math.floor((req.discountPiastres * Math.max(0, daysBetween(adv.valueDate, day))) / term));
      let earned: number;
      if (settledOn && settledOn <= asOf) earned = req.discountPiastres;
      else if (wo) earned = until(wo.valueDate);
      else earned = until(asOf);
      post(code('unearnedDiscount'), code('discountIncome'), earned);
      if (wo) post(code('unearnedDiscount'), code('creditLosses'), req.discountPiastres - earned);

      // Funding line: what the bank line carries is its share of the principal still owed.
      if (req.fundingLineId) {
        const outstanding = Math.max(0, A - sum('repayment_principal') - sum('write_off'));
        const drawn = Math.round((outstanding * (req.fundingShareBps ?? 10_000)) / 10_000);
        post(code('operatingBank'), `${code('borrowings')}|${lineAnalytic(req.fundingLineId)}`, drawn);
      }

      // Money received beyond what was applied is owed back to the SME; rebates paid settle it.
      const received = (await this.d.store.bankTransactions.byRequest(req.id))
        .filter((t) => t.status === 'matched' && t.valueDate <= asOf).reduce((a, t) => a + t.amountPiastres, 0);
      const applied = sum('repayment_interest') + sum('repayment_principal') + sum('recovery');
      post(code('collectionBank'), code('rebatesPayable'), Math.max(0, received - applied));
      post(code('rebatesPayable'), code('collectionBank'), sum('rebate'));
    }

    // Money on the collection account that is not (yet) applied to an advance.
    for (const t of await this.d.store.bankTransactions.all()) {
      if (t.valueDate > asOf || t.status === 'matched') continue;
      post(code('collectionBank'), code('suspense'), t.amountPiastres);
    }
    for (const [k, v] of b) if (v === 0) b.delete(k);
    return b;
  }

  private async journaled(upTo?: string): Promise<Balances> {
    const b: Balances = new Map();
    for (const j of await this.d.store.glJournals.all()) {
      if (upTo && j.journalDate > upTo) continue;
      for (const l of j.lines) {
        const k = l.analytic ? `${l.account}|${l.analytic}` : l.account;
        b.set(k, (b.get(k) ?? 0) + l.debit - l.credit);
      }
    }
    return b;
  }

  // --- Daily journal ----------------------------------------------------------------------------------------
  /** Builds the journal for `date` (the difference since the last one) and posts it; retries journals that failed before. */
  async postDay(date: string, actor: string): Promise<{ journal?: GlJournal; retried: number }> {
    if (date > this.d.today()) throw unprocessable('Cannot journal a future day');
    let retried = 0;
    for (const j of await this.d.store.glJournals.byStatus(['pending', 'failed'])) { await this.send(j); retried++; }

    const [snap, done] = await Promise.all([this.snapshot(date), this.journaled()]);
    const keys = [...new Set([...snap.keys(), ...done.keys()])].sort();
    const lines: GlLine[] = [];
    for (const k of keys) {
      const diff = (snap.get(k) ?? 0) - (done.get(k) ?? 0);
      if (!diff) continue;
      const [account, analytic] = k.split('|');
      lines.push({ account, analytic, label: nameOf(account)?.name ?? account, debit: Math.max(0, diff), credit: Math.max(0, -diff) });
    }
    if (!lines.length) return { retried };
    const total = lines.reduce((a, l) => a + l.debit, 0);
    if (total !== lines.reduce((a, l) => a + l.credit, 0)) throw new Error('Journal does not balance: the sub-ledger snapshot is wrong');

    const n = (await this.d.store.glJournals.all()).filter((j) => j.journalDate === date).length + 1;
    const journal: GlJournal = {
      id: this.d.store.newId(), ref: `TQ-GL-${date}-${n}`, journalDate: date, lines, totalPiastres: total,
      linesHash: createHash('sha256').update(JSON.stringify(lines)).digest('hex'), status: 'pending', attempts: 0, createdBy: actor, createdAt: new Date().toISOString(),
    };
    await this.d.store.glJournals.put(journal);
    await this.send(journal);
    await this.d.store.audit.append({ actor, action: 'gl.journal_created', entity: 'gl_journal', entityId: journal.id,
      details: { ref: journal.ref, date, total, lines: lines.length, status: journal.status } });
    return { journal, retried };
  }

  private async send(j: GlJournal) {
    j.attempts++;
    try {
      const { moveId } = await this.d.gl.postJournal({
        ref: j.ref, date: j.journalDate, journalCode: this.d.policy.journalCode, narration: `Tadfuq factoring sub-ledger, daily summary ${j.journalDate}`,
        lines: j.lines.map((l) => ({ accountCode: l.account, analytic: l.analytic, label: l.label, debitPiastres: l.debit, creditPiastres: l.credit })),
      });
      j.status = 'posted'; j.moveId = moveId; j.postedAt = new Date().toISOString(); j.error = undefined;
    } catch (e) {
      j.status = 'failed'; j.error = (e as Error).message;
    }
    await this.d.store.glJournals.put(j);
  }

  // --- Reconciliation ---------------------------------------------------------------------------------------
  /** Sub-ledger vs Odoo per account, and each advance's principal vs the loan core. */
  async reconcile(asOf: string, actor: string): Promise<GlReconciliation> {
    const snap = await this.snapshot(asOf);
    const byCode = new Map<string, number>();
    for (const [k, v] of snap) { const c = k.split('|')[0]; byCode.set(c, (byCode.get(c) ?? 0) + v); }
    const codes = Object.values(ACCOUNTS).map((a) => a.code);
    const gl = await this.d.gl.balances(asOf, codes);
    const accounts = codes.map((c) => ({ account: c, name: nameOf(c)!.name, subledger: byCode.get(c) ?? 0, gl: gl[c] ?? 0, difference: (byCode.get(c) ?? 0) - (gl[c] ?? 0) }))
      .filter((a) => a.subledger || a.gl);

    const loanCore: GlReconciliation['loanCore'] = [];
    for (const req of await this.d.store.factoring.byStatus(['disbursed', 'defaulted'])) {
      if (!req.loanCoreRef || req.kind !== 'factoring') continue;
      const ledger = await this.d.store.ledger.byRequest(req.id);
      const sum = (k: LedgerEntry['kind']) => ledger.filter((e) => e.kind === k).reduce((a, e) => a + e.amountPiastres, 0);
      const ours = Math.max(0, sum('advance') - sum('repayment_principal') - sum('write_off'));
      const theirs = await this.d.loanCore.principalOutstanding(req.loanCoreRef);
      loanCore.push({ reference: req.reference, contractId: req.loanCoreRef, subledger: ours, loanCore: theirs, difference: ours - theirs });
    }

    const unposted = (await this.d.store.glJournals.byStatus(['pending', 'failed'])).filter((j) => j.journalDate <= asOf).length;
    const differences = accounts.some((a) => a.difference) || loanCore.some((l) => l.difference) || unposted > 0;
    const r: GlReconciliation = {
      id: this.d.store.newId(), asOf, status: differences ? 'differences' : 'ok', accounts, loanCore: loanCore.filter((l) => l.difference),
      unpostedJournals: unposted, runBy: actor, createdAt: new Date().toISOString(),
    };
    await this.d.store.glReconciliations.put(r);
    await this.d.store.audit.append({ actor, action: differences ? 'gl.reconciliation_differences' : 'gl.reconciled', entity: 'gl_reconciliation', entityId: r.id,
      details: { asOf, accountsWithDifferences: accounts.filter((a) => a.difference).map((a) => a.account), loanCoreDifferences: r.loanCore.length, unposted } });
    return r;
  }

  /** Trial balance of the sub-ledger on a day, with account names in English and Arabic. */
  async trialBalance(asOf: string) {
    const snap = await this.snapshot(asOf);
    const rows = [...snap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => {
      const [account, analytic] = k.split('|');
      const n = nameOf(account);
      return { account, analytic, name: n?.name, nameAr: n?.nameAr, debit: toEgp(Math.max(0, v)), credit: toEgp(Math.max(0, -v)), balancePiastres: v };
    });
    const dr = rows.reduce((a, r) => a + Math.max(0, r.balancePiastres), 0);
    const cr = rows.reduce((a, r) => a + Math.max(0, -r.balancePiastres), 0);
    return { asOf, rows, totals: { debit: toEgp(dr), credit: toEgp(cr), balanced: dr === cr } };
  }

  async journals(from?: string, to?: string) {
    return (await this.d.store.glJournals.all())
      .filter((j) => (!from || j.journalDate >= from) && (!to || j.journalDate <= to))
      .map((j) => ({ ...j, total: toEgp(j.totalPiastres) }));
  }

  // --- Tadfuq's fee tax invoices ------------------------------------------------------------------------------
  /** Raises a tax invoice in Odoo for the service fee of each advance paid out; Odoo's ETA module submits it. */
  async issueFeeInvoices(): Promise<{ issued: number; failed: number }> {
    if (!this.d.policy.feeInvoices) return { issued: 0, failed: 0 };
    let issued = 0; let failed = 0;
    const retry = (await this.d.store.feeInvoices.all()).filter((f) => f.status !== 'issued');
    const todo: FeeInvoice[] = [...retry];
    for (const req of await this.d.store.factoring.byStatus(FUNDED)) {
      if (req.kind !== 'factoring' || req.feePiastres <= 0 || await this.d.store.feeInvoices.byRequest(req.id)) continue;
      const adv = (await this.d.store.ledger.byRequest(req.id)).find((e) => e.kind === 'advance');
      if (!adv) continue;
      const tax = feeTax(req.feePiastres, this.d.policy.feeTaxBps);
      const now = new Date().toISOString();
      const f: FeeInvoice = {
        id: this.d.store.newId(), requestId: req.id, smeId: req.smeId, ref: `FEE-${req.reference}`, issueDate: adv.valueDate,
        netPiastres: req.feePiastres - tax, taxPiastres: tax, totalPiastres: req.feePiastres, status: 'pending', createdAt: now, updatedAt: now,
      };
      await this.d.store.feeInvoices.put(f);
      todo.push(f);
    }
    for (const f of todo) {
      const req = (await this.d.store.factoring.get(f.requestId))!;
      const sme = (await this.d.store.smes.get(f.smeId))!;
      try {
        const r = await this.d.gl.createFeeInvoice({
          ref: f.ref, date: f.issueDate,
          partner: { taxRegistrationNo: sme.taxRegistrationNo, name: sme.legalName, address: sme.registeredAddress },
          lines: [{ label: `Service fee, advance ${req.reference}`, labelAr: `رسوم خدمة، تمويل ${req.reference}`, accountCode: code('feeIncome'),
            amountPiastres: f.netPiastres, taxBps: this.d.policy.feeTaxBps }],
        });
        Object.assign(f, { status: 'issued', odooInvoiceId: r.invoiceId, number: r.number, error: undefined });
        issued++;
        await this.d.store.audit.append({ actor: 'system:jobs', action: 'fee_invoice.issued', entity: 'factoring_request', entityId: req.id, details: { number: r.number, total: f.totalPiastres } });
      } catch (e) {
        f.status = 'failed'; f.error = (e as Error).message; failed++;
      }
      await this.d.store.feeInvoices.put(f);
    }
    return { issued, failed };
  }

  /** Follows issued invoices until the ETA accepts or rejects them. */
  async refreshEtaStatus(): Promise<{ checked: number; valid: number; problems: number }> {
    let checked = 0; let valid = 0; let problems = 0;
    for (const f of (await this.d.store.feeInvoices.all()).filter((x) => x.status === 'issued' && x.etaStatus !== 'valid' && x.odooInvoiceId)) {
      const s = await this.d.gl.invoiceStatus(f.odooInvoiceId!);
      checked++;
      f.etaUuid = s.etaUuid ?? f.etaUuid; f.etaStatus = s.etaStatus ?? f.etaStatus;
      if (f.etaStatus === 'valid') valid++;
      if (f.etaStatus === 'invalid' || f.etaStatus === 'rejected') {
        problems++;
        await this.d.store.audit.append({ actor: 'system:jobs', action: 'fee_invoice.eta_problem', entity: 'factoring_request', entityId: f.requestId, details: { number: f.number, etaStatus: f.etaStatus } });
      }
      await this.d.store.feeInvoices.put(f);
    }
    return { checked, valid, problems };
  }

  async feeInvoicesFor(smeId: string) {
    const out = [];
    for (const f of (await this.d.store.feeInvoices.bySme(smeId)).filter((x) => x.status === 'issued')) {
      const req = await this.d.store.factoring.get(f.requestId);
      out.push({ id: f.id, number: f.number, reference: req?.reference, issueDate: f.issueDate, net: toEgp(f.netPiastres), tax: toEgp(f.taxPiastres),
        total: toEgp(f.totalPiastres), etaUuid: f.etaUuid, etaStatus: f.etaStatus ?? 'pending' });
    }
    return out.reverse();
  }

  async feeInvoicePdf(smeId: string, id: string) {
    const f = await this.d.store.feeInvoices.get(id);
    if (!f || f.smeId !== smeId || f.status !== 'issued') throw notFound('Invoice');
    return { pdf: await this.d.gl.invoicePdf(f.odooInvoiceId!), number: f.number! };
  }

  /** The daily job journals yesterday. */
  static journalDateFor(today: string) {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  }
}
