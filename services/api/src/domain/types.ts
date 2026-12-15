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
  collectionRoute: CollectionRoute;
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
  etaInvoiceUuid?: string;
  status: SupplierPaymentStatus;
  approvalsRequired: number;
  approvals: { approverId: string; at: string }[];
  providerRef?: string;
  financingRequestId?: Id;
  createdAt: string;
}

export interface AuditEntry {
  id?: number;
  at: string;
  actor: string;
  action: string;
  entity: string;
  entityId: string;
  details: Record<string, unknown>;
  prevHash?: string;                // hash chain (FRA Decision 140 digital record)
  hash?: string;
}

/**
 * Collection routes (decided 15 Dec 2026):
 *  - buyer_direct: the buyer is registered on the Buyer Portal, confirms the invoice and pays Tadfuq.
 *    Higher advance rate (+10 points, capped 95%), lower margin, grade D eligible.
 *  - notified: buyer not registered, sent a notice of assignment, pays Tadfuq.
 *  - undisclosed: the SME collects and repays Tadfuq; the buyer is told only on default.
 */
export type CollectionRoute = 'buyer_direct' | 'notified' | 'undisclosed';

/** Generic maker-checker request: one person proposes, a different person decides. */
export interface Approval {
  id: Id;
  kind: ApprovalKind;
  entity: string;
  entityId: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  makerId: string;
  makerAt: string;
  checkerId?: string;
  checkerAt?: string;
  reason?: string;
}
export type ApprovalKind =
  | 'credit.approve' | 'credit.change_terms' | 'payout.approve' | 'payout_account.change'
  | 'settings.change' | 'staff.change' | 'writeoff.approve' | 'report.approve' | 'aml.high_risk_decision';

/** One sign-in or step-up attempt (FRA Decision 140 of 2023: time, device, network, location). */
export interface SignInEvent {
  id: number;
  at: string;
  subject: string;                  // Keycloak user id
  realm: 'customers' | 'staff';
  method: string;                   // password, passkey, sms_location, sms_selfie, email_location, totp
  factors: string[];
  outcome: 'success' | 'failure' | 'locked';
  ip?: string;
  userAgent?: string;
  location?: { lat: number; lon: number; accuracyM?: number };
}
