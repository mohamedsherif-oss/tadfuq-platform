export interface AppDoc { id: string; docType: string; fileName: string; contentType: string; sizeBytes: number; issuedOn?: string; uploadedAt: string }
export interface AppOwner { id: string; fullName: string; nationality: string; idType: string; idLast4: string; dateOfBirth: string; sharePercent: number; roles: string[]; pep: boolean; reviewStatus?: string }
export interface PayoutVerification {
  status: 'none' | 'pending_send' | 'sent' | 'verified' | 'failed' | 'expired' | 'cancelled';
  code?: string; ibanLast4?: string; sentAt?: string; expiresAt?: string; attemptsLeft?: number;
  /** Pilot only: the amount the simulated bank "sent". */
  simulatedAmount?: string;
}
export interface Application {
  smeId: string; legalName: string; taxRegistrationNo: string; status: 'draft' | 'in_review' | 'active' | 'declined' | 'suspended';
  submittedAt?: string; decisionNote?: string; canSubmit: boolean; blocking: string[];
  steps: {
    eta: { done: boolean; turnover12mPiastres?: number; monthsHistory?: number; invoiceCount12m?: number; proposedLimit?: number };
    payoutAccount: { done: boolean; bank?: string; ibanLast4?: string; verification: PayoutVerification };
    documents: { done: boolean; missing: string[]; commercialRegisterExpired: boolean; files: AppDoc[] };
    owners: { done: boolean; totalSharePercent: number; people: AppOwner[] };
    identity: { done: boolean; latest?: { status: string; reason?: string; at: string } };
  };
}
