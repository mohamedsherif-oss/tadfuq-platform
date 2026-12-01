// Thin client for the Tadfuq API. On the server nginx serves the API under /api.

const BASE = '/api';

export interface User { id: string; fullName: string; mobile: string; email: string; mobileVerified: boolean; smeId?: string }
export interface Sme {
  id: string; legalName: string; taxRegistrationNo: string; commercialRegistryNo?: string; etaOnboardedOn?: string;
  kycStatus: 'pending' | 'verified' | 'rejected'; payoutIban?: string; etaConnected: boolean; createdAt: string;
}
export interface Invoice {
  id: string; etaUuid: string; internalId?: string; docType: 'I' | 'C' | 'D'; etaStatus: string;
  direction: 'receivable' | 'payable'; counterparty?: string; counterpartyTaxNo?: string; issuedAt: string; dueDate: string;
  total: number; net: number; paidAt?: string; financing?: { requestId: string; status: FactoringStatus };
}
export type FactoringStatus = 'offered' | 'accepted' | 'disbursed' | 'settled' | 'declined' | 'expired' | 'cancelled';
export interface Assessment {
  id: string; invoiceId: string; eligible: boolean; reasons: string[]; notes: string[]; grade?: 'A' | 'B' | 'C' | 'D';
  buyerScore?: number; sellerScore?: number; advanceRateBps?: number; annualRateBps?: number; tenorDays: number;
  netAmount: number; advance: number; discount: number; fee: number; engineVersion: string;
}
export interface FactoringRequest {
  id: string; kind: 'factoring' | 'supplier_finance'; status: FactoringStatus; invoiceIds: string[];
  advance: number; discount: number; fee: number; payout: number; offerExpiresAt: string;
  registryFreezeRefs: string[]; loanCoreRef?: string; disbursementRef?: string; createdAt: string;
  invoices?: { id: string; internalId?: string; dueDate: string; total: number; counterparty?: string }[];
  assessments?: Assessment[];
}
export interface KycCheck { name: 'document_authentic' | 'data_match' | 'face_match' | 'liveness' | 'sanctions'; passed: boolean; score?: number }
export interface KycSession {
  id: string; status: 'started' | 'verified' | 'rejected'; nationalIdNo: string;
  documents: { side: string; bytes: number }[];
  result?: { status: string; checks: KycCheck[]; reasons: string[]; extracted: { fullName?: string; dateOfBirth?: string; gender?: string; governorate?: string } };
}
export interface Forecast {
  model_version: string;
  daily: { date: string; p10: number; p50: number; p90: number }[];
  gaps: { start: string; end: string; lowest_p50: number; shortfall: number; probability: number }[];
  financing_candidates: { receivable_id: string; amount: number; covers_gap_starting: string; internalId?: string }[];
  buyer_delays: { counterparty: string; median_days_late: number; samples: number }[];
}
export interface Supplier { id: string; legalName?: string; taxRegistrationNo?: string; iban: string; accountName: string; verification: string; screening: string }
export interface SupplierPayment {
  id: string; supplierId: string; mode: 'own_funds' | 'supplier_finance'; amount: number; scheduledFor: string;
  status: 'pending_approval' | 'approved' | 'submitted' | 'paid' | 'failed' | 'cancelled';
  approvalsRequired: number; approvals: { approverId: string; at: string }[]; providerRef?: string; createdAt: string;
}
export interface AuditEntry { at: string; actor: string; action: string; entity: string; entityId: string; details: Record<string, unknown> }

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

let token: string | undefined;
let actor = 'portal:anonymous';
export const setAuth = (t: string | undefined, who: string) => { token = t; actor = who; };

async function call<T>(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        'x-actor': actor,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'network', 'network');
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok && !(res.status === 422 && data?.assessments)) {
    const msg = data?.issues?.[0]?.message ?? data?.message ?? res.statusText;
    throw new ApiError(res.status, data?.error ?? 'error', msg);
  }
  return data as T;
}

export const api = {
  health: () => call<{ status: string; demo: boolean }>('GET', '/health'),
  register: (b: { fullName: string; mobile: string; email: string; password: string }) =>
    call<{ userId: string; mobile: string; devCode?: string }>('POST', '/auth/register', b),
  resendOtp: (userId: string) => call<{ devCode?: string }>('POST', '/auth/resend-otp', { userId }),
  verifyOtp: (userId: string, code: string) => call<{ token: string; user: User }>('POST', '/auth/verify-otp', { userId, code }),
  login: (identifier: string, password: string) => call<{ token: string; user: User }>('POST', '/auth/login', { identifier, password }),
  me: () => call<{ user: User; sme?: Sme }>('GET', '/me'),
  demoCompany: () => call<Sme>('GET', '/demo/company'),

  createSme: (b: { legalName: string; taxRegistrationNo: string; commercialRegistryNo?: string; payoutIban?: string }) =>
    call<Sme>('POST', '/smes', b),
  sme: (id: string) => call<Sme>('GET', `/smes/${id}`),

  kyc: (smeId: string) => call<{ kycStatus: Sme['kycStatus']; session?: KycSession }>('GET', `/smes/${smeId}/kyc`),
  startKyc: (smeId: string, fullName: string, nationalIdNo: string) =>
    call<KycSession>('POST', `/smes/${smeId}/kyc/sessions`, { fullName, nationalIdNo }),
  kycImage: (sessionId: string, side: 'front' | 'back' | 'selfie', image: string) =>
    call<KycSession>('POST', `/kyc/sessions/${sessionId}/images`, { side, image }),
  completeKyc: (sessionId: string) => call<KycSession>('POST', `/kyc/sessions/${sessionId}/complete`, {}),

  connectEta: (smeId: string, clientId: string, clientSecret: string) =>
    call<{ sme: Sme; sync: { created: number; fetched: number }; reconcile?: { matched: number } }>('POST', `/smes/${smeId}/eta/connect`, { clientId, clientSecret }),
  syncEta: (smeId: string, from: string, to: string) =>
    call<{ created: number; updated: number }>('POST', `/smes/${smeId}/invoices/sync`, { from, to }),
  balance: (smeId: string) => call<{ balance: number; asOf: string; iban: string }>('GET', `/smes/${smeId}/bank/balance`),

  invoices: (smeId: string, direction?: 'receivable' | 'payable') =>
    call<Invoice[]>('GET', `/smes/${smeId}/invoices${direction ? `?direction=${direction}` : ''}`),
  forecast: (smeId: string, b: { openingBalance: number; minBuffer: number; recurringOutflows: { name: string; amount: number; day_of_month: number }[] }) =>
    call<Forecast>('POST', `/smes/${smeId}/cashflow/forecast`, b),

  createOffer: (smeId: string, invoiceIds: string[]) =>
    call<{ offer?: FactoringRequest; declined: { invoiceId: string; reasons: string[] }[]; assessments: Assessment[] }>('POST', `/smes/${smeId}/factoring/offers`, { invoiceIds }),
  factoringList: (smeId: string) => call<FactoringRequest[]>('GET', `/smes/${smeId}/factoring`),
  factoring: (id: string) => call<FactoringRequest>('GET', `/factoring/${id}`),
  accept: (id: string) => call<FactoringRequest>('POST', `/factoring/${id}/accept`, {}),

  suppliers: (smeId: string) => call<Supplier[]>('GET', `/smes/${smeId}/suppliers`),
  addSupplier: (smeId: string, b: { taxRegistrationNo: string; legalName: string; iban: string; accountName: string }) =>
    call<Supplier>('POST', `/smes/${smeId}/suppliers`, b),
  payments: (smeId: string) => call<SupplierPayment[]>('GET', `/smes/${smeId}/supplier-payments`),
  createPayment: (smeId: string, b: { supplierId: string; amount: number; scheduledFor: string; etaInvoiceUuid?: string; mode: SupplierPayment['mode']; repaymentDate?: string }) =>
    call<{ payment: SupplierPayment }>('POST', `/smes/${smeId}/supplier-payments`, b),
  approve: (paymentId: string, as?: string) =>
    // A second approver signs in separately in production; in the demo it is sent as another actor.
    call<SupplierPayment>('POST', `/supplier-payments/${paymentId}/approve`, {}, as ? { 'x-actor': as, authorization: '' } : {}),

  activity: (smeId: string) => call<AuditEntry[]>('GET', `/smes/${smeId}/activity`),
};
