import type { BankFeed } from '../../adapters/bank-feed.js';
import { MockBankFeed } from '../../adapters/bank-feed.js';
import type { EsignProvider } from '../../adapters/esign.js';
import type { FactoringRegistry } from '../../adapters/fra-registry.js';
import type { LoanCore } from '../../adapters/loan-core.js';
import type { PaymentProvider } from '../../adapters/payments.js';
import type { SmsProvider } from '../../adapters/sms.js';
import type { CreditPolicy } from '../../config/index.js';
import type { Advance, AdvancePayment, Dilution } from '../../domain/platform.js';
import type { Invoice, Sme, User } from '../../domain/types.js';
import { addBusinessDays } from '../../lib/business-days.js';
import { addDays, daysBetween } from '../../lib/dates.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { applyBps, toEgp } from '../../lib/money.js';
import { smsText, type SmsKey } from '../../lib/sms-text.js';
import type { Store } from '../../repositories/store.js';
import type { PlatformPolicy } from '../applications/application-service.js';
import { assessInvoice, netAmount } from '../credit/scoring.js';
import type { InvoiceService } from '../invoices/invoice-service.js';
import { AGREEMENT_VERSION, agreementTexts } from './agreement.js';
import { allocate, balancesAt, type Balances } from './balances.js';

/**
 * Financing invoices under either model, from choosing invoices to repayment:
 *  choose → term → review (quote + agreement) → sign (hold + e-signature code;
 *  FRA registry freeze) → payout (prepared by one person, approved by another)
 *  → active → repaid / overdue → default; dilution when an invoice is cancelled
 *  or credited. Status changes, reminders and defaults run in `refresh`.
 */

export type IneligibleCode =
  | 'past_due' | 'due_too_far' | 'below_minimum' | 'buyer_not_approved' | 'cancelled' | 'financed_elsewhere'
  | 'not_on_registry' | 'buyer_limit' | 'group_limit' | 'already_financed' | 'paid' | 'credit_risk';

export interface Eligibility { invoice: Invoice & { net: number; counterparty?: string }; eligible: boolean; reasons: { code: IneligibleCode; text: string }[] }

const OPEN: Advance['status'][] = ['paying_out', 'active', 'overdue'];
const QUOTE_MINUTES = 30;

export class AdvanceService {
  constructor(
    private readonly store: Store,
    private readonly invoices: InvoiceService,
    private readonly registry: FactoringRegistry,
    private readonly loanCore: LoanCore,
    private readonly payments: PaymentProvider,
    private readonly esign: EsignProvider,
    private readonly sms: SmsProvider,
    private readonly bankFeed: BankFeed,
    private readonly policy: PlatformPolicy,
    private readonly credit: CreditPolicy,
    private readonly today: () => string,
    private readonly demo = false,
  ) {}

  // --- What the client can finance --------------------------------------------------------------
  outstandingPrincipal(smeId: string, asOf = this.today()) {
    return this.store.advances.bySme(smeId).filter((a) => OPEN.includes(a.status))
      .reduce((s, a) => s + (a.status === 'paying_out' ? a.advancePiastres : balancesAt(a, asOf).principalOutstanding), 0);
  }

  available(sme: Sme, asOf = this.today()) {
    const limit = sme.terms?.creditLimitPiastres ?? 0;
    const used = this.outstandingPrincipal(sme.id, asOf);
    const blocked = sme.status !== 'active' || Boolean(sme.financingPaused);
    return { limit, used, available: blocked ? 0 : Math.max(0, limit - used), blocked };
  }

  /** Advance outstanding against each buyer, pro rata to the invoices in each advance. */
  buyerExposure(counterpartyIds: Set<string>, asOf = this.today()) {
    let total = 0;
    for (const a of this.store.advances.all().filter((x) => OPEN.includes(x.status))) {
      const principal = a.status === 'paying_out' ? a.advancePiastres : balancesAt(a, asOf).principalOutstanding;
      const sum = a.invoiceNets.reduce((s, n) => s + n.netPiastres, 0) || 1;
      for (const n of a.invoiceNets) if (counterpartyIds.has(n.counterpartyId)) total += Math.round((principal * n.netPiastres) / sum);
    }
    return total;
  }

  async eligibility(sme: Sme, asOf = this.today()): Promise<Eligibility[]> {
    const all = this.store.invoices.bySme(sme.id);
    const adjustments = all.filter((i) => i.docType !== 'I');
    const inOpenAdvance = new Set(this.store.advances.bySme(sme.id).filter((a) => OPEN.includes(a.status)).flatMap((a) => a.invoiceIds));
    const out: Eligibility[] = [];
    for (const inv of all.filter((i) => i.direction === 'receivable' && i.docType === 'I')) {
      const net = netAmount(inv, adjustments);
      const buyer = this.store.counterparties.get(inv.counterpartyId);
      const reasons: Eligibility['reasons'] = [];
      const add = (code: IneligibleCode, text: string) => reasons.push({ code, text });
      if (inOpenAdvance.has(inv.id)) add('already_financed', 'Already financed by Tadfuq');
      else if (inv.paidAt) add('paid', 'Already paid');
      else {
        if (inv.etaStatus === 'Cancelled' || inv.etaStatus === 'Rejected') add('cancelled', 'Cancelled on the e-invoicing portal');
        const days = daysBetween(asOf, inv.dueDate);
        if (days < 0) add('past_due', 'Past its due date');
        if (days > this.policy.maxDaysToDue) add('due_too_far', `Due in more than ${this.policy.maxDaysToDue} days`);
        if (net < this.policy.minInvoicePiastres) add('below_minimum', `Below EGP ${toEgp(this.policy.minInvoicePiastres).toLocaleString('en')}`);
        if (!buyer || buyer.blocked || buyer.approved === false || buyer.watchlist) add('buyer_not_approved', 'This client isn\'t approved for financing');
        const reg = await this.registry.check(inv.etaUuid);
        if (reg.alreadyFinanced) add('financed_elsewhere', 'Already financed elsewhere (FRA invoice registry)');
        else if (reg.registered === false) add('not_on_registry', 'Not on the FRA invoice registry yet');
        if (buyer && !reasons.length) {
          const limit = buyer.limitPiastres ?? this.policy.buyerDefaultLimitPiastres;
          const advance = applyBps(net, sme.terms?.advanceRateBps ?? this.policy.defaultAdvanceRateBps);
          if (this.buyerExposure(new Set([buyer.id]), asOf) + advance > limit) add('buyer_limit', 'We\'ve reached our limit for this client');
          else if (buyer.group) {
            const group = new Set(this.store.counterparties.all().filter((c) => c.group === buyer.group).map((c) => c.id));
            if (this.buyerExposure(group, asOf) + advance > limit * 2) add('group_limit', 'We\'ve reached our limit for this group of related clients');
          }
        }
      }
      out.push({ invoice: { ...inv, net: toEgp(net), counterparty: buyer?.legalName }, eligible: reasons.length === 0, reasons });
    }
    return out.sort((a, b) => a.invoice.dueDate.localeCompare(b.invoice.dueDate));
  }

  // --- Quote ----------------------------------------------------------------------------------
  async preview(sme: Sme, invoiceIds: string[], asOf = this.today()) {
    const { picked, total, latestDue } = await this.pick(sme, invoiceIds, asOf);
    const terms = this.requireTerms(sme);
    const avail = this.available(sme, asOf);
    if (terms.model === 'factoring') {
      const f = this.factoringNumbers(sme, picked, asOf);
      return { model: 'factoring' as const, total: toEgp(total), available: toEgp(avail.available), overLimit: f.advance > avail.available, repayDate: latestDue,
        advance: toEgp(f.advance), discount: toEgp(f.discount), fee: toEgp(f.fee), receive: toEgp(f.advance - f.discount - f.fee),
        remainder: toEgp(total - f.advance), grades: f.rows.map((r) => ({ invoiceId: r.invoiceId, grade: r.grade, advanceRateBps: r.advanceRateBps, annualRateBps: r.annualRateBps, eligible: r.eligible, reasons: r.reasons })) };
    }
    const advance = applyBps(total, terms.advanceRateBps);
    const options = terms.termsDays.map((d) => {
      const fee = Math.round((advance * terms.monthlyFeeBps * d) / (10_000 * 30));
      return { termDays: d, fee: toEgp(fee), repay: toEgp(advance + fee), repayDate: addDays(asOf, d) };
    });
    const recommended = (terms.termsDays.find((d) => addDays(asOf, d) >= latestDue) ?? Math.max(...terms.termsDays));
    return { model: 'advance' as const, total: toEgp(total), advance: toEgp(advance), advanceRateBps: terms.advanceRateBps, monthlyFeeBps: terms.monthlyFeeBps,
      available: toEgp(avail.available), overLimit: advance > avail.available, latestDue, recommended, options };
  }

  async createQuote(sme: Sme, user: User, input: { invoiceIds: string[]; termDays?: number; attest: boolean }, actor: string): Promise<Advance> {
    if (!input.attest) throw unprocessable('Confirm that the invoices are genuine, unpaid and not financed or pledged elsewhere');
    const asOf = this.today();
    const terms = this.requireTerms(sme);
    const { picked, total, latestDue } = await this.pick(sme, input.invoiceIds, asOf);
    const avail = this.available(sme, asOf);
    let advance: Advance;
    const base = {
      id: this.store.newId(), ref: this.store.nextRef('advance'), smeId: sme.id, invoiceIds: picked.map((p) => p.id),
      invoiceNets: picked.map((p) => ({ invoiceId: p.id, netPiastres: p.netPiastres, counterpartyId: p.counterpartyId })),
      invoiceTotalPiastres: total, status: 'quoted' as const, quoteExpiresAt: new Date(Date.now() + QUOTE_MINUTES * 60_000).toISOString(),
      agreementVersion: AGREEMENT_VERSION, registryFreezeRefs: [], payments: [], dilutions: [], remindersSent: [],
      lateInterestRateMonthlyBps: terms.lateInterestMonthlyBps, createdAt: new Date().toISOString(),
    };
    if (terms.model === 'advance') {
      const termDays = input.termDays ?? 0;
      if (!terms.termsDays.includes(termDays)) throw unprocessable(`Choose a term of ${terms.termsDays.join(', ')} days`);
      const adv = applyBps(total, terms.advanceRateBps);
      advance = { ...base, model: 'advance', advanceRateBps: terms.advanceRateBps, advancePiastres: adv, termDays, monthlyFeeBps: terms.monthlyFeeBps,
        feePiastres: Math.round((adv * terms.monthlyFeeBps * termDays) / (10_000 * 30)), discountPiastres: 0, assessmentIds: [], repayDate: addDays(asOf, termDays) };
    } else {
      const f = this.factoringNumbers(sme, picked, asOf, actor);
      const bad = f.rows.filter((r) => !r.eligible);
      if (bad.length) throw new AppError(422, 'not_eligible', bad.map((r) => r.reasons.join('; ')).join(' · '));
      advance = { ...base, model: 'factoring', advanceRateBps: Math.round((f.advance * 10_000) / total), advancePiastres: f.advance, termDays: daysBetween(asOf, latestDue),
        monthlyFeeBps: 0, feePiastres: f.fee, discountPiastres: f.discount, annualRateBps: f.rows[0]?.annualRateBps, grade: f.rows.map((r) => r.grade).sort().at(-1),
        assessmentIds: f.assessmentIds, repayDate: latestDue };
    }
    if (advance.advancePiastres > avail.available) throw new AppError(422, 'over_limit', `This is more than the EGP ${toEgp(avail.available).toLocaleString('en')} available to you`);
    this.store.advances.put(advance);
    this.store.audit.append({ actor, action: 'advance.quoted', entity: 'advance', entityId: advance.id, details: { ref: advance.ref, model: advance.model, advance: toEgp(advance.advancePiastres), termDays: advance.termDays, signer: user.id } });
    return advance;
  }

  agreement(advance: Advance, signerName: string) {
    const sme = this.store.smes.get(advance.smeId)!;
    const invs = advance.invoiceNets.map((n) => {
      const i = this.store.invoices.get(n.invoiceId)!;
      return { ...i, net: n.netPiastres, counterpartyName: this.store.counterparties.get(i.counterpartyId)?.legalName };
    });
    return agreementTexts({ advance, sme, invoices: invs, signerName, collectionIban: this.policy.collectionIban });
  }

  // --- Signing ---------------------------------------------------------------------------------
  async requestSigningCode(advance: Advance, user: User, lang: 'en' | 'ar', actor: string) {
    await this.recheck(advance, actor);
    const { sha256 } = this.agreement(advance, user.fullName);
    const r = await this.esign.requestCode({ mobile: user.mobile, agreementSha256: sha256, documentRef: advance.ref, lang });
    advance.signingRequestRef = r.requestRef;
    this.store.advances.put(advance);
    this.store.audit.append({ actor, action: 'advance.signing_code_sent', entity: 'advance', entityId: advance.id, details: { provider: this.esign.name } });
    return { devCode: r.devCode, agreementSha256: sha256 };
  }

  async sign(advance: Advance, user: User, input: { code: string; lang: 'en' | 'ar'; agreementSha256: string }, ctx: { ip: string; device: string }, actor: string): Promise<Advance> {
    if (advance.status !== 'quoted') throw conflict(`Advance is ${advance.status}`);
    if (!advance.signingRequestRef) throw unprocessable('Ask for a signing code first');
    await this.recheck(advance, actor);
    const { sha256 } = this.agreement(advance, user.fullName);
    if (sha256 !== input.agreementSha256) throw new AppError(409, 'review_again', 'The agreement changed: review it again');
    const r = await this.esign.sign(advance.signingRequestRef, input.code, sha256);
    if (!r.ok) throw new AppError(422, 'signing_failed', r.reason ?? 'Signing failed');

    // Freeze every invoice on the FRA registry in Tadfuq's favour; if one fails, release the rest and stop.
    const refs: string[] = [];
    try {
      for (const id of advance.invoiceIds) {
        const inv = this.store.invoices.get(id)!;
        refs.push((await this.registry.freeze(inv.etaUuid, advance.ref, addDays(advance.repayDate, 120))).freezeRef);
      }
    } catch (e) {
      for (const ref of refs) await this.registry.release(ref);
      advance.status = 'cancelled'; advance.cancelReason = 'An invoice is held by another factor on the FRA registry'; advance.cancelledAt = new Date().toISOString();
      this.store.advances.put(advance);
      throw new AppError(409, 'review_again', 'An invoice is now held on the FRA registry by another factor: nothing was signed. Review again.');
    }
    advance.registryFreezeRefs = refs;
    advance.signature = {
      provider: this.esign.name, ref: r.signatureRef!, at: new Date().toISOString(), ip: ctx.ip, device: ctx.device.slice(0, 160), lang: input.lang,
      agreementSha256: sha256, signerName: user.fullName, signerMobile: user.mobile,
    };
    advance.status = 'paying_out';
    advance.signingRequestRef = undefined;
    this.store.advances.put(advance);
    this.store.audit.append({ actor, action: 'advance.signed', entity: 'advance', entityId: advance.id, details: { ref: advance.ref, signatureRef: r.signatureRef, agreementSha256: sha256, freezes: refs } });
    await this.notifyCompany(advance.smeId, 'signed', { ref: advance.ref });
    return advance;
  }

  /** Before signing: quote still valid, every invoice still eligible. Otherwise nothing is signed. */
  private async recheck(advance: Advance, actor: string) {
    if (advance.status !== 'quoted') throw conflict(`Advance is ${advance.status}`);
    const fail = async (why: string) => {
      advance.status = 'cancelled'; advance.cancelReason = why; advance.cancelledAt = new Date().toISOString();
      this.store.advances.put(advance);
      this.store.audit.append({ actor, action: 'advance.quote_withdrawn', entity: 'advance', entityId: advance.id, details: { why } });
      throw new AppError(409, 'review_again', `${why}: review again. Nothing was signed.`);
    };
    if (Date.parse(advance.quoteExpiresAt) < Date.now()) await fail('The quote has expired');
    const sme = this.store.smes.get(advance.smeId)!;
    const el = await this.eligibility(sme);
    for (const id of advance.invoiceIds) {
      const e = el.find((x) => x.invoice.id === id);
      if (!e || !e.eligible) await fail(`Invoice ${e?.invoice.internalId ?? id} can no longer be financed (${e?.reasons[0]?.text ?? 'changed'})`);
      if (e && Math.round(e.invoice.net * 100) !== advance.invoiceNets.find((n) => n.invoiceId === id)!.netPiastres) await fail(`Invoice ${e.invoice.internalId} changed`);
    }
  }

  // --- Payout (maker-checker) --------------------------------------------------------------------
  preparePayout(advance: Advance, actor: string): Advance {
    if (advance.status !== 'paying_out') throw conflict(`Advance is ${advance.status}`);
    advance.payout = { preparedBy: actor, preparedAt: new Date().toISOString() };
    this.store.advances.put(advance);
    this.store.audit.append({ actor, action: 'payout.prepared', entity: 'advance', entityId: advance.id, details: { ref: advance.ref } });
    return advance;
  }

  async approvePayout(advance: Advance, actor: string, bankRef?: string): Promise<Advance> {
    if (advance.status !== 'paying_out' || !advance.payout) throw conflict('Prepare the payout first');
    if (advance.payout.preparedBy === actor) throw new AppError(403, 'four_eyes', 'The person who prepared the payout can\'t approve it');
    const sme = this.store.smes.get(advance.smeId)!;
    const acc = sme.payoutAccount;
    if (!acc) throw unprocessable('No payout account on file');
    if (acc.status !== 'verified' && !this.demo) throw unprocessable('The payout account is not verified yet');
    const amount = this.payoutAmount(advance);
    const today = this.today();
    const transfer = await this.payments.submitTransfer({
      reference: advance.ref, debit: { kind: 'tadfuq_credit_line', lineId: 'LINE-1' }, creditIban: acc.iban, beneficiaryName: acc.holder,
      amountPiastres: amount, narrative: `Tadfuq ${advance.ref}`, executionDate: today,
    });
    if (transfer.status !== 'accepted') throw new AppError(502, 'transfer_rejected', transfer.reason ?? 'The bank rejected the transfer');
    const booking = await this.loanCore.book({
      externalRef: advance.ref, smeId: sme.id, product: 'factoring', principalPiastres: advance.advancePiastres, discountPiastres: advance.discountPiastres,
      feePiastres: advance.feePiastres, disbursementDate: today, maturityDate: advance.repayDate,
      collateral: advance.invoiceNets.map((n) => ({ etaInvoiceUuid: this.store.invoices.get(n.invoiceId)!.etaUuid, amountPiastres: n.netPiastres })),
    });
    advance.payout = { ...advance.payout, approvedBy: actor, approvedAt: new Date().toISOString(), bankRef: bankRef ?? transfer.providerRef, paidOutAt: today };
    // The advance model's term runs from the payout date.
    if (advance.model === 'advance') advance.repayDate = addDays(today, advance.termDays);
    advance.status = 'active';
    this.store.advances.put(advance);
    this.store.audit.append({ actor, action: 'payout.approved', entity: 'advance', entityId: advance.id, details: { ref: advance.ref, amount: toEgp(amount), bankRef: advance.payout.bankRef, contract: booking.contractId, preparedBy: advance.payout.preparedBy } });
    if (this.bankFeed instanceof MockBankFeed && this.demo) {
      this.bankFeed.addCredit(acc.iban, { valueDate: today, amountPiastres: amount, payerName: 'Tadfuq', reference: advance.ref });
    }
    const b = balancesAt(advance, today);
    await this.notifyCompany(advance.smeId, advance.model === 'advance' ? 'paidOut' : 'paidOutFactoring',
      { ref: advance.ref, amount: toEgp(amount).toLocaleString('en'), repay: toEgp(b.scheduledRepay).toLocaleString('en'), date: advance.repayDate });
    return advance;
  }

  async cancel(advance: Advance, reason: string, actor: string): Promise<Advance> {
    if (advance.status === 'quoted') { advance.status = 'cancelled'; advance.cancelReason = reason; advance.cancelledAt = new Date().toISOString(); this.store.advances.put(advance); return advance; }
    if (advance.status !== 'paying_out') throw conflict('Only advances not yet paid out can be cancelled');
    for (const ref of advance.registryFreezeRefs) await this.registry.release(ref);
    advance.status = 'cancelled'; advance.cancelReason = reason; advance.cancelledAt = new Date().toISOString();
    this.store.advances.put(advance);
    this.store.audit.append({ actor, action: 'advance.cancelled', entity: 'advance', entityId: advance.id, details: { ref: advance.ref, reason } });
    await this.notifyCompany(advance.smeId, 'cancelled', { ref: advance.ref });
    return advance;
  }

  payoutAmount(a: Advance) { return a.model === 'advance' ? a.advancePiastres : a.advancePiastres - a.discountPiastres - a.feePiastres; }

  // --- Repayment ------------------------------------------------------------------------------
  async recordPayment(advance: Advance, input: { amountPiastres: number; date: string; bankRef: string }, actor: string): Promise<Advance> {
    if (!['active', 'overdue'].includes(advance.status)) throw conflict(`Advance is ${advance.status}`);
    if (input.amountPiastres <= 0) throw unprocessable('Enter an amount');
    const { split, overpaid, balances } = allocate(advance, input.amountPiastres, input.date);
    if (overpaid > 100) throw new AppError(422, 'overpayment', `That is more than the EGP ${toEgp(balances.settleToday).toLocaleString('en')} that settles the advance`);
    const payment: AdvancePayment = { id: this.store.newId(), at: input.date, amountPiastres: input.amountPiastres - overpaid, bankRef: input.bankRef, split, recordedBy: actor };
    advance.payments.push(payment);
    let dl = split.dilution;
    for (const d of advance.dilutions.filter((x) => x.status === 'to_repay' || x.status === 'overdue')) {
      const x = Math.min(dl, d.amountPiastres - d.paidPiastres);
      d.paidPiastres += x; dl -= x;
      if (d.paidPiastres >= d.amountPiastres) d.status = 'repaid';
    }
    const after = balancesAt(advance, input.date);
    this.store.audit.append({ actor, action: 'advance.payment_recorded', entity: 'advance', entityId: advance.id, details: { ref: advance.ref, amount: toEgp(payment.amountPiastres), split, bankRef: input.bankRef } });
    if (after.settleToday <= 0) {
      advance.status = 'repaid';
      advance.repaidAt = input.date;
      for (const ref of advance.registryFreezeRefs) await this.registry.release(ref);
      for (const d of advance.dilutions.filter((x) => x.status !== 'repaid')) d.status = 'closed';
      if (advance.model === 'factoring') for (const id of advance.invoiceIds) { const inv = this.store.invoices.get(id); if (inv && !inv.paidAt) this.store.invoices.put({ ...inv, paidAt: input.date }); }
      this.store.audit.append({ actor, action: 'advance.repaid', entity: 'advance', entityId: advance.id, details: { ref: advance.ref } });
      await this.notifyCompany(advance.smeId, 'repaid', { ref: advance.ref });
      // Paying the defaulted advance in full ends the pause on new financing.
      if (advance.inDefault) this.liftDefaultIfClear(advance.smeId, actor);
    } else if (advance.status === 'overdue' && after.daysPastDue === 0) {
      advance.status = 'active';
    }
    this.store.advances.put(advance);
    return advance;
  }

  // --- Dilution --------------------------------------------------------------------------------
  /** After an ETA sync: an invoice in a paid-out advance that was cancelled or credited creates a claim. */
  async detectDilutions(sme: Sme, actor: string): Promise<Dilution[]> {
    const created: Dilution[] = [];
    const all = this.store.invoices.bySme(sme.id);
    const adjustments = all.filter((i) => i.docType !== 'I');
    for (const a of this.store.advances.bySme(sme.id).filter((x) => ['active', 'overdue'].includes(x.status))) {
      const sum = a.invoiceNets.reduce((s, n) => s + n.netPiastres, 0);
      for (const n of a.invoiceNets) {
        const inv = this.store.invoices.get(n.invoiceId)!;
        const nowNet = inv.etaStatus === 'Cancelled' ? 0 : netAmount(inv, adjustments);
        const already = a.dilutions.filter((d) => d.invoiceId === inv.id).reduce((s, d) => s + d.amountPiastres, 0);
        const lost = n.netPiastres - nowNet;
        const claim = Math.round((a.advancePiastres * lost) / sum) - already;
        if (lost <= 0 || claim <= 0) continue;
        const d: Dilution = {
          id: this.store.newId(), invoiceId: inv.id, internalId: inv.internalId, reason: inv.etaStatus === 'Cancelled' ? 'cancelled' : 'credited',
          amountPiastres: claim, dueDate: addBusinessDays(this.today(), 5), paidPiastres: 0, status: 'to_repay', createdAt: new Date().toISOString(),
        };
        a.dilutions.push(d);
        created.push(d);
        this.store.advances.put(a);
        this.store.audit.append({ actor, action: 'dilution.recorded', entity: 'advance', entityId: a.id, details: { ref: a.ref, invoice: inv.internalId, amount: toEgp(claim), dueDate: d.dueDate, reason: d.reason } });
        await this.notifyCompany(sme.id, 'dilution', { invoice: inv.internalId ?? '', reason: d.reason, amount: toEgp(claim).toLocaleString('en'), date: d.dueDate, ref: a.ref },
          (lang) => (lang === 'ar' ? (d.reason === 'credited' ? 'خُفضت بإشعار دائن' : 'أُلغيت') : d.reason));
      }
    }
    return created;
  }

  // --- Daily job: statuses, reminders, defaults ------------------------------------------------
  async refresh(asOf = this.today(), actor = 'system:jobs') {
    for (const a of this.store.advances.all()) {
      if (a.status === 'quoted' && Date.parse(a.quoteExpiresAt) < Date.now() - 24 * 3_600_000) {
        a.status = 'cancelled'; a.cancelReason = 'Quote expired'; a.cancelledAt = new Date().toISOString(); this.store.advances.put(a); continue;
      }
      if (!['active', 'overdue'].includes(a.status)) continue;
      const b = balancesAt(a, asOf);
      let changed = false;
      for (const d of a.dilutions) if (d.status === 'to_repay' && d.dueDate < asOf) { d.status = 'overdue'; changed = true; }
      if (a.status === 'active' && b.daysPastDue > 0) { a.status = 'overdue'; changed = true; this.store.audit.append({ actor, action: 'advance.overdue', entity: 'advance', entityId: a.id, details: { ref: a.ref } }); }
      // Reminders: 3 days before, on the day, 1 and 7 days after.
      const toDue = daysBetween(asOf, b.effectiveDue);
      const key = toDue === 3 ? 'before3' : toDue === 0 ? 'due' : toDue === -1 ? 'after1' : toDue === -7 ? 'after7' : undefined;
      if (key && !a.remindersSent.includes(key) && b.settleToday > 0) {
        a.remindersSent.push(key); changed = true;
        await this.notifyCompany(a.smeId, toDue >= 0 ? 'reminderBefore' : 'overdue', { ref: a.ref, amount: toEgp(toDue >= 0 ? b.settleToday || b.scheduledRepay : b.dueToday).toLocaleString('en'), date: b.effectiveDue });
      }
      if (changed) this.store.advances.put(a);
      if (!a.inDefault && b.daysPastDue >= 90) await this.declareDefault(a.id, 'Unpaid 90 days after the repayment date', actor);
    }
  }

  async declareDefault(advanceId: string, reason: string, actor: string) {
    const a = this.get(advanceId);
    if (a.inDefault) return a;
    const at = new Date().toISOString();
    a.inDefault = { at, reason };
    this.store.advances.put(a);
    const sme = this.store.smes.get(a.smeId)!;
    sme.financingPaused = { at, reason: `${a.ref} in default` };
    this.store.smes.put(sme);
    for (const other of this.store.advances.bySme(a.smeId).filter((x) => x.id !== a.id && ['active', 'overdue'].includes(x.status) && !x.accelerated)) {
      other.accelerated = { at, byAdvanceId: a.id, byRef: a.ref };
      this.store.advances.put(other);
    }
    for (const n of a.invoiceNets) {
      const c = this.store.counterparties.get(n.counterpartyId);
      if (c && !c.watchlist) this.store.counterparties.put({ ...c, watchlist: true });
    }
    this.store.audit.append({ actor, action: 'advance.defaulted', entity: 'advance', entityId: a.id, details: { ref: a.ref, reason, provision: '100%' } });
    await this.notifyCompany(a.smeId, 'defaulted', { ref: a.ref });
    return a;
  }

  private liftDefaultIfClear(smeId: string, actor: string) {
    const stillDefault = this.store.advances.bySme(smeId).some((x) => x.inDefault && x.status !== 'repaid');
    if (stillDefault) return;
    const sme = this.store.smes.get(smeId)!;
    sme.financingPaused = undefined;
    this.store.smes.put(sme);
    this.store.audit.append({ actor, action: 'company.financing_resumed', entity: 'sme', entityId: smeId, details: {} });
  }

  // --- Views ------------------------------------------------------------------------------------
  view(a: Advance, asOf = this.today()) {
    const b: Balances = balancesAt(a, asOf);
    const e = (p: number) => toEgp(p);
    const invoices = a.invoiceNets.map((n) => {
      const i = this.store.invoices.get(n.invoiceId)!;
      return { id: i.id, internalId: i.internalId, etaUuid: i.etaUuid, dueDate: i.dueDate, net: e(n.netPiastres), counterparty: this.store.counterparties.get(i.counterpartyId)?.legalName, etaStatus: i.etaStatus };
    });
    return {
      id: a.id, ref: a.ref, model: a.model, status: a.status, inDefault: a.inDefault, accelerated: a.accelerated,
      invoices, invoiceTotal: e(a.invoiceTotalPiastres), advanceRateBps: a.advanceRateBps, advance: e(a.advancePiastres),
      termDays: a.termDays, monthlyFeeBps: a.monthlyFeeBps, fee: e(a.feePiastres), discount: e(a.discountPiastres), annualRateBps: a.annualRateBps, grade: a.grade,
      payout: e(this.payoutAmount(a)), repayDate: a.repayDate, quoteExpiresAt: a.quoteExpiresAt, createdAt: a.createdAt,
      signature: a.signature && { provider: a.signature.provider, ref: a.signature.ref, at: a.signature.at, lang: a.signature.lang, agreementSha256: a.signature.agreementSha256, signerName: a.signature.signerName },
      paidOutAt: a.payout?.paidOutAt, payoutBankRef: a.payout?.bankRef, payoutPrepared: Boolean(a.payout?.preparedAt), registryFreezeRefs: a.registryFreezeRefs,
      payments: a.payments.map((p) => ({ id: p.id, at: p.at, amount: e(p.amountPiastres), bankRef: p.bankRef, split: { dilution: e(p.split.dilution), lateInterest: e(p.split.lateInterest), fee: e(p.split.fee), principal: e(p.split.principal) } })),
      dilutions: a.dilutions.map((d) => ({ ...d, amount: e(d.amountPiastres), paid: e(d.paidPiastres), status: d.status === 'to_repay' && d.dueDate < asOf ? 'overdue' : d.status })),
      balances: {
        principalOutstanding: e(b.principalOutstanding), feeAccrued: e(b.feeAccrued), feeOutstanding: e(b.feeOutstanding),
        lateInterestAccrued: e(b.lateInterestAccrued), lateInterestPaid: e(b.lateInterestAccrued - b.lateInterestOutstanding), lateInterestOutstanding: e(b.lateInterestOutstanding),
        lateInterestDays: b.lateInterestDays, lateSince: b.lateSince, lateRateMonthlyBps: a.lateInterestRateMonthlyBps,
        dilutionOutstanding: e(b.dilutionOutstanding), settleToday: e(b.settleToday), scheduledRepay: e(b.scheduledRepay), effectiveDue: b.effectiveDue,
        daysPastDue: b.daysPastDue, dueToday: e(b.dueToday), paid: e(b.paid), daysToDue: daysBetween(asOf, b.effectiveDue),
      },
      howToRepay: { bank: this.policy.collectionBank, iban: this.policy.collectionIban, reference: a.ref },
    };
  }

  async home(sme: Sme, asOf = this.today()) {
    const avail = this.available(sme, asOf);
    const el = await this.eligibility(sme, asOf);
    const ready = el.filter((x) => x.eligible);
    const readyTotal = ready.reduce((s, x) => s + x.invoice.net, 0);
    const rate = sme.terms?.advanceRateBps ?? this.policy.defaultAdvanceRateBps;
    const advances = this.store.advances.bySme(sme.id).filter((a) => a.status !== 'quoted').sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const open = advances.filter((a) => ['active', 'overdue'].includes(a.status)).map((a) => this.view(a, asOf));
    const next = [...open].sort((a, b) => (b.balances.dueToday > 0 ? 1 : 0) - (a.balances.dueToday > 0 ? 1 : 0) || a.balances.effectiveDue.localeCompare(b.balances.effectiveDue))[0];
    return {
      limit: toEgp(avail.limit), used: toEgp(avail.used), available: toEgp(avail.available), paused: sme.financingPaused, status: sme.status,
      ready: { count: ready.length, total: readyTotal, approxReceive: Math.min(toEgp(avail.available), Math.round((readyTotal * rate) / 10_000)) },
      readyList: ready.slice(0, 6).map((x) => x.invoice),
      cashOnTheWay: advances.filter((a) => a.status === 'paying_out').map((a) => ({ ref: a.ref, id: a.id, amount: toEgp(this.payoutAmount(a)), signedAt: a.signature?.at })),
      nextRepayment: next && { id: next.id, ref: next.ref, model: next.model, date: next.balances.effectiveDue, daysLeft: next.balances.daysToDue, amount: next.balances.scheduledRepay - next.balances.paid,
        settleToday: next.balances.settleToday, dueToday: next.balances.dueToday, overdue: next.status === 'overdue', lateInterest: next.balances.lateInterestOutstanding },
      inDefault: advances.filter((a) => a.inDefault && a.status !== 'repaid').map((a) => ({ id: a.id, ref: a.ref })),
      recent: advances.slice(0, 5).map((a) => this.view(a, asOf)),
      payoutAccount: sme.payoutAccount && { status: sme.payoutAccount.status, last4: sme.payoutAccount.iban.slice(-4), testRef: sme.payoutAccount.testRef },
      terms: sme.terms && { ...sme.terms, creditLimit: toEgp(sme.terms.creditLimitPiastres) },
    };
  }

  get(id: string): Advance {
    const a = this.store.advances.get(id);
    if (!a) throw notFound('Advance');
    return a;
  }

  // --- internals -------------------------------------------------------------------------------
  private requireTerms(sme: Sme) {
    if (sme.status !== 'active' || !sme.terms) throw new AppError(409, 'not_active', 'Financing opens once your application is approved');
    if (sme.financingPaused) throw new AppError(409, 'paused', 'New financing is paused on your account');
    return sme.terms;
  }

  private async pick(sme: Sme, invoiceIds: string[], asOf: string) {
    if (!invoiceIds.length) throw unprocessable('Choose at least one invoice');
    const el = await this.eligibility(sme, asOf);
    const picked = invoiceIds.map((id) => {
      const e = el.find((x) => x.invoice.id === id);
      if (!e) throw notFound(`Invoice ${id}`);
      if (!e.eligible) throw new AppError(422, 'not_eligible', `${e.invoice.internalId}: ${e.reasons.map((r) => r.text).join(', ')}`);
      return { id, netPiastres: Math.round(e.invoice.net * 100), counterpartyId: e.invoice.counterpartyId, dueDate: e.invoice.dueDate, invoice: e.invoice };
    });
    return { picked, total: picked.reduce((s, p) => s + p.netPiastres, 0), latestDue: picked.map((p) => p.dueDate).sort().at(-1)! };
  }

  /** Tadfuq model: each invoice graded by the credit engine (65% buyer, 35% seller). */
  private factoringNumbers(sme: Sme, picked: { id: string }[], asOf: string, persistActor?: string) {
    const smeInvoices = this.store.invoices.bySme(sme.id);
    const adjustments = smeInvoices.filter((i) => i.docType !== 'I');
    const rows = picked.map((p) => {
      const invoice = smeInvoices.find((i) => i.id === p.id)!;
      const buyer = this.store.counterparties.get(invoice.counterpartyId)!;
      const r = assessInvoice({
        invoice, adjustments, sme, smeInvoices, buyer, buyerHistory: this.invoices.buyerHistory(buyer.id).filter((h) => h.dueDate < invoice.dueDate || h.paidAt),
        buyerExposurePiastres: this.buyerExposure(new Set([buyer.id]), asOf), alreadyFinanced: false, today: asOf, policy: this.credit,
      });
      let assessmentId: string | undefined;
      if (persistActor) {
        assessmentId = this.store.newId();
        this.store.assessments.put({ id: assessmentId, invoiceId: p.id, engineVersion: this.credit.engineVersion, eligible: r.eligible, reasons: r.reasons, notes: r.notes,
          buyerScore: r.buyerScore, sellerScore: r.sellerScore, grade: r.grade, advanceRateBps: r.advanceRateBps, annualRateBps: r.annualRateBps,
          netAmountPiastres: r.netAmountPiastres, advancePiastres: r.advancePiastres, discountPiastres: r.discountPiastres, feePiastres: r.feePiastres,
          tenorDays: r.tenorDays, inputs: r.inputs, createdAt: new Date().toISOString() });
        this.store.audit.append({ actor: persistActor, action: 'credit.assessed', entity: 'invoice', entityId: p.id, details: { eligible: r.eligible, grade: r.grade, reasons: r.reasons } });
      }
      return { invoiceId: p.id, assessmentId, ...r };
    });
    return {
      rows, assessmentIds: rows.map((r) => r.assessmentId!).filter(Boolean),
      advance: rows.reduce((s, r) => s + r.advancePiastres, 0), discount: rows.reduce((s, r) => s + r.discountPiastres, 0), fee: rows.reduce((s, r) => s + r.feePiastres, 0),
    };
  }

  private async notifyCompany(smeId: string, key: SmsKey, vars: Record<string, string | number>, localVar?: (lang: 'en' | 'ar') => string) {
    for (const u of this.store.users.all().filter((x) => x.smeId === smeId)) {
      await this.sms.send(u.mobile, smsText(key, u.lang, localVar ? { ...vars, reason: localVar(u.lang) } : vars));
    }
  }
}
