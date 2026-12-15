import { createHash } from 'node:crypto';
import type { ESignatureProvider, SignatureError } from '../../adapters/esign.js';
import type { FactoringRegistry } from '../../adapters/fra-registry.js';
import type { LoanCore } from '../../adapters/loan-core.js';
import type { PaymentProvider, ScreeningProvider } from '../../adapters/payments.js';
import type { SmsSender } from '../../adapters/sms.js';
import type { Principal } from '../../auth/authenticate.js';
import type { CreditPolicy, PaymentPolicy } from '../../config/index.js';
import type { Approval, FactoringRequest, PaymentMandate, Sme, SmeSupplier, SupplierPayment } from '../../domain/types.js';
import { addDays } from '../../lib/dates.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { isValidEgyptianIban, maskIban, normalizeIban } from '../../lib/iban.js';
import { toEgp } from '../../lib/money.js';
import { requestReference } from '../../lib/reference.js';
import type { Store } from '../../repositories/store.js';
import type { ApprovalService } from '../approvals/approval-service.js';
import { assessSupplierFinance, netAmount } from '../credit/scoring.js';
import type { InvoiceService } from '../invoices/invoice-service.js';

export interface AddSupplierInput { taxRegistrationNo: string; legalName: string; iban: string; accountName: string }

export interface CreatePaymentInput {
  supplierId: string;
  amountPiastres: number;
  scheduledFor: string;
  etaInvoiceUuid?: string;
  mode: 'own_funds' | 'supplier_finance';
  repaymentDate?: string;            // supplier finance only: when the SME repays Tadfuq
}

export interface SupplierPaymentDeps {
  store: Store;
  payments: PaymentProvider;
  screening: ScreeningProvider;
  registry: FactoringRegistry;
  loanCore: LoanCore;
  esign: ESignatureProvider;
  sms: SmsSender;
  approvals: ApprovalService;
  invoices: InvoiceService;
  credit: CreditPolicy;
  policy: PaymentPolicy;
  creditLineId: string;
  today: () => string;
}

/** Payments that still count against the payable and the mandate's daily limit. */
const LIVE: SupplierPayment['status'][] = ['pending_approval', 'approved', 'submitted', 'paid'];
const OPEN: SupplierPayment['status'][] = ['pending_approval', 'approved'];

export const paymentReference = (id: string) => `SP-${id.replace(/-/g, '').slice(0, 8).toUpperCase()}`;

/**
 * Supplier payments from the SME Portal.
 *  - own_funds: the SME pays from its own bank account. Its bank executes Tadfuq's
 *    instruction under a debit mandate the SME signed, up to a daily limit. Tadfuq
 *    never holds this money.
 *  - supplier_finance: Tadfuq pays the supplier and the SME repays later (reverse
 *    factoring). Release 3, off by default (`payments.supplierFinanceEnabled`).
 * Every payment needs approval by someone other than its maker; two approvers at or
 * above the threshold. Future-dated payments are released by the daily run.
 */
export class SupplierPaymentService {
  /** Company-level holds (AML/CFT): new payments are refused and approved ones wait. */
  private smeCheck?: (smeId: string) => Promise<string[]>;
  setSmeCheck(c: (smeId: string) => Promise<string[]>) { this.smeCheck = c; }

  constructor(private readonly d: SupplierPaymentDeps) {
    d.approvals.register('aml.high_risk_decision', (a, checker) => this.applyScreeningDecision(a, checker));
  }

  // --- Debit mandate --------------------------------------------------------------------------------------
  async mandate(smeId: string): Promise<PaymentMandate | undefined> {
    return (await this.d.store.mandates.bySme(smeId)).find((m) => m.status === 'active');
  }

  private mandateText(sme: Sme, iban: string, dailyLimitPiastres: number) {
    return {
      version: this.d.policy.mandateVersion,
      company: sme.legalName, taxRegistrationNo: sme.taxRegistrationNo, account: iban,
      dailyLimitPiastres,
      terms: [
        'The company authorises its bank to execute supplier payments routed by Tadfuq from this account, each one approved in the Tadfuq portal by the company\'s authorised users.',
        'Payments in one day may not exceed the daily limit. The company can revoke this mandate at any time in the portal or at its bank.',
        'Tadfuq does not hold or receive the funds: the bank pays the supplier directly from this account.',
      ],
      termsAr: [
        'تفوض الشركة بنكها بتنفيذ مدفوعات الموردين المرسلة عبر تدفق من هذا الحساب، بعد اعتماد كل دفعة من المستخدمين المفوضين في بوابة تدفق.',
        'لا يجوز أن تتجاوز المدفوعات في اليوم الواحد الحد اليومي. يجوز للشركة إلغاء هذا التفويض في أي وقت من البوابة أو لدى البنك.',
        'لا تحتفظ تدفق بالأموال ولا تستلمها: يدفع البنك للمورد مباشرة من هذا الحساب.',
      ],
    };
  }

  async startMandate(sme: Sme, signer: Principal, dailyLimitPiastres: number) {
    if (!sme.payoutIban) throw unprocessable('Add and verify your company bank account first');
    const pv = (await this.d.store.payoutVerifications.bySme(sme.id))[0];
    if (pv && pv.status !== 'verified') throw unprocessable('Confirm the test transfer to your bank account first');
    if (dailyLimitPiastres > this.d.policy.maxMandateDailyPiastres) throw unprocessable(`The daily limit can be at most EGP ${toEgp(this.d.policy.maxMandateDailyPiastres).toLocaleString('en')}`);
    if (!signer.phone) throw unprocessable('Your account has no verified mobile number to receive the signing code');
    const text = this.mandateText(sme, sme.payoutIban, dailyLimitPiastres);
    const hash = createHash('sha256').update(JSON.stringify(text)).digest('hex');
    const m: PaymentMandate = {
      id: this.d.store.newId(), smeId: sme.id, iban: sme.payoutIban, dailyLimitPiastres, status: 'pending_signature', documentHash: hash,
      createdBy: signer.subject, createdAt: new Date().toISOString(),
    };
    const session = await this.d.esign.start({ signerId: signer.subject, signerPhone: signer.phone, signerName: signer.name ?? signer.username,
      documentHash: hash, title: `Debit mandate for ${sme.legalName}` });
    m.signSessionId = session.sessionId;
    await this.d.store.mandates.put(m);
    await this.d.store.audit.append({ actor: signer.subject, action: 'mandate.signing_started', entity: 'sme', entityId: sme.id, details: { mandateId: m.id, dailyLimitPiastres, documentHash: hash } });
    return { mandateId: m.id, sessionId: session.sessionId, expiresAt: session.expiresAt, documentHash: hash, text: { ...text, account: maskIban(text.account) } };
  }

  async signMandate(sme: Sme, signer: Principal, mandateId: string, code: string) {
    const m = await this.d.store.mandates.get(mandateId);
    if (!m || m.smeId !== sme.id) throw notFound('Mandate');
    if (m.status !== 'pending_signature') throw conflict(`Mandate is ${m.status}`);
    if (m.createdBy !== signer.subject) throw conflict('The person who started signing must finish it');
    let evidence;
    try { evidence = await this.d.esign.complete(m.signSessionId!, code); }
    catch (e) { throw new AppError(422, (e as SignatureError).code ?? 'signature_failed', (e as Error).message); }
    if (evidence.documentHash !== m.documentHash) throw conflict('The signed document does not match. Start again');
    const bank = await this.d.payments.registerMandate({ mandateId: m.id, smeId: sme.id, iban: m.iban, dailyLimitPiastres: m.dailyLimitPiastres, signatureRef: evidence.signatureRef });
    if (bank.status !== 'active') throw unprocessable(`Your bank did not accept the mandate: ${bank.reason ?? 'no reason given'}`);
    const previous = await this.mandate(sme.id);
    if (previous) {
      previous.status = 'replaced'; previous.revokedAt = new Date().toISOString(); previous.revokedBy = signer.subject;
      await this.d.store.mandates.put(previous);
      if (previous.providerRef) await this.d.payments.revokeMandate(previous.providerRef);
    }
    Object.assign(m, { status: 'active', signatureRef: evidence.signatureRef, signedBy: signer.subject, signedAt: evidence.signedAt, providerRef: bank.providerRef });
    await this.d.store.mandates.put(m);
    await this.d.store.audit.append({ actor: signer.subject, action: 'mandate.signed', entity: 'sme', entityId: sme.id,
      details: { mandateId: m.id, signatureRef: evidence.signatureRef, providerRef: bank.providerRef, dailyLimitPiastres: m.dailyLimitPiastres, replaced: previous?.id } });
    await this.tellCompany(sme.id, `Tadfuq: a debit mandate with a daily limit of EGP ${toEgp(m.dailyLimitPiastres).toLocaleString('en')} is now active on your account. / تم تفعيل تفويض الخصم بحد يومي ${toEgp(m.dailyLimitPiastres).toLocaleString('en')} جنيه.`);
    return this.viewMandate(m);
  }

  async revokeMandate(sme: Sme, actor: string) {
    const m = await this.mandate(sme.id);
    if (!m) throw notFound('Active mandate');
    if (m.providerRef) await this.d.payments.revokeMandate(m.providerRef);
    m.status = 'revoked'; m.revokedBy = actor; m.revokedAt = new Date().toISOString();
    await this.d.store.mandates.put(m);
    // Approved payments not yet sent cannot go without a mandate: they go back for a new approval after a new mandate.
    let held = 0;
    for (const p of (await this.d.store.supplierPayments.bySme(sme.id)).filter((x) => x.mode === 'own_funds' && x.status === 'approved')) {
      p.status = 'pending_approval'; p.approvals = []; held++;
      await this.d.store.supplierPayments.put(p);
    }
    await this.d.store.audit.append({ actor, action: 'mandate.revoked', entity: 'sme', entityId: sme.id, details: { mandateId: m.id, paymentsBackToApproval: held } });
    await this.tellCompany(sme.id, 'Tadfuq: your debit mandate was revoked. Supplier payments need a new mandate. / تم إلغاء تفويض الخصم.');
    return { revoked: m.id, paymentsBackToApproval: held };
  }

  viewMandate(m: PaymentMandate) {
    return { id: m.id, status: m.status, account: maskIban(m.iban), dailyLimit: toEgp(m.dailyLimitPiastres), dailyLimitPiastres: m.dailyLimitPiastres,
      signedBy: m.signedBy, signedAt: m.signedAt, documentHash: m.documentHash };
  }

  // --- Suppliers -------------------------------------------------------------------------------------------
  async suppliers(smeId: string) {
    const rows = (await this.d.store.suppliers.bySme(smeId)).filter((s) => s.status !== 'removed');
    return Promise.all(rows.map(async (s) => this.viewSupplier(s, await this.d.store.counterparties.get(s.counterpartyId))));
  }

  viewSupplier(s: SmeSupplier, cp?: { legalName: string; taxRegistrationNo: string }) {
    return {
      id: s.id, counterpartyId: s.counterpartyId, legalName: cp?.legalName, taxRegistrationNo: cp?.taxRegistrationNo,
      account: maskIban(s.iban), accountName: s.accountName, verification: s.verification, screening: s.screening, status: s.status,
      pendingChange: s.pendingChange && { account: maskIban(s.pendingChange.iban), accountName: s.pendingChange.accountName, requestedBy: s.pendingChange.requestedBy,
        requestedAt: s.pendingChange.requestedAt, verification: s.pendingChange.verification },
      payable: s.status === 'active' && s.verification === 'verified' && s.screening === 'clear',
    };
  }

  async addSupplier(sme: Sme, input: AddSupplierInput, actor: string): Promise<SmeSupplier> {
    if (!isValidEgyptianIban(input.iban)) throw unprocessable('Not a valid Egyptian IBAN');
    let cp = await this.d.store.counterparties.byTaxNo(input.taxRegistrationNo);
    if (!cp) {
      cp = await this.d.store.counterparties.put({
        id: this.d.store.newId(), taxRegistrationNo: input.taxRegistrationNo, legalName: input.legalName,
        blocked: false, defaultPaymentTermsDays: 60,
      });
    }
    const existing = (await this.d.store.suppliers.bySme(sme.id)).find((s) => s.counterpartyId === cp!.id);
    if (existing && existing.status !== 'removed') throw conflict('Supplier already added');

    const iban = normalizeIban(input.iban);
    const [check, screen] = await Promise.all([
      this.d.payments.verifyAccount(iban, input.accountName),
      this.d.screening.screen(input.legalName, input.taxRegistrationNo),
    ]);
    const now = new Date().toISOString();
    const supplier: SmeSupplier = {
      id: existing?.id ?? this.d.store.newId(), smeId: sme.id, counterpartyId: cp.id, iban, accountName: input.accountName,
      verification: check.verified ? 'verified' : 'failed', screening: screen, status: screen === 'hit' ? 'screening_review' : 'active',
      addedBy: actor, createdAt: existing?.createdAt ?? now, updatedAt: now,
    };
    await this.d.store.suppliers.put(supplier);
    await this.d.store.audit.append({ actor, action: 'supplier.added', entity: 'supplier', entityId: supplier.id, details: { verification: supplier.verification, screening: screen, status: supplier.status } });
    return supplier;
  }

  /** A new bank account for a supplier waits for a second company user (a common fraud route is a faked account change). */
  async requestAccountChange(sme: Sme, supplierId: string, input: { iban: string; accountName: string }, actor: string) {
    const s = await this.supplierOf(sme.id, supplierId);
    if (s.pendingChange) throw conflict('An account change is already waiting for confirmation');
    if (!isValidEgyptianIban(input.iban)) throw unprocessable('Not a valid Egyptian IBAN');
    const iban = normalizeIban(input.iban);
    if (iban === s.iban) throw unprocessable('That is the current account');
    const check = await this.d.payments.verifyAccount(iban, input.accountName);
    s.pendingChange = { iban, accountName: input.accountName, requestedBy: actor, requestedAt: new Date().toISOString(), verification: check.verified ? 'verified' : 'failed' };
    await this.d.store.suppliers.put(s);
    await this.d.store.audit.append({ actor, action: 'supplier.account_change_requested', entity: 'supplier', entityId: s.id, details: { account: maskIban(iban), verification: s.pendingChange.verification } });
    const cp = await this.d.store.counterparties.get(s.counterpartyId);
    await this.tellCompany(sme.id, `Tadfuq: a new bank account (${maskIban(iban)}) was entered for supplier ${cp?.legalName}. Another authorised user must confirm it. If you did not expect this, reject it. / تم إدخال حساب بنكي جديد للمورد ويحتاج تأكيد مستخدم آخر.`);
    return this.viewSupplier(s, cp);
  }

  async decideAccountChange(sme: Sme, supplierId: string, approve: boolean, actor: string) {
    const s = await this.supplierOf(sme.id, supplierId);
    const ch = s.pendingChange;
    if (!ch) throw conflict('No account change is waiting');
    if (approve && ch.requestedBy === actor) throw new AppError(403, 'four_eyes', 'Another authorised user must confirm the account change');
    if (approve && ch.verification !== 'verified') throw unprocessable('The bank could not verify the new account: it cannot be confirmed');
    let reset = 0;
    if (approve) {
      s.iban = ch.iban; s.accountName = ch.accountName; s.verification = 'verified';
      // Approvals were given for the old account: they no longer count.
      for (const p of (await this.d.store.supplierPayments.bySme(sme.id)).filter((x) => x.supplierId === s.id && OPEN.includes(x.status))) {
        p.status = 'pending_approval'; p.approvals = []; reset++;
        await this.d.store.supplierPayments.put(p);
      }
    }
    s.pendingChange = undefined;
    await this.d.store.suppliers.put(s);
    await this.d.store.audit.append({ actor, action: approve ? 'supplier.account_changed' : 'supplier.account_change_rejected', entity: 'supplier', entityId: s.id,
      details: { account: maskIban(ch.iban), requestedBy: ch.requestedBy, paymentsBackToApproval: reset } });
    return { ...this.viewSupplier(s, await this.d.store.counterparties.get(s.counterpartyId)), paymentsBackToApproval: reset };
  }

  async removeSupplier(sme: Sme, supplierId: string, actor: string) {
    const s = await this.supplierOf(sme.id, supplierId);
    if ((await this.d.store.supplierPayments.bySme(sme.id)).some((p) => p.supplierId === s.id && [...OPEN, 'submitted'].includes(p.status))) {
      throw conflict('Cancel or finish this supplier\'s open payments first');
    }
    s.status = 'removed';
    await this.d.store.suppliers.put(s);
    await this.d.store.audit.append({ actor, action: 'supplier.removed', entity: 'supplier', entityId: s.id, details: {} });
    return { removed: s.id };
  }

  /** Compliance: a screening hit is cleared (false positive) or confirmed (blocked) by two people. */
  async proposeScreeningDecision(staff: Principal, supplierId: string, decision: 'clear' | 'block', note: string) {
    const s = await this.d.store.suppliers.get(supplierId);
    if (!s) throw notFound('Supplier');
    if (s.status !== 'screening_review') throw conflict('This supplier is not waiting for a screening review');
    return this.d.approvals.propose('aml.high_risk_decision', 'supplier', s.id, { subject: 'supplier_screening', decision, note }, staff);
  }

  async screeningQueue() {
    const rows = (await this.d.store.suppliers.all()).filter((s) => s.status === 'screening_review');
    return Promise.all(rows.map(async (s) => ({ ...this.viewSupplier(s, await this.d.store.counterparties.get(s.counterpartyId)), smeId: s.smeId })));
  }

  private async applyScreeningDecision(a: Approval, checker: Principal) {
    if (a.entity !== 'supplier') return;
    const s = (await this.d.store.suppliers.get(a.entityId))!;
    const decision = a.payload.decision as 'clear' | 'block';
    if (decision === 'clear') { s.screening = 'clear'; s.status = 'active'; } else s.status = 'blocked';
    s.screeningReview = { decision, by: checker.subject, at: new Date().toISOString(), approvalId: a.id };
    await this.d.store.suppliers.put(s);
    await this.d.store.audit.append({ actor: checker.subject, action: `supplier.screening_${decision === 'clear' ? 'cleared' : 'blocked'}`, entity: 'supplier', entityId: s.id,
      details: { maker: a.makerId, note: a.payload.note } });
    if (decision === 'block') {
      for (const p of (await this.d.store.supplierPayments.bySme(s.smeId)).filter((x) => x.supplierId === s.id && OPEN.includes(x.status))) {
        p.status = 'cancelled'; p.cancelledBy = 'system:compliance'; p.cancelReason = 'Supplier blocked after screening review';
        await this.d.store.supplierPayments.put(p);
      }
    }
  }

  private async supplierOf(smeId: string, supplierId: string) {
    const s = await this.d.store.suppliers.get(supplierId);
    if (!s || s.smeId !== smeId || s.status === 'removed') throw notFound('Supplier');
    return s;
  }

  // --- Payables: what the SME owes, and what is already being paid ------------------------------------------
  async payables(smeId: string) {
    const all = await this.d.store.invoices.bySme(smeId);
    const adjustments = all.filter((i) => i.docType !== 'I');
    const suppliers = (await this.d.store.suppliers.bySme(smeId)).filter((s) => s.status !== 'removed');
    const payments = (await this.d.store.supplierPayments.bySme(smeId)).filter((p) => LIVE.includes(p.status));
    const out = [];
    for (const inv of all.filter((i) => i.direction === 'payable' && i.docType === 'I' && !i.paidAt && i.etaStatus === 'Valid')) {
      const net = netAmount(inv, adjustments);
      const scheduled = payments.filter((p) => p.etaInvoiceUuid === inv.etaUuid).reduce((a, p) => a + p.amountPiastres, 0);
      const cp = await this.d.store.counterparties.get(inv.counterpartyId);
      const supplier = suppliers.find((s) => s.counterpartyId === inv.counterpartyId);
      out.push({
        invoiceId: inv.id, etaUuid: inv.etaUuid, internalId: inv.internalId, supplierName: cp?.legalName, supplierTaxNo: cp?.taxRegistrationNo,
        supplierId: supplier?.id, supplierPayable: supplier ? this.viewSupplier(supplier).payable : false,
        dueDate: inv.dueDate, net: toEgp(net), scheduled: toEgp(scheduled), open: toEgp(Math.max(0, net - scheduled)),
        netPiastres: net, openPiastres: Math.max(0, net - scheduled), overdue: inv.dueDate < this.d.today(),
      });
    }
    return out.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  }

  // --- Payments -------------------------------------------------------------------------------------------
  async list(smeId: string, status?: SupplierPayment['status']) {
    const rows = (await this.d.store.supplierPayments.bySme(smeId)).filter((p) => !status || p.status === status);
    const sup = new Map((await this.d.store.suppliers.bySme(smeId)).map((s) => [s.id, s]));
    return Promise.all(rows.reverse().map(async (p) => {
      const s = sup.get(p.supplierId);
      const cp = s && await this.d.store.counterparties.get(s.counterpartyId);
      return this.view(p, cp?.legalName);
    }));
  }

  view(p: SupplierPayment, supplierName?: string) {
    return {
      id: p.id, reference: p.reference, supplierId: p.supplierId, supplierName, mode: p.mode, amount: toEgp(p.amountPiastres), amountPiastres: p.amountPiastres,
      scheduledFor: p.scheduledFor, etaInvoiceUuid: p.etaInvoiceUuid, status: p.status, approvalsRequired: p.approvalsRequired, approvals: p.approvals,
      createdBy: p.createdBy, providerRef: p.providerRef, payeeAccount: p.payeeIban && maskIban(p.payeeIban), submittedAt: p.submittedAt, paidAt: p.paidAt,
      cancelReason: p.cancelReason, failureReason: p.failureReason, financingRequestId: p.financingRequestId, createdAt: p.createdAt,
    };
  }

  async createPayment(sme: Sme, input: CreatePaymentInput, today: string, actor: string): Promise<{ payment: SupplierPayment; financing?: FactoringRequest }> {
    const held = this.smeCheck ? await this.smeCheck(sme.id) : [];
    if (held.length) throw unprocessable(held[0]);
    const supplier = await this.supplierOf(sme.id, input.supplierId);
    if (supplier.status === 'screening_review') throw unprocessable('Supplier did not pass sanctions/AML screening: referred to compliance');
    if (supplier.status === 'blocked' || supplier.screening !== 'clear') throw unprocessable('Payments to this supplier are blocked by compliance');
    if (supplier.verification !== 'verified') throw unprocessable('Supplier bank account is not verified');
    if (!Number.isInteger(input.amountPiastres) || input.amountPiastres <= 0) throw unprocessable('Amount must be a positive whole number of piastres');
    if (input.scheduledFor < today) throw unprocessable('Payment date is in the past');
    if (input.scheduledFor > addDays(today, this.d.policy.maxScheduleDays)) throw unprocessable(`Payments can be scheduled at most ${this.d.policy.maxScheduleDays} days ahead`);

    if (input.etaInvoiceUuid && input.mode === 'own_funds') {
      const payable = await this.d.store.invoices.byEtaUuid(input.etaInvoiceUuid);
      if (payable) {
        if (payable.smeId !== sme.id || payable.direction !== 'payable') throw notFound('Supplier invoice');
        if (payable.counterpartyId !== supplier.counterpartyId) throw unprocessable('Invoice was not issued by this supplier');
        if (payable.paidAt) throw conflict('This invoice is already marked paid');
        const open = (await this.payables(sme.id)).find((x) => x.etaUuid === payable.etaUuid);
        if (open && input.amountPiastres > open.openPiastres) throw unprocessable(`More than is left to pay on this invoice (EGP ${open.open.toLocaleString('en')})`);
      }
    }

    let mandate: PaymentMandate | undefined;
    if (input.mode === 'own_funds') {
      mandate = await this.mandate(sme.id);
      if (!mandate) throw unprocessable('Sign a debit mandate first: it lets your bank pay suppliers from your account');
      await this.checkDailyLimit(sme.id, mandate, input.scheduledFor, input.amountPiastres);
    }

    let financing: FactoringRequest | undefined;
    if (input.mode === 'supplier_finance') {
      if (!this.d.policy.supplierFinanceEnabled) throw unprocessable('Supplier finance is not available yet');
      financing = await this.financeSupplierPayment(sme, input, supplier, today, actor);
    }

    const id = this.d.store.newId();
    const payment: SupplierPayment = {
      id, reference: paymentReference(id), smeId: sme.id, supplierId: supplier.id, mode: input.mode,
      amountPiastres: input.amountPiastres, scheduledFor: input.scheduledFor, etaInvoiceUuid: input.etaInvoiceUuid,
      status: 'pending_approval',
      approvalsRequired: input.amountPiastres >= this.d.policy.dualApprovalThresholdPiastres ? 2 : 1,
      approvals: [], financingRequestId: financing?.id, mandateId: mandate?.id, createdBy: actor, createdAt: new Date().toISOString(),
    };
    await this.d.store.supplierPayments.put(payment);
    await this.d.store.audit.append({ actor, action: 'supplier_payment.created', entity: 'supplier_payment', entityId: payment.id,
      details: { mode: input.mode, amount: input.amountPiastres, scheduledFor: input.scheduledFor, reference: payment.reference } });
    return { payment, financing };
  }

  private async checkDailyLimit(smeId: string, mandate: PaymentMandate, day: string, extra: number, excludeId?: string) {
    const sameDay = (await this.d.store.supplierPayments.bySme(smeId))
      .filter((p) => p.id !== excludeId && p.mode === 'own_funds' && p.scheduledFor === day && LIVE.includes(p.status))
      .reduce((a, p) => a + p.amountPiastres, 0);
    if (sameDay + extra > mandate.dailyLimitPiastres) {
      throw unprocessable(`Payments on ${day} would exceed your mandate's daily limit of EGP ${toEgp(mandate.dailyLimitPiastres).toLocaleString('en')}`);
    }
  }

  private async financeSupplierPayment(sme: Sme, input: CreatePaymentInput, supplier: SmeSupplier, today: string, actor: string) {
    if (!input.etaInvoiceUuid) throw unprocessable('Supplier finance needs the supplier\'s ETA invoice');
    if (!input.repaymentDate) throw unprocessable('Supplier finance needs a repayment date');
    const payable = await this.d.store.invoices.byEtaUuid(input.etaInvoiceUuid);
    if (!payable || payable.smeId !== sme.id) throw notFound('Supplier invoice');
    if (payable.counterpartyId !== supplier.counterpartyId) throw unprocessable('Invoice was not issued by this supplier');

    const smeInvoices = await this.d.store.invoices.bySme(sme.id);
    const exposure = (await this.d.store.factoring.bySme(sme.id))
      .filter((r) => r.kind === 'supplier_finance' && ['accepted', 'disbursed'].includes(r.status))
      .reduce((a, r) => a + r.advancePiastres, 0);
    const r = assessSupplierFinance({
      payable, amountPiastres: input.amountPiastres, repaymentDate: input.repaymentDate, sme, smeInvoices,
      smePaidPayables: smeInvoices.filter((i) => i.direction === 'payable' && i.docType === 'I')
        .map((i) => ({ counterpartyId: i.counterpartyId, dueDate: i.dueDate, paidAt: i.paidAt, totalPiastres: i.totalPiastres })),
      smeExposurePiastres: exposure,
      alreadyFinanced: (await this.d.registry.check(payable.etaUuid)).alreadyFinanced,
      today, policy: this.d.credit,
    });
    if (!r.eligible) throw unprocessable(`Supplier finance declined: ${r.reasons.join('; ')}`);

    const req: FactoringRequest = {
      id: this.d.store.newId(), smeId: sme.id, kind: 'supplier_finance', status: 'accepted',
      invoiceIds: [payable.id], assessmentIds: [],
      advancePiastres: input.amountPiastres, discountPiastres: r.discountPiastres, feePiastres: r.feePiastres,
      offerExpiresAt: new Date(Date.now() + this.d.credit.offerValidityHours * 3_600_000).toISOString(),
      registryFreezeRefs: [], collectionRoute: 'undisclosed', reference: '', createdAt: new Date().toISOString(),
    };
    req.reference = requestReference(req.id);
    const { freezeRef } = await this.d.registry.freeze(payable.etaUuid, req.id, input.repaymentDate);
    req.registryFreezeRefs.push(freezeRef);
    const { contractId } = await this.d.loanCore.book({
      externalRef: req.id, smeId: sme.id, smeName: sme.legalName, product: 'supplier_finance',
      principalPiastres: input.amountPiastres, discountPiastres: r.discountPiastres, feePiastres: r.feePiastres,
      disbursementDate: input.scheduledFor, maturityDate: input.repaymentDate,
      collateral: [{ etaInvoiceUuid: payable.etaUuid, amountPiastres: payable.totalPiastres }],
    });
    req.loanCoreRef = contractId;
    await this.d.store.factoring.put(req);
    await this.d.store.audit.append({ actor, action: 'supplier_finance.approved', entity: 'factoring_request', entityId: req.id, details: { grade: r.grade, smeScore: r.smeScore } });
    return req;
  }

  /** Records an approval. The maker cannot approve. With enough approvals a payment due today is sent; a later one waits for its date. */
  async approve(paymentId: string, approverId: string, actor: string): Promise<SupplierPayment> {
    const p = await this.d.store.supplierPayments.get(paymentId);
    if (!p) throw notFound('Supplier payment');
    if (p.status !== 'pending_approval') throw conflict(`Payment is ${p.status}`);
    if (p.createdBy && p.createdBy === approverId) throw new AppError(403, 'four_eyes', 'The person who made a payment cannot approve it');
    if (p.approvals.some((a) => a.approverId === approverId)) throw conflict('This approver has already approved');
    const supplier = (await this.d.store.suppliers.get(p.supplierId))!;
    if (supplier.pendingChange) throw conflict('The supplier\'s bank account change must be confirmed or rejected first');
    p.approvals.push({ approverId, at: new Date().toISOString() });
    await this.d.store.audit.append({ actor, action: 'supplier_payment.approved', entity: 'supplier_payment', entityId: p.id, details: { approverId } });

    if (p.approvals.length >= p.approvalsRequired) {
      p.status = 'approved';
      p.payeeIban = supplier.iban;
      if (p.scheduledFor <= this.d.today()) await this.submit(p, actor);
    }
    await this.d.store.supplierPayments.put(p);
    return p;
  }

  async cancel(sme: Sme, paymentId: string, actor: string, reason: string) {
    const p = await this.d.store.supplierPayments.get(paymentId);
    if (!p || p.smeId !== sme.id) throw notFound('Supplier payment');
    if (!OPEN.includes(p.status)) throw conflict(`Payment is ${p.status} and can no longer be cancelled`);
    if (p.financingRequestId) throw conflict('Financed payments are cancelled by Tadfuq operations');
    p.status = 'cancelled'; p.cancelledBy = actor; p.cancelReason = reason;
    await this.d.store.supplierPayments.put(p);
    await this.d.store.audit.append({ actor, action: 'supplier_payment.cancelled', entity: 'supplier_payment', entityId: p.id, details: { reason } });
    return this.view(p);
  }

  /** Sends the instruction to the bank. Checks again everything that may have changed since approval. */
  private async submit(p: SupplierPayment, actor: string) {
    if (this.smeCheck && (await this.smeCheck(p.smeId)).length) return;           // held by compliance: stays approved, not sent
    const supplier = (await this.d.store.suppliers.get(p.supplierId))!;
    const fail = (why: string) => { p.status = 'failed'; p.failureReason = why; };
    if (supplier.status !== 'active' || supplier.screening !== 'clear') return fail('Supplier is no longer cleared for payment');
    if (p.payeeIban !== supplier.iban) { p.status = 'pending_approval'; p.approvals = []; return; }
    if (p.mode === 'own_funds') {
      const m = await this.mandate(p.smeId);
      if (!m) { p.status = 'pending_approval'; p.approvals = []; return; }
      try { await this.checkDailyLimit(p.smeId, m, p.scheduledFor, 0); } catch (e) { return fail((e as Error).message); }
      p.mandateId = m.id;
    }
    const result = await this.d.payments.submitTransfer({
      reference: p.reference ?? `SUP-${p.id}`,
      debit: p.mode === 'own_funds' ? { kind: 'sme_account', smeId: p.smeId } : { kind: 'tadfuq_credit_line', lineId: this.d.creditLineId },
      creditIban: supplier.iban, beneficiaryName: supplier.accountName, amountPiastres: p.amountPiastres,
      narrative: `${p.reference ?? ''} ${p.etaInvoiceUuid ? `Invoice ${p.etaInvoiceUuid}` : 'Supplier payment'}`.trim(), executionDate: p.scheduledFor,
    });
    p.providerRef = result.providerRef;
    p.submittedAt = new Date().toISOString();
    if (result.status === 'accepted') p.status = 'submitted'; else fail(result.reason ?? 'Rejected by the bank');
    if (p.financingRequestId && result.status === 'accepted') {
      const fin = (await this.d.store.factoring.get(p.financingRequestId))!;
      fin.status = 'disbursed'; fin.disbursementRef = result.providerRef;
      await this.d.store.factoring.put(fin);
    }
    await this.d.store.audit.append({ actor, action: 'supplier_payment.submitted', entity: 'supplier_payment', entityId: p.id, details: { status: p.status, providerRef: p.providerRef, failureReason: p.failureReason } });
    if (p.status === 'failed') await this.tellCompany(p.smeId, `Tadfuq: supplier payment ${p.reference} of EGP ${toEgp(p.amountPiastres).toLocaleString('en')} failed: ${p.failureReason}. / تعذر تنفيذ دفعة المورد.`);
  }

  /**
   * Daily/hourly run: sends approved payments whose date has come, and follows
   * sent ones until the bank reports them paid or failed. Paid payments mark the
   * supplier invoice paid once the whole invoice is covered.
   */
  async run(): Promise<{ submitted: number; paid: number; failed: number }> {
    const today = this.d.today();
    let submitted = 0; let paid = 0; let failed = 0;
    for (const p of await this.d.store.supplierPayments.byStatus(['approved'])) {
      if (p.scheduledFor > today) continue;
      await this.submit(p, 'system:jobs');
      await this.d.store.supplierPayments.put(p);
      if (p.status === 'submitted') submitted++;
      if (p.status === 'failed') failed++;
    }
    for (const p of await this.d.store.supplierPayments.byStatus(['submitted'])) {
      const st = await this.d.payments.getStatus(p.providerRef!);
      if (st === 'pending') continue;
      if (st === 'paid') {
        p.status = 'paid'; p.paidAt = today; paid++;
        await this.markInvoicePaidIfCovered(p);
        await this.tellCompany(p.smeId, `Tadfuq: supplier payment ${p.reference} of EGP ${toEgp(p.amountPiastres).toLocaleString('en')} was paid. / تم دفع مبلغ للمورد.`);
      } else {
        p.status = 'failed'; p.failureReason = 'The bank could not complete the transfer'; failed++;
        await this.tellCompany(p.smeId, `Tadfuq: supplier payment ${p.reference} failed at the bank. Check your account balance and try again. / تعذر تنفيذ دفعة المورد لدى البنك.`);
      }
      await this.d.store.supplierPayments.put(p);
      await this.d.store.audit.append({ actor: 'system:jobs', action: `supplier_payment.${p.status}`, entity: 'supplier_payment', entityId: p.id, details: { providerRef: p.providerRef } });
    }
    return { submitted, paid, failed };
  }

  private async markInvoicePaidIfCovered(p: SupplierPayment) {
    if (!p.etaInvoiceUuid) return;
    const inv = await this.d.store.invoices.byEtaUuid(p.etaInvoiceUuid);
    if (!inv || inv.paidAt || inv.smeId !== p.smeId) return;
    const all = await this.d.store.invoices.bySme(p.smeId);
    const net = netAmount(inv, all.filter((i) => i.docType !== 'I'));
    const paidSoFar = (await this.d.store.supplierPayments.bySme(p.smeId))
      .filter((x) => x.etaInvoiceUuid === p.etaInvoiceUuid && (x.status === 'paid' || x.id === p.id)).reduce((a, x) => a + x.amountPiastres, 0);
    if (paidSoFar >= net) await this.d.invoices.markPaid(inv.id, this.d.today(), 'system:supplier-payments');
  }

  private async tellCompany(smeId: string, text: string) {
    for (const u of (await this.d.store.companyUsers.bySme(smeId)).filter((x) => x.status === 'active' && ['owner', 'finance_manager', 'signatory'].includes(x.role))) {
      await this.d.sms.send({ to: u.phone, text, purpose: 'notice' }).catch(() => undefined);
    }
  }
}
