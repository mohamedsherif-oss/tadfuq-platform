import type { FactoringRegistry } from '../../adapters/fra-registry.js';
import type { LoanCore } from '../../adapters/loan-core.js';
import type { PaymentProvider, ScreeningProvider } from '../../adapters/payments.js';
import type { CreditPolicy, PaymentPolicy } from '../../config/index.js';
import type { FactoringRequest, Sme, SmeSupplier, SupplierPayment } from '../../domain/types.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { isValidEgyptianIban, normalizeIban } from '../../lib/iban.js';
import type { Store } from '../../repositories/store.js';
import { assessSupplierFinance } from '../credit/scoring.js';

export interface AddSupplierInput { taxRegistrationNo: string; legalName: string; iban: string; accountName: string }

export interface CreatePaymentInput {
  supplierId: string;
  amountPiastres: number;
  scheduledFor: string;
  etaInvoiceUuid?: string;
  mode: 'own_funds' | 'supplier_finance';
  repaymentDate?: string;            // supplier finance only: when the SME repays Tadfuq
}

/**
 * Supplier payments.
 *  - own_funds: the SME pays from its own bank account; Tadfuq only sends the
 *    instruction to a partner bank / licensed PSP (no client money is held).
 *  - supplier_finance: Tadfuq pays the supplier from its bank line under the
 *    factoring (reverse factoring) license, and the SME repays at a later date.
 */
export class SupplierPaymentService {
  constructor(
    private readonly store: Store,
    private readonly payments: PaymentProvider,
    private readonly screening: ScreeningProvider,
    private readonly registry: FactoringRegistry,
    private readonly loanCore: LoanCore,
    private readonly creditPolicy: CreditPolicy,
    private readonly paymentPolicy: PaymentPolicy,
    private readonly creditLineId: string,
  ) {}

  async addSupplier(sme: Sme, input: AddSupplierInput, actor: string): Promise<SmeSupplier> {
    if (!isValidEgyptianIban(input.iban)) throw unprocessable('Not a valid Egyptian IBAN');
    let cp = this.store.counterparties.byTaxNo(input.taxRegistrationNo);
    if (!cp) {
      cp = this.store.counterparties.put({
        id: this.store.newId(), taxRegistrationNo: input.taxRegistrationNo, legalName: input.legalName,
        blocked: false, defaultPaymentTermsDays: 60,
      });
    }
    if (this.store.suppliers.bySme(sme.id).some((s) => s.counterpartyId === cp!.id)) throw conflict('Supplier already added');

    const iban = normalizeIban(input.iban);
    const [check, screen] = await Promise.all([
      this.payments.verifyAccount(iban, input.accountName),
      this.screening.screen(input.legalName, input.taxRegistrationNo),
    ]);
    const supplier: SmeSupplier = {
      id: this.store.newId(), smeId: sme.id, counterpartyId: cp.id, iban, accountName: input.accountName,
      verification: check.verified ? 'verified' : 'failed', screening: screen, createdAt: new Date().toISOString(),
    };
    this.store.suppliers.put(supplier);
    this.store.audit.append({ actor, action: 'supplier.added', entity: 'supplier', entityId: supplier.id, details: { verification: supplier.verification, screening: screen } });
    return supplier;
  }

  async createPayment(sme: Sme, input: CreatePaymentInput, today: string, actor: string): Promise<{ payment: SupplierPayment; financing?: FactoringRequest }> {
    const supplier = this.store.suppliers.get(input.supplierId);
    if (!supplier || supplier.smeId !== sme.id) throw notFound('Supplier');
    if (supplier.verification !== 'verified') throw unprocessable('Supplier bank account is not verified');
    if (supplier.screening !== 'clear') throw unprocessable('Supplier did not pass sanctions/AML screening: refer to compliance');
    if (!Number.isInteger(input.amountPiastres) || input.amountPiastres <= 0) throw unprocessable('Amount must be a positive whole number of piastres');
    if (input.scheduledFor < today) throw unprocessable('Payment date is in the past');

    let financing: FactoringRequest | undefined;
    if (input.mode === 'supplier_finance') financing = await this.financeSupplierPayment(sme, input, supplier, today, actor);

    const payment: SupplierPayment = {
      id: this.store.newId(), smeId: sme.id, supplierId: supplier.id, mode: input.mode,
      amountPiastres: input.amountPiastres, scheduledFor: input.scheduledFor, etaInvoiceUuid: input.etaInvoiceUuid,
      repaymentDate: input.mode === 'supplier_finance' ? input.repaymentDate : undefined,
      status: 'pending_approval',
      approvalsRequired: input.amountPiastres >= this.paymentPolicy.dualApprovalThresholdPiastres ? 2 : 1,
      approvals: [], financingRequestId: financing?.id, createdAt: new Date().toISOString(),
    };
    this.store.supplierPayments.put(payment);
    this.store.audit.append({ actor, action: 'supplier_payment.created', entity: 'supplier_payment', entityId: payment.id, details: { mode: input.mode, amount: input.amountPiastres } });
    return { payment, financing };
  }

  /** Prices supplier finance for a bill without committing to anything (no booking, no freeze). */
  async quoteSupplierFinance(sme: Sme, input: Omit<CreatePaymentInput, 'mode' | 'scheduledFor'>, today: string) {
    const supplier = this.store.suppliers.get(input.supplierId);
    if (!supplier || supplier.smeId !== sme.id) throw notFound('Supplier');
    const r = await this.assessFinance(sme, input, supplier, today);
    return {
      eligible: r.eligible, reasons: r.reasons, grade: r.grade, annualRateBps: r.annualRateBps, tenorDays: r.tenorDays,
      amountPiastres: input.amountPiastres, discountPiastres: r.discountPiastres, feePiastres: r.feePiastres,
      repaymentPiastres: input.amountPiastres + r.discountPiastres + r.feePiastres, repaymentDate: input.repaymentDate,
    };
  }

  private async assessFinance(sme: Sme, input: Pick<CreatePaymentInput, 'etaInvoiceUuid' | 'repaymentDate' | 'amountPiastres'>, supplier: SmeSupplier, today: string) {
    if (!input.etaInvoiceUuid) throw unprocessable('Supplier finance needs the supplier’s ETA invoice');
    if (!input.repaymentDate) throw unprocessable('Supplier finance needs a repayment date');
    const payable = this.store.invoices.byEtaUuid(input.etaInvoiceUuid);
    if (!payable || payable.smeId !== sme.id) throw notFound('Supplier invoice');
    if (payable.counterpartyId !== supplier.counterpartyId) throw unprocessable('Invoice was not issued by this supplier');

    const smeInvoices = this.store.invoices.bySme(sme.id);
    const exposure = this.store.factoring.bySme(sme.id)
      .filter((r) => r.kind === 'supplier_finance' && ['accepted', 'disbursed'].includes(r.status))
      .reduce((a, r) => a + r.advancePiastres, 0);
    const r = assessSupplierFinance({
      payable, amountPiastres: input.amountPiastres, repaymentDate: input.repaymentDate, sme, smeInvoices,
      smePaidPayables: smeInvoices.filter((i) => i.direction === 'payable' && i.docType === 'I')
        .map((i) => ({ counterpartyId: i.counterpartyId, dueDate: i.dueDate, paidAt: i.paidAt, totalPiastres: i.totalPiastres })),
      smeExposurePiastres: exposure,
      alreadyFinanced: (await this.registry.check(payable.etaUuid)).alreadyFinanced,
      today, policy: this.creditPolicy,
    });
    return { ...r, payable };
  }

  private async financeSupplierPayment(sme: Sme, input: CreatePaymentInput, supplier: SmeSupplier, today: string, actor: string) {
    const r = await this.assessFinance(sme, input, supplier, today);
    const payable = r.payable;
    if (!r.eligible) throw unprocessable(`Supplier finance declined: ${r.reasons.join('; ')}`);

    const req: FactoringRequest = {
      id: this.store.newId(), smeId: sme.id, kind: 'supplier_finance', status: 'accepted',
      invoiceIds: [payable.id], assessmentIds: [],
      advancePiastres: input.amountPiastres, discountPiastres: r.discountPiastres, feePiastres: r.feePiastres,
      offerExpiresAt: new Date(Date.now() + this.creditPolicy.offerValidityHours * 3_600_000).toISOString(),
      registryFreezeRefs: [], createdAt: new Date().toISOString(),
    };
    const { freezeRef } = await this.registry.freeze(payable.etaUuid, req.id, input.repaymentDate!);
    req.registryFreezeRefs.push(freezeRef);
    const { contractId } = await this.loanCore.book({
      externalRef: req.id, smeId: sme.id, product: 'supplier_finance',
      principalPiastres: input.amountPiastres, discountPiastres: r.discountPiastres, feePiastres: r.feePiastres,
      disbursementDate: input.scheduledFor, maturityDate: input.repaymentDate!,
      collateral: [{ etaInvoiceUuid: payable.etaUuid, amountPiastres: payable.totalPiastres }],
    });
    req.loanCoreRef = contractId;
    this.store.factoring.put(req);
    this.store.audit.append({ actor, action: 'supplier_finance.approved', entity: 'factoring_request', entityId: req.id, details: { grade: r.grade, smeScore: r.smeScore } });
    return req;
  }

  /** Records an approval; once enough approvers have signed, the transfer is submitted. */
  async approve(paymentId: string, approverId: string, actor: string): Promise<SupplierPayment> {
    const p = this.store.supplierPayments.get(paymentId);
    if (!p) throw notFound('Supplier payment');
    if (p.status !== 'pending_approval') throw conflict(`Payment is ${p.status}`);
    if (p.approvals.some((a) => a.approverId === approverId)) throw conflict('This approver has already approved');
    p.approvals.push({ approverId, at: new Date().toISOString() });
    this.store.audit.append({ actor, action: 'supplier_payment.approved', entity: 'supplier_payment', entityId: p.id, details: { approverId } });

    if (p.approvals.length >= p.approvalsRequired) {
      p.status = 'approved';
      const supplier = this.store.suppliers.get(p.supplierId)!;
      const result = await this.payments.submitTransfer({
        reference: `SUP-${p.id}`,
        debit: p.mode === 'own_funds' ? { kind: 'sme_account', smeId: p.smeId } : { kind: 'tadfuq_credit_line', lineId: this.creditLineId },
        creditIban: supplier.iban, beneficiaryName: supplier.accountName, amountPiastres: p.amountPiastres,
        narrative: p.etaInvoiceUuid ? `Invoice ${p.etaInvoiceUuid}` : 'Supplier payment', executionDate: p.scheduledFor,
      });
      p.status = result.status === 'accepted' ? 'submitted' : 'failed';
      p.providerRef = result.providerRef;
      if (p.financingRequestId && result.status === 'accepted') {
        const fin = this.store.factoring.get(p.financingRequestId)!;
        fin.status = 'disbursed'; fin.disbursementRef = result.providerRef;
        this.store.factoring.put(fin);
      }
      this.store.audit.append({ actor, action: 'supplier_payment.submitted', entity: 'supplier_payment', entityId: p.id, details: { status: p.status, providerRef: p.providerRef } });
    }
    this.store.supplierPayments.put(p);
    return p;
  }
}
