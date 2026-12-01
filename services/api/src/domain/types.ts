import type { Grade } from '../config/index.js';

export type Id = string;

export interface Sme {
  id: Id;
  legalName: string;
  taxRegistrationNo: string;
  commercialRegistryNo?: string;
  etaOnboardedOn?: string;          // YYYY-MM-DD
  iscoreScore?: number;             // optional iScore SME score
  kycStatus: 'pending' | 'verified' | 'rejected';
  etaCredentials?: { clientId: string; clientSecret: string }; // stored encrypted in production
  payoutIban?: string;              // SME's own account, where factoring advances are paid
  createdAt: string;
}

export interface Counterparty {
  id: Id;
  taxRegistrationNo: string;
  legalName: string;
  iscoreBand?: 'A' | 'B' | 'C' | 'D' | 'E';
  blocked: boolean;
  defaultPaymentTermsDays: number;
}

export type DocType = 'I' | 'C' | 'D';
export type EtaStatus = 'Valid' | 'Invalid' | 'Cancelled' | 'Rejected' | 'Submitted';

export interface Invoice {
  id: Id;
  smeId: Id;
  etaUuid: string;
  internalId?: string;
  docType: DocType;
  etaStatus: EtaStatus;
  direction: 'receivable' | 'payable';
  counterpartyId: Id;
  issuedAt: string;                 // ISO timestamp
  dueDate: string;                  // YYYY-MM-DD
  dueDateSource: 'eta_payment_terms' | 'buyer_default_terms' | 'manual';
  totalPiastres: number;
  referencesUuid?: string;          // credit/debit notes point at the invoice they adjust
  paidAt?: string;                  // YYYY-MM-DD
}

/** One past invoice between an SME and a buyer, used to learn payment behaviour. */
export interface PaymentRecord {
  counterpartyId: Id;
  dueDate: string;
  paidAt?: string;
  totalPiastres: number;
}

export interface CreditAssessment {
  id: Id;
  invoiceId: Id;
  engineVersion: string;
  eligible: boolean;
  reasons: string[];
  notes: string[];
  buyerScore?: number;
  sellerScore?: number;
  grade?: Grade;
  advanceRateBps?: number;
  annualRateBps?: number;
  netAmountPiastres: number;
  advancePiastres: number;
  discountPiastres: number;
  feePiastres: number;
  tenorDays: number;
  inputs: Record<string, unknown>;
  createdAt: string;
}

export type FactoringStatus =
  | 'offered' | 'accepted' | 'disbursed' | 'settled' | 'declined' | 'expired' | 'cancelled';

export interface FactoringRequest {
  id: Id;
  smeId: Id;
  kind: 'factoring' | 'supplier_finance';
  status: FactoringStatus;
  invoiceIds: Id[];
  assessmentIds: Id[];
  advancePiastres: number;
  discountPiastres: number;
  feePiastres: number;
  offerExpiresAt: string;
  registryFreezeRefs: string[];
  loanCoreRef?: string;
  disbursementRef?: string;
  disbursedOn?: string;             // YYYY-MM-DD
  acceptedBy?: string;              // maker: the SME user who accepted the offer
  acceptedAt?: string;
  decidedBy?: string;               // checker: the analyst who approved or declined
  decidedAt?: string;
  decisionNote?: string;
  createdAt: string;
}

export interface SmeSupplier {
  id: Id;
  smeId: Id;
  counterpartyId: Id;
  iban: string;
  accountName: string;
  verification: 'pending' | 'verified' | 'failed';
  screening: 'pending' | 'clear' | 'hit';
  createdAt: string;
}

export type SupplierPaymentStatus =
  | 'pending_approval' | 'approved' | 'submitted' | 'paid' | 'failed' | 'cancelled';

export interface SupplierPayment {
  id: Id;
  smeId: Id;
  supplierId: Id;
  mode: 'own_funds' | 'supplier_finance';
  amountPiastres: number;
  scheduledFor: string;
  repaymentDate?: string;           // supplier finance: when the SME repays Tadfuq
  etaInvoiceUuid?: string;
  status: SupplierPaymentStatus;
  approvalsRequired: number;
  approvals: { approverId: string; at: string }[];
  providerRef?: string;
  financingRequestId?: Id;
  createdAt: string;
}

export interface AuditEntry {
  at: string;
  actor: string;
  action: string;
  entity: string;
  entityId: string;
  details: Record<string, unknown>;
}
