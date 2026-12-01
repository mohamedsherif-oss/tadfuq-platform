// Client for the Tadfuq API (served under /api by nginx and by the Vite dev proxy).

const BASE = '/api';

export type Step = 'sms_location' | 'sms_selfie' | 'email_location' | 'passkey';
export type CompanyStatus = 'draft' | 'in_review' | 'active' | 'declined' | 'suspended';

export interface User {
  id: string; fullName: string; mobile: string; email?: string; emailConfirmed: boolean; secondSteps: Step[]; smsLocationEnabled: boolean;
  lang: 'en' | 'ar'; smeId?: string; role: string; hasPassword: boolean; identityPhoto: boolean;
}
export interface PayoutView { bank: string; holder: string; status: 'pending' | 'sent' | 'verified' | 'failed'; testRef: string; attempts: number; sentAt?: string; deadline?: string; ibanLast4: string; ibanMasked?: string }
export interface Sme {
  id: string; legalName: string; taxRegistrationNo: string; sector?: string; status?: CompanyStatus; kycStatus: 'pending' | 'verified' | 'rejected';
  etaLink?: { linkedAt: string; turnover12m: number; monthsHistory: number; invoicesIssued: number; proposedLimit: number };
  payoutAccount?: PayoutView; terms?: { model: 'advance' | 'factoring'; creditLimit: number; advanceRateBps: number; monthlyFeeBps: number; termsDays: number[]; lateInterestMonthlyBps: number };
  decision?: { outcome: 'approved' | 'declined'; note?: string; at: string }; financingPaused?: { at: string; reason: string }; submittedAt?: string;
}
export interface Me { user: User; scope: 'setup' | 'full'; needs: { password: boolean; secondStep: boolean; email: boolean }; sme?: Sme; methods: Step[] }
export interface Owner { id: string; fullName: string; roles: ('owner' | 'director' | 'signatory')[]; nationality: string; idNumber: string; dateOfBirth: string; sharePct: number; pep: boolean }
export interface KycCheck { name: 'document_authentic' | 'data_match' | 'face_match' | 'liveness' | 'sanctions'; passed: boolean; score?: number }
export interface KycSession { id: string; status: 'started' | 'verified' | 'rejected'; nationalIdNo: string; result?: { status: string; checks: KycCheck[]; reasons: string[]; extracted: Record<string, string> } }
export interface ApplicationView {
  sme: Sme; owners: Owner[]; payoutAccount?: PayoutView; testDaysLeft?: number; kyc?: KycSession; kycAttemptsLeft: number;
  documents: { id: string; kind: string; fileName: string; bytes: number; uploadedAt: string }[];
  checklist: { etaLinked: boolean; payoutAccount: boolean; payoutVerified: boolean; documents: boolean; missingDocuments: string[]; owners: boolean; sharesDeclared: number; minShares: number; signatory: boolean; identity: boolean; emailConfirmed: boolean };
  user: { fullName: string; email?: string; emailConfirmed: boolean };
}
export interface Reason { code: string; text: string }
export interface Invoice {
  id: string; etaUuid: string; internalId?: string; docType: 'I' | 'C' | 'D'; etaStatus: string; direction: 'receivable' | 'payable';
  counterparty?: string; counterpartyTaxNo?: string; issuedAt: string; dueDate: string; total: number; net: number; paidAt?: string;
  eligible: boolean; reasons: Reason[]; advance?: { id: string; ref: string; status: AdvanceStatus };
}
export type AdvanceStatus = 'quoted' | 'paying_out' | 'active' | 'overdue' | 'repaid' | 'cancelled';
export interface Advance {
  id: string; ref: string; model: 'advance' | 'factoring'; status: AdvanceStatus; inDefault?: { at: string; reason: string }; accelerated?: { at: string; byAdvanceId: string; byRef: string };
  invoices: { id: string; internalId?: string; etaUuid: string; dueDate: string; net: number; counterparty?: string; etaStatus: string }[];
  invoiceTotal: number; advanceRateBps: number; advance: number; termDays: number; monthlyFeeBps: number; fee: number; discount: number; annualRateBps?: number; grade?: string;
  payout: number; repayDate: string; quoteExpiresAt: string; createdAt: string; paidOutAt?: string; payoutBankRef?: string; registryFreezeRefs: string[];
  signature?: { provider: string; ref: string; at: string; lang: string; agreementSha256: string; signerName: string };
  payments: { id: string; at: string; amount: number; bankRef: string; split: { dilution: number; lateInterest: number; fee: number; principal: number } }[];
  dilutions: { id: string; internalId?: string; reason: 'credited' | 'cancelled'; amount: number; paid: number; dueDate: string; status: 'to_repay' | 'overdue' | 'repaid' | 'closed' }[];
  balances: {
    principalOutstanding: number; feeAccrued: number; feeOutstanding: number; lateInterestAccrued: number; lateInterestPaid: number; lateInterestOutstanding: number;
    lateInterestDays: number; lateSince?: string; lateRateMonthlyBps: number; dilutionOutstanding: number; settleToday: number; scheduledRepay: number; effectiveDue: string;
    daysPastDue: number; dueToday: number; paid: number; daysToDue: number;
  };
  howToRepay: { bank: string; iban: string; reference: string };
  agreement?: { en: string; ar: string; sha256: string };
}
export interface Home {
  limit: number; used: number; available: number; paused?: { at: string; reason: string }; status: CompanyStatus;
  ready: { count: number; total: number; approxReceive: number }; readyList: { id: string; internalId?: string; counterparty?: string; dueDate: string; net: number }[];
  cashOnTheWay: { id: string; ref: string; amount: number; signedAt?: string }[];
  nextRepayment?: { id: string; ref: string; model: string; date: string; daysLeft: number; amount: number; settleToday: number; dueToday: number; overdue: boolean; lateInterest: number };
  inDefault: { id: string; ref: string }[]; recent: Advance[]; payoutAccount?: { status: string; last4: string; testRef: string };
  terms?: Sme['terms'];
}
export interface Preview {
  model: 'advance' | 'factoring'; total: number; advance: number; available: number; overLimit: boolean;
  advanceRateBps?: number; monthlyFeeBps?: number; latestDue?: string; recommended?: number; options?: { termDays: number; fee: number; repay: number; repayDate: string }[];
  discount?: number; fee?: number; receive?: number; remainder?: number; repayDate?: string; grades?: { invoiceId: string; grade: string; advanceRateBps: number; annualRateBps: number; eligible: boolean; reasons: string[] }[];
}
export interface Forecast {
  model_version: string; openingBalance: number;
  daily: { date: string; p10: number; p50: number; p90: number }[];
  gaps: { start: string; end: string; lowest_p50: number; shortfall: number; probability: number }[];
  financing_candidates: { receivable_id: string; amount: number; covers_gap_starting: string; internalId?: string }[];
  buyer_delays: { counterparty: string; median_days_late: number; samples: number }[];
}
export interface Supplier { id: string; legalName?: string; taxRegistrationNo?: string; iban: string; accountName: string; verification: string; screening: string }
export interface SupplierPayment {
  id: string; supplierId: string; mode: 'own_funds' | 'supplier_finance'; amount: number; scheduledFor: string;
  status: 'pending_approval' | 'approved' | 'submitted' | 'paid' | 'failed' | 'cancelled'; approvalsRequired: number; approvals: { approverId: string; at: string }[]; createdAt: string;
}
export interface AdvisoryRequest { id: string; ref: string; plan: 'per_engagement' | 'retainer'; services: string[]; message: string; status: string; createdAt: string; proposal?: { amountPiastres: number; period: string } }
export interface Complaint {
  id: string; ref: string; category: string; subject: string; status: 'received' | 'in_progress' | 'resolved'; firstReplyDue: string; answerDue: string; advanceRef?: string;
  messages: { at: string; from: 'customer' | 'tadfuq'; text: string }[]; createdAt: string; fra: { name: string; website: string; note: string };
}
export interface Account {
  signatory: { fullName: string; mobile: string; email?: string; emailConfirmed: boolean; lang: string };
  identity: { status: string; name?: string; nidLast4?: string; dateOfBirth?: string; at?: string; provider?: string };
  business: { legalName: string; taxRegistrationNo: string; sector?: string; status: CompanyStatus; etaLinked: boolean; etaLinkedAt?: string };
  payoutAccount?: PayoutView; owners: Owner[]; terms?: { model: 'advance' | 'factoring'; creditLimit: number; advanceRateBps: number; monthlyFeeBps: number; termsDays: number[]; lateInterestMonthlyBps: number };
  team: { id: string; fullName: string; mobile: string; role: string; you: boolean }[]; decision?: { outcome: string; note?: string; at: string };
}
export interface Security { steps: Step[]; methods: Step[]; smsLocationEnabled: boolean; email?: string; emailConfirmed: boolean; identityPhoto: boolean;
  signIns: { id: string; at: string; method: string; factors: string[]; device: string; ip: string; location?: string; outcome: string }[] }
export interface PublicSettings { advanceRateBps: number; monthlyFeeBps: number; termsDays: number[]; minTurnover: number; minMonths: number; minInvoice: number; maxDaysToDue: number;
  advisory: { catalogue: { id: string; fromEgp?: number }[]; retainerEgp: number }; fra: { name: string; website: string; note: string }; demo: boolean }
export interface Persona { key: string; company: string; taxNo: string; mobile: string; mobileE164: string; password?: string; story: string; exists: boolean }
export interface InboxMessage { at: string; to: string; text: string; kind: string; channel: 'sms' | 'email' }
export interface AuditEntry { at: string; actor: string; action: string; entity: string; entityId: string; details: Record<string, unknown> }

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

let token: string | undefined;
let onUnauthorized: (() => void) | undefined;
export const setToken = (t?: string) => { token = t; };
export const setUnauthorizedHandler = (fn: () => void) => { onUnauthorized = fn; };

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: { ...(method !== 'GET' && method !== 'DELETE' ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: method !== 'GET' && method !== 'DELETE' ? JSON.stringify(body ?? {}) : undefined,
    });
  } catch {
    throw new ApiError(0, 'network', 'network');
  }
  const text = await res.text();
  let data: { error?: string; message?: string } | undefined;
  try { data = text ? JSON.parse(text) : undefined; } catch { data = undefined; }
  if (!res.ok) {
    if (res.status === 401 && data?.error === 'unauthenticated') onUnauthorized?.();
    throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? res.statusText);
  }
  return data as T;
}

const P = '/portal';
export const api = {
  settings: () => call<PublicSettings>('GET', '/public/settings'),
  contact: (b: { name: string; email?: string; mobile?: string; company?: string; message: string }) => call('POST', '/public/contact', b),
  publicComplaint: (b: { contact: { name: string; email?: string; mobile?: string }; category: string; subject: string; text: string }) =>
    call<{ ref: string; firstReplyDue: string; answerDue: string; fra: Complaint['fra'] }>('POST', '/public/complaints', b),
  publicAdvisory: (b: { contact: { name: string; email?: string; mobile?: string; company?: string }; plan: string; services: string[]; message: string }) => call<{ ref: string }>('POST', '/public/advisory', b),

  firstStart: (mobile: string, lang: string) => call<{ userId: string; mobile: string; devCode?: string }>('POST', `${P}/auth/first`, { mobile, lang }),
  firstVerify: (mobile: string, code: string) => call<Me & { token: string }>('POST', `${P}/auth/first/verify`, { mobile, code }),
  checkPassword: (password: string) => call<{ ok: boolean; code?: string; message?: string }>('POST', `${P}/auth/password/check`, { password }),
  setPassword: (password: string) => call<Me>('POST', `${P}/auth/setup/password`, { password }),
  setSecondSteps: (steps: Step[]) => call<Me>('POST', `${P}/auth/setup/second-steps`, { steps }),
  setEmail: (email: string) => call<{ devCode?: string }>('POST', `${P}/auth/email`, { email }),
  confirmEmail: (code: string) => call<Me>('POST', `${P}/auth/email/confirm`, { code }),
  finishSetup: () => call<Me & { token: string }>('POST', `${P}/auth/setup/finish`),
  login: (identifier: string, password: string) => call<{ challengeId: string; methods: Step[]; primary: Step }>('POST', `${P}/auth/login`, { identifier, password }),
  loginStart: (challengeId: string, method: Step) => call<{ devCode?: string; sentTo?: string }>('POST', `${P}/auth/login/start`, { challengeId, method }),
  loginVerify: (b: { challengeId: string; code: string; location?: { lat: number; lng: number }; selfie?: string }) => call<Me & { token: string }>('POST', `${P}/auth/login/verify`, b),
  forgot: (mobile: string) => call<{ devCode?: string }>('POST', `${P}/auth/forgot`, { mobile }),
  reset: (b: { mobile: string; code: string; nidLast4: string; dateOfBirth: string; password: string }) => call('POST', `${P}/auth/reset`, b),
  logout: () => call('POST', `${P}/auth/logout`),
  me: () => call<Me>('GET', `${P}/me`),
  setLang: (lang: string) => call('PUT', `${P}/me/lang`, { lang }),
  security: () => call<Security>('GET', `${P}/security`),
  changePassword: (current: string, next: string) => call('POST', `${P}/security/password`, { current, next }),
  updateMethods: (b: { smsLocationEnabled?: boolean; steps?: Step[]; password?: string }) => call('PUT', `${P}/security/methods`, b),

  link: (b: { taxRegistrationNo: string; legalName: string; sector?: string }) => call<ApplicationView>('POST', `${P}/application/link`, b),
  application: () => call<ApplicationView>('GET', `${P}/application`),
  setPayout: (b: { bank: string; holder: string; iban: string }) => call<ApplicationView>('PUT', `${P}/application/payout-account`, b),
  confirmTest: (amount: string) => call<ApplicationView>('POST', `${P}/payout-account/confirm`, { amount }),
  uploadDoc: (b: { kind: string; fileName: string; data: string }) => call<ApplicationView>('POST', `${P}/application/documents`, b),
  removeDoc: (id: string) => call<ApplicationView>('DELETE', `${P}/application/documents/${id}`),
  saveOwner: (b: Omit<Owner, 'id'> & { id?: string }) => call<ApplicationView>('POST', `${P}/application/owners`, b),
  removeOwner: (id: string) => call<ApplicationView>('DELETE', `${P}/application/owners/${id}`),
  startKyc: (fullName: string, nationalIdNo: string) => call<KycSession>('POST', `${P}/application/kyc`, { fullName, nationalIdNo }),
  kycImage: (id: string, side: string, image: string) => call<KycSession>('POST', `${P}/application/kyc/${id}/images`, { side, image }),
  completeKyc: (id: string) => call<KycSession>('POST', `${P}/application/kyc/${id}/complete`),
  submitApplication: () => call<ApplicationView>('POST', `${P}/application/submit`),

  home: () => call<Home>('GET', `${P}/home`),
  invoices: () => call<Invoice[]>('GET', `${P}/invoices`),
  sync: () => call<{ created: number; dilutions: number }>('POST', `${P}/invoices/sync`),
  preview: (invoiceIds: string[]) => call<Preview>('POST', `${P}/financing/preview`, { invoiceIds }),
  quote: (b: { invoiceIds: string[]; termDays?: number; attest: boolean }) => call<Advance>('POST', `${P}/advances`, b),
  advances: () => call<Advance[]>('GET', `${P}/advances`),
  advance: (id: string) => call<Advance>('GET', `${P}/advances/${id}`),
  signingCode: (id: string, lang: string) => call<{ devCode?: string; agreementSha256: string }>('POST', `${P}/advances/${id}/signing-code`, { lang }),
  sign: (id: string, b: { code: string; lang: string; agreementSha256: string }) => call<Advance>('POST', `${P}/advances/${id}/sign`, b),

  forecast: (b: { minBuffer: number; recurringOutflows: { name: string; amount: number; day_of_month: number }[] }) => call<Forecast>('POST', `${P}/cashflow/forecast`, b),
  suppliers: () => call<Supplier[]>('GET', `${P}/suppliers`),
  addSupplier: (b: { taxRegistrationNo: string; legalName: string; iban: string; accountName: string }) => call<Supplier>('POST', `${P}/suppliers`, b),
  payments: () => call<SupplierPayment[]>('GET', `${P}/supplier-payments`),
  createPayment: (b: { supplierId: string; amount: number; scheduledFor: string; etaInvoiceUuid?: string; mode: string; repaymentDate?: string }) => call('POST', `${P}/supplier-payments`, b),
  approvePayment: (id: string, as?: string) => call('POST', `${P}/supplier-payments/${id}/approve`, { as }),

  advisory: () => call<{ catalogue: { id: string; fromEgp?: number }[]; retainerEgp: number; requests: AdvisoryRequest[] }>('GET', `${P}/advisory`),
  requestAdvisory: (b: { plan: string; services: string[]; message: string }) => call<AdvisoryRequest>('POST', `${P}/advisory`, b),
  cancelAdvisory: (id: string) => call('POST', `${P}/advisory/${id}/cancel`),
  complaints: () => call<Complaint[]>('GET', `${P}/complaints`),
  complain: (b: { category: string; subject: string; text: string; advanceRef?: string }) => call<Complaint>('POST', `${P}/complaints`, b),
  complaintMessage: (id: string, text: string) => call<Complaint>('POST', `${P}/complaints/${id}/messages`, { text }),
  account: () => call<Account>('GET', `${P}/account`),
  activity: () => call<AuditEntry[]>('GET', `${P}/activity`),

  demo: {
    personas: () => call<Persona[]>('GET', '/demo/personas'),
    signIn: (mobile: string) => call<{ token: string }>('POST', '/demo/sign-in', { mobile }),
    inbox: (to: string) => call<InboxMessage[]>('GET', `/demo/inbox?to=${encodeURIComponent(to)}`),
    testTransfer: () => call<{ ref: string; amount: string; status: string }>('GET', '/demo/test-transfer'),
    decide: (outcome: 'approved' | 'declined', model?: 'advance' | 'factoring') => call('POST', '/demo/decide', { outcome, model }),
    payout: (id: string) => call<Advance>('POST', `/demo/advances/${id}/payout`),
    repay: (id: string, amount?: number) => call<Advance>('POST', `/demo/advances/${id}/repayment`, { amount }),
    creditNote: (invoiceId: string, amount: number) => call('POST', `/demo/invoices/${invoiceId}/credit-note`, { amount }),
  },
};
