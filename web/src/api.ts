// Thin client for the Tadfuq API. Every call carries x-actor, which the API
// writes to the audit log (real sign-in replaces it in Release 0).

export type Grade = 'A' | 'B' | 'C' | 'D';
export type FactoringStatus = 'offered' | 'accepted' | 'disbursed' | 'settled' | 'declined' | 'expired' | 'cancelled';

export interface Meta { engineVersion: string; today: string; demo: boolean; dualApprovalThreshold: number }

export interface Sme {
  id: string; legalName: string; taxRegistrationNo: string; kycStatus: 'pending' | 'verified' | 'rejected';
  iscoreScore?: number; etaOnboardedOn?: string; etaConnected: boolean;
}

export interface Invoice {
  id: string; etaUuid: string; internalId?: string; docType: 'I' | 'C' | 'D'; etaStatus: string;
  direction: 'receivable' | 'payable'; issuedAt: string; dueDate: string; paidAt?: string; referencesUuid?: string;
  total: number; netAmount: number; counterparty?: string; counterpartyTaxNo?: string;
  financing?: { requestId: string; kind: 'factoring' | 'supplier_finance'; status: FactoringStatus };
}

export interface Assessment {
  id: string; invoiceId: string; engineVersion: string; eligible: boolean; reasons: string[]; notes: string[];
  buyerScore?: number; sellerScore?: number; grade?: Grade; advanceRateBps?: number; annualRateBps?: number;
  tenorDays: number; netAmount: number; advance: number; discount: number; fee: number;
  inputs: {
    combinedScore?: number; ageDays?: number; buyerExposurePiastres?: number;
    buyer?: { samples: number; onTimeRatio?: number; avgDaysLate?: number; iscoreBand?: string };
    seller?: { monthsOnEta: number; creditNoteRatio: number; activeMonths: number; iscoreScore?: number };
  };
}

export interface RequestItem {
  invoiceId: string; internalId?: string; etaUuid: string; dueDate: string; issuedAt: string; total: number;
  paidAt?: string; counterparty?: string; assessment?: Assessment;
}

export interface FactoringRequest {
  id: string; smeId: string; kind: 'factoring' | 'supplier_finance'; status: FactoringStatus;
  invoiceIds: string[]; advance: number; discount: number; fee: number; payout: number;
  offerExpiresAt: string; registryFreezeRefs: string[]; loanCoreRef?: string; disbursementRef?: string; disbursedOn?: string;
  acceptedBy?: string; acceptedAt?: string; decidedBy?: string; decidedAt?: string; decisionNote?: string; createdAt: string;
  sme?: Pick<Sme, 'id' | 'legalName' | 'taxRegistrationNo' | 'kycStatus' | 'iscoreScore' | 'etaOnboardedOn'>;
  items?: RequestItem[];
}

export interface AuditEntry { at: string; actor: string; action: string; entity: string; entityId: string; details: Record<string, unknown> }

export interface Supplier { id: string; legalName?: string; iban: string; accountName: string; verification: string; screening: string }

export interface SupplierPayment {
  id: string; supplierId: string; mode: 'own_funds' | 'supplier_finance'; amount: number; scheduledFor: string; repaymentDate?: string;
  etaInvoiceUuid?: string; status: 'pending_approval' | 'approved' | 'submitted' | 'paid' | 'failed' | 'cancelled';
  approvalsRequired: number; approvals: { approverId: string; at: string }[]; providerRef?: string; financing?: FactoringRequest;
  createdAt: string;
}

export interface SupplierFinanceQuote {
  eligible: boolean; reasons: string[]; grade: Grade; annualRateBps: number; tenorDays: number;
  discount: number; fee: number; repayment: number; repaymentDate: string;
}

export interface Forecast {
  model_version: string;
  daily: { date: string; p10: number; p50: number; p90: number }[];
  gaps: { start: string; end: string; lowest_p50: number; shortfall: number; probability: number }[];
  financing_candidates: { receivable_id: string; amount: number; covers_gap_starting: string; internalId?: string }[];
  buyer_delays: { counterparty: string; median_days_late: number; samples: number }[];
}

export class ApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) { super(message); }
}

/** Demo identities. Each maps to an x-actor value in the audit log. */
export const ACTORS = {
  owner: 'owner@nile-snacks.demo',
  finance: 'finance@nile-snacks.demo',
  analyst: 'sara.analyst@tadfuq.demo',
} as const;

async function call<T>(method: string, path: string, actor: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'x-actor': actor, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok && !(res.status === 422 && data?.declined)) {
    throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? `HTTP ${res.status}`);
  }
  return data as T;
}

const get = <T>(path: string, actor: string = ACTORS.owner) => call<T>('GET', path, actor);
const post = <T>(path: string, body: unknown, actor: string = ACTORS.owner) => call<T>('POST', path, actor, body);

export const api = {
  meta: () => get<Meta>('/meta'),
  smes: () => get<Sme[]>('/smes'),
  invoices: (smeId: string) => get<Invoice[]>(`/smes/${smeId}/invoices`),
  syncInvoices: (smeId: string, from: string, to: string) => post<{ created: number; updated: number }>(`/smes/${smeId}/invoices/sync`, { from, to }),
  quote: (smeId: string, invoiceIds: string[]) => post<Assessment[]>(`/smes/${smeId}/factoring/quote`, { invoiceIds }),
  offer: (smeId: string, invoiceIds: string[]) =>
    post<{ offer?: FactoringRequest; declined: { invoiceId: string; reasons: string[] }[]; assessments: Assessment[] }>(`/smes/${smeId}/factoring/offers`, { invoiceIds }),
  accept: (requestId: string) => post<FactoringRequest>(`/factoring/${requestId}/accept`, {}, ACTORS.owner),
  requests: (smeId: string) => get<FactoringRequest[]>(`/smes/${smeId}/factoring`),
  forecast: (smeId: string, body: { openingBalance: number; minBuffer: number; recurringOutflows: { name: string; amount: number; day_of_month: number }[] }) =>
    post<Forecast>(`/smes/${smeId}/cashflow/forecast`, body),
  suppliers: (smeId: string) => get<Supplier[]>(`/smes/${smeId}/suppliers`),
  supplierPayments: (smeId: string) => get<SupplierPayment[]>(`/smes/${smeId}/supplier-payments`),
  quoteSupplierFinance: (smeId: string, body: { supplierId: string; amount: number; etaInvoiceUuid: string; repaymentDate: string }) =>
    post<SupplierFinanceQuote>(`/smes/${smeId}/supplier-payments/quote`, body),
  createSupplierPayment: (smeId: string, body: { supplierId: string; amount: number; scheduledFor: string; etaInvoiceUuid: string; mode: 'own_funds' | 'supplier_finance'; repaymentDate?: string }) =>
    post<{ payment: SupplierPayment; financing?: FactoringRequest }>(`/smes/${smeId}/supplier-payments`, body),
  approveSupplierPayment: (id: string, actor: string) => post<SupplierPayment>(`/supplier-payments/${id}/approve`, {}, actor),
  opsQueue: () => get<FactoringRequest[]>('/ops/factoring', ACTORS.analyst),
  opsRequest: (id: string) => get<FactoringRequest & { audit: AuditEntry[] }>(`/ops/factoring/${id}`, ACTORS.analyst),
  approve: (id: string, note?: string) => post<FactoringRequest>(`/factoring/${id}/approve`, { note }, ACTORS.analyst),
  reject: (id: string, note: string) => post<FactoringRequest>(`/factoring/${id}/reject`, { note }, ACTORS.analyst),
  resetDemo: () => post<{ status: string }>('/demo/reset', {}, ACTORS.owner),
};
