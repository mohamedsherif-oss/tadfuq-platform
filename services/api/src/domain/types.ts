import type { Grade } from '../config/index.js';

export type Id = string;

export type SmeStatus = 'draft' | 'in_review' | 'active' | 'declined' | 'suspended';

export interface Sme {
  id: Id;
  legalName: string;
  taxRegistrationNo: string;
  status: SmeStatus;
  sector?: string;
  registeredAddress?: string;
  /** What the ETA link found when the company applied. */
  etaProfile?: { turnover12mPiastres: number; monthsHistory: number; invoiceCount12m: number; proposedLimitPiastres: number };
  submittedAt?: string;
  decisionNote?: string;
  payoutBank?: string;
  payoutAccountHolder?: string;
  /** Financing facility: set only by an approved credit review. */
  facility?: Facility;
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
  iscoreCheckedAt?: string;
  /** Registered buyers confirm invoices and pay Tadfuq directly (collection route 1). */
  buyerPortalStatus?: 'not_registered' | 'invited' | 'pending_verification' | 'registered' | 'suspended';
  /** For concentration limits. */
  sector?: string;
  groupName?: string;
  /** Who to notify at an unregistered buyer (notices of assignment). */
  contact?: { name?: string; phone?: string; email?: string; address?: string };
  /** The Buyer Portal terms the buyer signed: it pays Tadfuq for invoices assigned to it. */
  buyerTerms?: { documentHash: string; signatureRef: string; signedBy: string; signedAt: string; version: string };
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

/**
 * offered → accepted (agreement signed, invoices frozen on the FRA registry) → in_batch (in a payout batch)
 * → disbursed → settled | defaulted → written_off. Also declined, expired, cancelled.
 */
export type FactoringStatus =
  | 'offered' | 'accepted' | 'in_batch' | 'disbursed' | 'settled' | 'defaulted' | 'written_off' | 'declined' | 'expired' | 'cancelled';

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
  /** TQ-XXXXXXXX: quoted on repayments so the bank line matches automatically. */
  reference: string;
  /** When the advance must be repaid: the latest invoice due date (brought forward on acceleration). */
  dueDate?: string;
  agreement?: { documentHash: string; signatureRef: string; signedBy: string; signedAt: string; version: string };
  batchId?: string;
  /** The partner bank line that funds this advance. */
  fundingLineId?: string;
  /** Share of the advance drawn from that line; the rest is Tadfuq's own funds. */
  fundingShareBps?: number;
  insurance?: { insurer: string; policyRef: string; coveredPiastres: number; premiumPiastres: number; claimRef?: string; claimStatus?: string };
  /** The buyer must be sent a notice of assignment (route notified at payout; any route at default). Sent in step 7. */
  noticeDue?: boolean;
  acceleratedAt?: string;
  defaultedAt?: string;
  closedAt?: string;
  createdAt: string;
}

export type LedgerKind =
  | 'advance' | 'late_interest' | 'dilution' | 'repayment_interest' | 'repayment_principal' | 'rebate' | 'write_off' | 'recovery';

/** One money event on an advance. Balances are always sums of these. */
export interface LedgerEntry {
  id: Id;
  requestId: Id;
  kind: LedgerKind;
  amountPiastres: number;
  valueDate: string;
  ref?: string;
  note?: string;
  createdBy: string;
  createdAt: string;
}

export interface PayoutItem { kind: 'advance' | 'rebate'; requestId: Id; smeId: Id; iban: string; beneficiary: string; amountPiastres: number; providerRef?: string; status?: 'accepted' | 'rejected'; reason?: string }

export interface PayoutBatch {
  id: Id;
  status: 'prepared' | 'approved' | 'sent' | 'rejected';
  items: PayoutItem[];
  totalPiastres: number;
  approvalId?: string;
  preparedBy: string;
  preparedAt: string;
  sentAt?: string;
}

export interface BankTransaction {
  id: Id;
  account: string;
  bankRef: string;
  valueDate: string;
  amountPiastres: number;
  narrative: string;
  payerName?: string;
  status: 'unmatched' | 'matched' | 'pending_approval' | 'refund_due' | 'ignored';
  matchedRequestId?: Id;
  matchMethod?: 'reference' | 'invoice' | 'manual';
  importedBy: string;
  importedAt: string;
}

export interface SmeSupplier {
  id: Id;
  smeId: Id;
  counterpartyId: Id;
  iban: string;
  accountName: string;
  verification: 'pending' | 'verified' | 'failed';
  screening: 'pending' | 'clear' | 'hit';
  /** screening_review: a sanctions/AML hit waits for compliance (two people); blocked: confirmed hit. */
  status: 'active' | 'screening_review' | 'blocked' | 'removed';
  /** A new bank account waiting for a second company user to confirm it. */
  pendingChange?: { iban: string; accountName: string; requestedBy: string; requestedAt: string; verification: 'verified' | 'failed' };
  screeningReview?: { decision: 'clear' | 'block'; by: string; at: string; approvalId?: string };
  addedBy?: string;
  createdAt: string;
  updatedAt?: string;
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
  /** The maker; never one of the approvers. */
  createdBy?: string;
  /** SP-XXXXXXXX, shown to the SME and sent to the bank. */
  reference?: string;
  mandateId?: Id;
  /** The supplier account used, fixed when the last approval is given. */
  payeeIban?: string;
  submittedAt?: string;
  paidAt?: string;
  cancelledBy?: string;
  cancelReason?: string;
  failureReason?: string;
  createdAt: string;
  updatedAt?: string;
}

/** The SME's authority for its own bank to execute Tadfuq-routed payments, up to a daily limit. */
export interface PaymentMandate {
  id: Id;
  smeId: Id;
  iban: string;
  dailyLimitPiastres: number;
  status: 'pending_signature' | 'active' | 'revoked' | 'replaced';
  documentHash: string;
  signSessionId?: string;
  signatureRef?: string;
  signedBy?: string;
  signedAt?: string;
  providerRef?: string;
  revokedBy?: string;
  revokedAt?: string;
  createdBy: string;
  createdAt: string;
}

export interface CashflowSettings {
  smeId: Id;
  openingBalancePiastres: number;
  balanceAsOf: string;
  minBufferPiastres: number;
  horizonDays: number;
  recurring: { name: string; amountPiastres: number; dayOfMonth: number }[];
  alerts: boolean;
  updatedBy: string;
  updatedAt: string;
}

export interface StoredForecast {
  id: Id;
  smeId: Id;
  asOf: string;
  modelVersion: string;
  requestHash: string;
  result: unknown;
  requestedBy: string;
  createdAt: string;
}

export interface CashflowAlert {
  id: Id;
  smeId: Id;
  gapStart: string;
  shortfallPiastres: number;
  probability: number;
  forecastId: Id;
  sentAt: string;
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
  | 'settings.change' | 'staff.change' | 'writeoff.approve' | 'report.approve' | 'aml.high_risk_decision' | 'payment.match' | 'funding_line.change'
  | 'privacy.erasure' | 'outsourcing.change';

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

export type CompanyRole = 'owner' | 'signatory' | 'finance_manager' | 'viewer';

/** A person who uses a company's account, with their role in that company. */
export interface CompanyUser {
  id: Id;
  smeId: Id;
  subject?: string;                 // Keycloak user id, once they have signed up
  phone: string;                    // E.164
  fullName: string;
  email?: string;
  role: CompanyRole;
  status: 'invited' | 'active' | 'removed';
  invitedBy?: string;
  createdAt: string;
  updatedAt: string;
}

export type DocumentType = 'commercial_register' | 'tax_card' | 'signatory_national_id' | 'bank_letter' | 'bank_statement' | 'other';

export interface SmeDocument {
  id: Id;
  smeId: Id;
  docType: DocumentType;
  fileName: string;
  contentType: 'application/pdf' | 'image/jpeg' | 'image/png' | 'text/csv';
  sizeBytes: number;
  sha256: string;
  storageKey: string;
  issuedOn?: string;
  uploadedBy: string;
  uploadedAt: string;
  superseded: boolean;
}

export type OwnerRole = 'shareholder' | 'director' | 'manager' | 'signatory';

export interface SmeOwner {
  id: Id;
  smeId: Id;
  fullName: string;
  nationality: string;              // ISO 3166 alpha-2
  idType: 'national_id' | 'passport';
  idNumberEnc: string;              // encrypted; never returned
  idLast4: string;
  dateOfBirth: string;
  shareBps: number;                 // 10000 = 100%
  roles: OwnerRole[];
  pep: boolean;
  reviewStatus: 'pending' | 'verified' | 'rejected';
  createdAt: string;
}

export interface IdentityCheck {
  id: Id;
  smeId: Id;
  subject: string;
  fullName: string;
  nationalIdLast4: string;
  dateOfBirth: string;
  status: 'verified' | 'checking' | 'not_verified';
  reason?: string;
  providerRef?: string;
  createdAt: string;
}

export interface PayoutVerification {
  id: Id;
  smeId: Id;
  iban: string;
  code: string;                     // LFV-XXXXXX
  amountHash: string;
  amountEnc: string;
  status: 'pending_send' | 'sent' | 'verified' | 'failed' | 'cancelled';
  attempts: number;
  providerRef?: string;
  sentAt?: string;
  expiresAt?: string;
  createdAt: string;
}

export interface Facility {
  status: 'none' | 'active' | 'suspended' | 'expired';
  limitPiastres?: number;
  sellerScore?: number;
  sellerGrade?: 'A' | 'B' | 'C' | 'D';
  approvedAt?: string;
  reviewDueOn?: string;            // annual review date; no new financing after it
  reviewId?: string;
}

export interface BureauReport {
  id: Id;
  subjectType: 'sme' | 'buyer';
  subjectId: Id;
  taxNo: string;
  provider: string;
  providerRef: string;
  score?: number;
  band?: 'A' | 'B' | 'C' | 'D' | 'E';
  summary: BureauSummary;
  pulledBy: string;
  pulledAt: string;
}

export interface BureauSummary {
  activeFacilitiesPiastres: number;
  overdueAccounts: number;
  worstDaysPastDue: number;        // over the last 24 months
  returnedCheques12m: number;
  writtenOff: boolean;             // any written-off or legal-action account
  inquiries6m: number;
}

export interface CreditReview {
  id: Id;
  smeId: Id;
  kind: 'initial' | 'annual' | 'ad_hoc';
  status: 'draft' | 'proposed' | 'approved' | 'rejected' | 'superseded';
  policyVersion: string;
  inputs: Record<string, unknown>;
  sellerScore: number;
  sellerGrade: 'A' | 'B' | 'C' | 'D';
  scoreBreakdown: Record<string, number>;
  ruleLimitPiastres: number;
  hardStops: string[];
  flags: string[];
  recommendation: 'approve' | 'decline';
  decision?: 'approve' | 'decline';
  proposedLimitPiastres?: number;
  officerNote?: string;
  approvalId?: string;
  createdBy: string;
  createdAt: string;
  decidedAt?: string;
}

export type BuyerRole = 'buyer_admin' | 'buyer_approver' | 'buyer_viewer';

/** A person who uses the Buyer Portal for a buyer company. */
export interface BuyerUser {
  id: Id;
  counterpartyId: Id;
  subject?: string;
  phone: string;
  fullName: string;
  email?: string;
  role: BuyerRole;
  status: 'invited' | 'active' | 'removed';
  invitedBy?: string;
  createdAt: string;
  updatedAt: string;
}

/** The buyer's answer on an invoice offered for financing on route 1. */
export interface InvoiceConfirmation {
  id: Id;
  invoiceId: Id;
  counterpartyId: Id;
  requestId: Id;
  status: 'confirmed' | 'disputed';
  note?: string;
  decidedBy: string;
  decidedAt: string;
}

export interface AssignmentNotice {
  id: Id;
  requestId: Id;
  counterpartyId: Id;
  reason: 'payout' | 'default' | 'acceleration';
  content: Record<string, unknown>;
  documentHash: string;
  channels: ('portal' | 'sms' | 'email' | 'courier')[];
  status: 'sent' | 'acknowledged';
  courierRef?: string;
  sentAt: string;
  acknowledgedAt?: string;
  acknowledgedBy?: string;
}

export interface PartnerBank { id: Id; name: string; code: string; createdBy: string; createdAt: string }

export interface LineEligibility {
  grades: ('A' | 'B' | 'C' | 'D')[];
  maxTenorDays: number;
  maxDaysPastDue: number;           // receivables later than this leave the borrowing base
  excludedSectors: string[];
  routes: CollectionRoute[];
}

export interface LineCovenants {
  maxPar30Bps: number;              // share of outstanding 30+ days past due
  maxSingleBuyerShareBps: number;   // largest buyer's share of the line's receivables
  maxLeverage: number;              // Tadfuq's total borrowing / equity
  shareTestsFromPiastres: number;   // share-based tests apply once the line has drawn this much
}

export interface FundingLine {
  id: Id;
  bankId: Id;
  name: string;
  limitPiastres: number;
  costBps: number;
  advanceRateBps: number;
  eligibility: LineEligibility;
  covenants: LineCovenants;
  startsOn: string;
  maturesOn: string;
  status: 'active' | 'held_by_bank' | 'covenant_breach' | 'closed';
  holdReason?: string;
  priority: number;
  createdAt: string;
}

export interface LineCheck { id: Id; lineId: Id; checkedOn: string; metrics: Record<string, number>; breaches: string[]; createdAt: string }

export interface BankUser {
  id: Id;
  bankId: Id;
  subject?: string;
  phone: string;
  fullName: string;
  email?: string;
  role: 'bank_admin' | 'bank_viewer';
  status: 'invited' | 'active' | 'removed';
  invitedBy?: string;
  createdAt: string;
  updatedAt: string;
}

// --- Accounting (step 10) ----------------------------------------------------------------------------------
export interface GlLine { account: string; analytic?: string; label: string; debit: number; credit: number }   // piastres

export interface GlJournal {
  id: Id;
  ref: string;
  journalDate: string;
  lines: GlLine[];
  totalPiastres: number;
  linesHash: string;
  status: 'pending' | 'posted' | 'failed';
  moveId?: string;
  error?: string;
  attempts: number;
  createdBy: string;
  createdAt: string;
  postedAt?: string;
}

export interface GlReconciliation {
  id: Id;
  asOf: string;
  status: 'ok' | 'differences';
  accounts: { account: string; name: string; subledger: number; gl: number; difference: number }[];
  loanCore: { reference: string; contractId: string; subledger: number; loanCore: number; difference: number }[];
  unpostedJournals: number;
  runBy: string;
  createdAt: string;
}

export interface FeeInvoice {
  id: Id;
  requestId: Id;
  smeId: Id;
  ref: string;
  issueDate: string;
  netPiastres: number;
  taxPiastres: number;
  totalPiastres: number;
  status: 'pending' | 'issued' | 'failed';
  odooInvoiceId?: string;
  number?: string;
  etaUuid?: string;
  etaStatus?: 'pending' | 'valid' | 'invalid' | 'rejected';
  error?: string;
  createdAt: string;
  updatedAt: string;
}

// --- Compliance (step 11): AML/CFT, complaints, regulatory reports, data protection --------------------------
/** Common shape of compliance records; the rest is kept as JSON. */
export interface DocBase {
  id: Id;
  ref?: string;
  smeId?: Id;
  subject?: string;
  status: string;
  dueAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** One per SME (id = SME id): its AML/CFT risk rating, EDD and any freeze. */
export interface AmlProfile extends DocBase {
  status: 'ok' | 'edd_required' | 'frozen' | 'prohibited';
  level: 'low' | 'medium' | 'high';
  score: number;
  factors: { factor: string; points: number }[];
  policyVersion: string;
  screening: { entity: string; name: string; result: 'clear' | 'hit' }[];
  edd?: { sourceOfFunds: string; beneficialOwnersVerified: boolean; siteVisit?: string; notes?: string; approvedBy: string; approvedAt: string; level: AmlProfile['level'] };
  frozen?: { reason: string; by: string; at: string; approvalId?: string };
  ratedAt: string;
  ratedBy: string;
  nextReviewOn: string;
}

export interface AmlAlert extends DocBase {
  status: 'open' | 'closed' | 'in_case';
  rule: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  summary: string;
  details: Record<string, unknown>;
  dedupeKey: string;
  requestId?: Id;
  transactionId?: Id;
  caseId?: Id;
  closedBy?: string;
  closeReason?: string;
}

export interface AmlCase extends DocBase {
  status: 'open' | 'closed_no_action' | 'str_proposed' | 'str_filed';
  alertIds: Id[];
  openedBy: string;
  notes: { by: string; at: string; text: string }[];
  str?: { grounds: string; freeze: boolean; approvalId: string; proposedBy: string; approvedBy?: string; filedAt?: string; emlcuRef?: string };
  closedBy?: string;
  closeReason?: string;
}

export interface Complaint extends DocBase {
  status: 'open' | 'in_progress' | 'resolved' | 'reopened' | 'closed';
  raisedBy: string;
  raisedByPhone?: string;
  category: string;
  title: string;
  description: string;
  lang: 'en' | 'ar';
  relatedReference?: string;
  level: 1 | 2;
  assignee?: string;
  events: { at: string; by: string; kind: 'received' | 'acknowledged' | 'note' | 'response' | 'resolved' | 'reopened' | 'closed' | 'assigned'; text?: string; visibleToCustomer: boolean }[];
  acknowledgedAt?: string;
  resolvedAt?: string;
  outcome?: 'upheld' | 'partially_upheld' | 'not_upheld';
  remedy?: string;
  overdueFlagged?: boolean;
}

export interface RegulatoryReport extends DocBase {
  status: 'draft' | 'pending_approval' | 'approved' | 'submitted';
  type: 'fra_portfolio' | 'fra_complaints' | 'aml_summary' | 'outsourcing_register';
  period: string;
  data: Record<string, unknown>;
  hash: string;
  generatedBy: string;
  approvalId?: string;
  approvedBy?: string;
  approvedAt?: string;
  submittedBy?: string;
  submittedAt?: string;
  submissionRef?: string;
}

export interface Consent extends DocBase {
  status: 'granted' | 'withdrawn';
  purpose: 'privacy_notice' | 'credit_bureau' | 'marketing' | 'data_sharing_banks';
  version: string;
  channel: string;
}

export interface DataRequest extends DocBase {
  status: 'open' | 'completed' | 'refused' | 'erasure_pending_approval';
  type: 'access' | 'correction' | 'erasure' | 'objection';
  details: string;
  phone?: string;
  response?: string;
  export?: Record<string, unknown>;
  handledBy?: string;
  closedAt?: string;
  overdueFlagged?: boolean;
}

export interface DataBreach extends DocBase {
  status: 'open' | 'pdpc_notified' | 'closed';
  discoveredAt: string;
  description: string;
  dataCategories: string[];
  recordsAffected: number;
  containment: string;
  reportedBy: string;
  pdpcNotifiedAt?: string;
  pdpcRef?: string;
  customersNotifiedAt?: string;
  closedAt?: string;
  lessons?: string;
  overdueFlagged?: boolean;
}

/** FRA Decree 141 outsourcing register entry. */
export interface Vendor extends DocBase {
  status: 'active' | 'retired';
  name: string;
  service: string;
  dataCategories: string[];
  storesCustomerData: boolean;
  location: { country: string; city?: string };
  critical: boolean;
  contractStart?: string;
  contractEnd?: string;
  fraNotifiedOn?: string;
  exitPlan?: string;
}
