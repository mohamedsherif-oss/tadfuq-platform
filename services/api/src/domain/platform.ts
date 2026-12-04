// Domain types for the full customer platform (merged with the Limitless Finance
// system manual v2.0): applications, sign-in under FRA Decision 140, payout-account
// verification, advances under two financing models, repayments, dilution,
// default, advisory and complaints.

import type { Id } from './types.js';

export type CompanyStatus = 'draft' | 'in_review' | 'active' | 'declined' | 'suspended';

/**
 * How a client is financed, chosen per client at approval:
 *  - advance:   the client receives an advance for a fixed term (30/45/60/90 days)
 *               and repays it itself; a fee per 30 days, charged by the day.
 *  - factoring: the buyer pays the invoice at its due date; the client receives the
 *               advance less an upfront discount, then the remainder.
 */
export type FinancingModel = 'advance' | 'factoring';

export interface CompanyTerms {
  model: FinancingModel;
  creditLimitPiastres: number;
  advanceRateBps: number;            // advance model; factoring uses the grade's rate
  monthlyFeeBps: number;             // advance model: fee per 30 days
  termsDays: number[];               // advance model: 30, 45, 60, 90
  lateInterestMonthlyBps: number;
  approvedAt: string;
  approvedBy: string;
  note?: string;
}

export interface EtaLink {
  linkedAt: string;
  turnover12mPiastres: number;
  monthsHistory: number;
  invoicesIssued: number;
  proposedLimitPiastres: number;
}

export type PayoutVerification = 'pending' | 'sent' | 'verified' | 'failed';

/** The company's own account; every new or changed one is confirmed by a test transfer (FRA Decision 140). */
export interface PayoutAccount {
  bank: string;
  holder: string;
  iban: string;
  status: PayoutVerification;
  testRef: string;                   // TQV-XXXXXX, in the transfer description
  testAmountPiastres: number;        // below EGP 1; never shown to staff or the customer
  attempts: number;
  sentAt?: string;
  deadline?: string;                 // 7 days after sending
  verifiedAt?: string;
  createdAt: string;
}

export type DocumentKind = 'commercial_register' | 'tax_card' | 'signatory_id' | 'bank_letter' | 'other';

export interface CompanyDocument {
  id: Id;
  smeId: Id;
  kind: DocumentKind;
  fileName: string;
  mime: string;
  bytes: number;
  sha256: string;
  uploadedAt: string;
  uploadedBy: string;
}

export interface Owner {
  id: Id;
  fullName: string;
  roles: ('owner' | 'director' | 'signatory')[];
  nationality: string;
  idNumber: string;                  // encrypted at rest in production; last 4 shown
  dateOfBirth: string;
  sharePct: number;                  // 0–100
  pep: boolean;
  review?: 'verified' | 'rejected';
}

export interface ApplicationDecision { at: string; by: string; outcome: 'approved' | 'declined'; note?: string }

export type SecondStep = 'sms_location' | 'sms_selfie' | 'email_location' | 'passkey';

export interface SignInRecord {
  id: Id;
  userId: Id;
  at: string;
  method: 'sms_code_setup' | SecondStep | 'password_reset';
  factors: string[];
  device: string;
  ip: string;
  location?: string;
  outcome: 'success' | 'failed' | 'locked';
}

export type AdvanceStatus = 'quoted' | 'paying_out' | 'active' | 'overdue' | 'repaid' | 'cancelled';

export interface AdvancePayment {
  id: Id;
  at: string;                         // value date
  amountPiastres: number;
  bankRef: string;
  split: { dilution: number; lateInterest: number; fee: number; principal: number };
  recordedBy: string;
}

export interface Dilution {
  id: Id;
  invoiceId: Id;
  internalId?: string;
  reason: 'credited' | 'cancelled';
  amountPiastres: number;
  dueDate: string;                    // 5 business days
  paidPiastres: number;
  status: 'to_repay' | 'overdue' | 'repaid' | 'closed';
  createdAt: string;
}

export interface Signature {
  provider: string;
  ref: string;
  at: string;
  ip: string;
  device: string;
  lang: 'en' | 'ar';
  agreementSha256: string;
  signerName: string;
  signerMobile: string;
}

export interface Advance {
  id: Id;
  ref: string;                        // TQ-24201
  smeId: Id;
  model: FinancingModel;
  invoiceIds: Id[];
  invoiceNets: { invoiceId: Id; netPiastres: number; counterpartyId: Id }[];
  invoiceTotalPiastres: number;       // net of credit notes at signing
  advanceRateBps: number;
  advancePiastres: number;
  termDays: number;                   // advance model: chosen term; factoring: days to latest due date
  monthlyFeeBps: number;              // advance model
  feePiastres: number;                // advance model: fee for the full term; factoring: processing fee
  discountPiastres: number;           // factoring only
  annualRateBps?: number;             // factoring only
  grade?: string;                     // factoring only
  assessmentIds: Id[];
  repayDate: string;                  // advance model: payout + term; factoring: latest due date
  status: AdvanceStatus;
  inDefault?: { at: string; reason: string };
  accelerated?: { at: string; byAdvanceId: Id; byRef: string };
  quoteExpiresAt: string;
  agreementVersion: string;
  signature?: Signature;
  payout?: { preparedBy: string; preparedAt: string; approvedBy?: string; approvedAt?: string; bankRef?: string; paidOutAt?: string };
  registryFreezeRefs: string[];
  payments: AdvancePayment[];
  dilutions: Dilution[];
  lateInterestRateMonthlyBps: number;
  cancelledAt?: string;
  cancelReason?: string;
  repaidAt?: string;
  remindersSent: string[];
  signingRequestRef?: string;
  createdAt: string;
}

export const ADVISORY_SERVICES = ['formation', 'contracts', 'legal_advice', 'compliance_review', 'data_protection'] as const;
export type AdvisoryService = (typeof ADVISORY_SERVICES)[number];
export type AdvisoryStatus = 'received' | 'proposal_ready' | 'in_progress' | 'completed' | 'cancelled';

export interface AdvisoryRequest {
  id: Id;
  ref: string;                        // ADV-10001
  smeId?: Id;
  contact?: { name: string; mobile?: string; email?: string; company?: string };  // website enquiries
  plan: 'per_engagement' | 'retainer';
  services: AdvisoryService[];
  message: string;
  status: AdvisoryStatus;
  proposal?: { amountPiastres: number; period: string; at: string };
  createdAt: string;
}

export const COMPLAINT_CATEGORIES = ['fees', 'payout_delay', 'repayment_collection', 'customer_service', 'personal_data', 'staff_conduct', 'app_website', 'other'] as const;
export type ComplaintCategory = (typeof COMPLAINT_CATEGORIES)[number];

export interface Complaint {
  id: Id;
  ref: string;                        // CMP-10001
  smeId?: Id;
  userId?: Id;
  contact?: { name: string; mobile?: string; email?: string };
  category: ComplaintCategory;
  subject: string;
  advanceRef?: string;
  status: 'received' | 'in_progress' | 'resolved';
  firstReplyDue: string;              // 2 business days
  answerDue: string;                  // 15 business days
  messages: { at: string; from: 'customer' | 'tadfuq'; text: string; internal?: boolean }[];
  outcome?: 'upheld' | 'partly_upheld' | 'not_upheld' | 'withdrawn';
  createdAt: string;
}

export interface ContactMessage { id: Id; name: string; email?: string; mobile?: string; message: string; createdAt: string }
