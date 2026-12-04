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
  // Platform fields (application, terms, payout account, people)
  status?: import('./platform.js').CompanyStatus;
  sector?: string;
  etaLink?: import('./platform.js').EtaLink;
  payoutAccount?: import('./platform.js').PayoutAccount;
  owners?: import('./platform.js').Owner[];
  terms?: import('./platform.js').CompanyTerms;
  decision?: import('./platform.js').ApplicationDecision;
  submittedAt?: string;
  financingPaused?: { at: string; reason: string };
  kycAttempts?: string[];           // timestamps, 3 per 24 hours
}

export interface Counterparty {
  id: Id;
  taxRegistrationNo: string;
  legalName: string;
  iscoreBand?: 'A' | 'B' | 'C' | 'D' | 'E';
  blocked: boolean;
  defaultPaymentTermsDays: number;
  limitPiastres?: number;           // buyer limit set by Credit; otherwise the default
  group?: string;                   // related buyers whose exposure is added up
  watchlist?: boolean;              // set when a client defaults on this buyer's invoices
  approved?: boolean;               // false = not approved as a buyer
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
  at: string;
  actor: string;
  action: string;
  entity: string;
  entityId: string;
  details: Record<string, unknown>;
  prevHash?: string;
  hash?: string;
}

/** A person who signs in to the portal (FRA Decision 140: password + two more factors). */
export interface User {
  id: Id;
  fullName: string;
  mobile: string;                   // E.164, e.g. +201001234567
  email?: string;
  emailConfirmed: boolean;
  passwordHash?: string;            // scrypt, "salt:hash"; absent until set-up
  secondSteps: import('./platform.js').SecondStep[];
  smsLocationEnabled: boolean;      // backup: SMS code + location
  lang: 'en' | 'ar';                // SMS messages follow it
  smeId?: Id;
  role: 'owner' | 'signatory' | 'finance';
  failedLogins: string[];           // timestamps, 5 in 15 minutes locks the account
  lockedUntil?: string;
  identityPhotoSha256?: string;     // from e-KYC, compared with sign-in selfies
  createdAt: string;
}

/** One e-KYC attempt for the SME's legal representative. Images are not kept, only their hashes. */
export interface KycSession {
  id: Id;
  smeId: Id;
  userId?: Id;
  provider: string;
  providerRef: string;
  nationalIdNo: string;             // masked except the last 4 digits when returned to clients
  status: 'started' | 'verified' | 'rejected';
  documents: { side: 'front' | 'back' | 'selfie'; sha256: string; bytes: number; at: string }[];
  result?: KycResult;
  createdAt: string;
}

export interface KycResult {
  status: 'verified' | 'rejected';
  checks: { name: 'document_authentic' | 'data_match' | 'face_match' | 'liveness' | 'sanctions'; passed: boolean; score?: number }[];
  extracted: { fullName?: string; dateOfBirth?: string; gender?: 'male' | 'female'; governorate?: string };
  reasons: string[];
}
