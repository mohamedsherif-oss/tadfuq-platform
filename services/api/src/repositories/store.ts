import { randomUUID } from 'node:crypto';
import type {
  Approval, AssignmentNotice, AuditEntry, BankTransaction, BankUser, BureauReport, BuyerUser, FundingLine, LineCheck, PartnerBank, CompanyUser, InvoiceConfirmation, LedgerEntry, PayoutBatch, Counterparty, CreditAssessment, CreditReview, FactoringRequest, Id, IdentityCheck, Invoice,
  PayoutVerification, DocBase, AmlProfile, AmlAlert, AmlCase, Complaint, RegulatoryReport, Consent, DataRequest, DataBreach, Vendor, GlJournal, GlReconciliation, FeeInvoice, PaymentMandate, CashflowSettings, StoredForecast, CashflowAlert, SignInEvent, Sme, SmeDocument, SmeOwner, SmeSupplier, SupplierPayment,
} from '../domain/types.js';

/**
 * Persistence boundary. Services depend only on this interface. Two
 * implementations: in-memory (tests, quick demos) and PostgreSQL
 * (pg-store.ts, the real one). Every method is async so both behave the same.
 */
export interface Store {
  newId(): Id;
  /** Runs fn atomically. In PostgreSQL this is one database transaction. */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  smes: Table<Sme> & { byTaxNo(taxNo: string): Promise<Sme | undefined>; byStatus(status: Sme['status']): Promise<Sme[]> };
  companyUsers: Table<CompanyUser> & {
    bySme(smeId: Id): Promise<CompanyUser[]>;
    bySubject(subject: string): Promise<CompanyUser[]>;
    invitedByPhone(phone: string): Promise<CompanyUser[]>;
  };
  documents: Table<SmeDocument> & { bySme(smeId: Id): Promise<SmeDocument[]> };
  /** Replaces the whole owner list of a company in one go. */
  owners: { bySme(smeId: Id): Promise<SmeOwner[]>; get(id: Id): Promise<SmeOwner | undefined>; put(o: SmeOwner): Promise<SmeOwner>; replaceForSme(smeId: Id, owners: SmeOwner[]): Promise<void> };
  identityChecks: Table<IdentityCheck> & { bySme(smeId: Id): Promise<IdentityCheck[]> };
  payoutVerifications: Table<PayoutVerification> & {
    bySme(smeId: Id): Promise<PayoutVerification[]>;
    byStatus(status: PayoutVerification['status']): Promise<PayoutVerification[]>;
  };
  counterparties: Table<Counterparty> & { byTaxNo(taxNo: string): Promise<Counterparty | undefined> };
  invoices: Table<Invoice> & {
    byEtaUuid(uuid: string): Promise<Invoice | undefined>;
    bySme(smeId: Id, direction?: Invoice['direction']): Promise<Invoice[]>;
    byCounterparty(counterpartyId: Id): Promise<Invoice[]>;
  };
  assessments: Table<CreditAssessment>;
  factoring: Table<FactoringRequest> & {
    bySme(smeId: Id): Promise<FactoringRequest[]>;
    byStatus(statuses: FactoringRequest['status'][]): Promise<FactoringRequest[]>;
    byInvoice(invoiceId: Id): Promise<FactoringRequest[]>;
    byReference(reference: string): Promise<FactoringRequest | undefined>;
  };
  ledger: { append(e: LedgerEntry): Promise<boolean>; byRequest(requestId: Id): Promise<LedgerEntry[]> };
  buyerUsers: Table<BuyerUser> & {
    byCounterparty(counterpartyId: Id): Promise<BuyerUser[]>;
    bySubject(subject: string): Promise<BuyerUser[]>;
    invitedByPhone(phone: string): Promise<BuyerUser[]>;
  };
  banks: Table<PartnerBank>;
  fundingLines: Table<FundingLine> & { byBank(bankId: Id): Promise<FundingLine[]> };
  lineChecks: { put(c: LineCheck): Promise<LineCheck>; byLine(lineId: Id): Promise<LineCheck[]> };
  bankUsers: Table<BankUser> & {
    byBank(bankId: Id): Promise<BankUser[]>;
    bySubject(subject: string): Promise<BankUser[]>;
    invitedByPhone(phone: string): Promise<BankUser[]>;
  };
  confirmations: { put(c: InvoiceConfirmation): Promise<InvoiceConfirmation>; byRequest(requestId: Id): Promise<InvoiceConfirmation[]> };
  notices: Table<AssignmentNotice> & {
    byCounterparty(counterpartyId: Id): Promise<AssignmentNotice[]>;
    byRequest(requestId: Id): Promise<AssignmentNotice[]>;
  };
  payoutBatches: Table<PayoutBatch>;
  bankTransactions: Table<BankTransaction> & { byStatus(status: BankTransaction['status']): Promise<BankTransaction[]>; byRequest(requestId: Id): Promise<BankTransaction[]>; byBankRef(account: string, bankRef: string): Promise<BankTransaction | undefined> };
  suppliers: Table<SmeSupplier> & { bySme(smeId: Id): Promise<SmeSupplier[]> };
  supplierPayments: Table<SupplierPayment> & { bySme(smeId: Id): Promise<SupplierPayment[]>; byStatus(statuses: SupplierPayment['status'][]): Promise<SupplierPayment[]> };
  amlProfiles: DocRepo<AmlProfile>;
  amlAlerts: DocRepo<AmlAlert>;
  amlCases: DocRepo<AmlCase>;
  complaints: DocRepo<Complaint>;
  reports: DocRepo<RegulatoryReport>;
  consents: DocRepo<Consent>;
  dataRequests: DocRepo<DataRequest>;
  breaches: DocRepo<DataBreach>;
  vendors: DocRepo<Vendor>;
  glJournals: { put(j: GlJournal): Promise<GlJournal>; all(): Promise<GlJournal[]>; byStatus(s: GlJournal['status'][]): Promise<GlJournal[]> };
  glReconciliations: { put(r: GlReconciliation): Promise<GlReconciliation>; recent(limit?: number): Promise<GlReconciliation[]> };
  feeInvoices: Table<FeeInvoice> & { byRequest(requestId: Id): Promise<FeeInvoice | undefined>; bySme(smeId: Id): Promise<FeeInvoice[]> };
  mandates: Table<PaymentMandate> & { bySme(smeId: Id): Promise<PaymentMandate[]> };
  cashflow: {
    settings(smeId: Id): Promise<CashflowSettings | undefined>;
    putSettings(s: CashflowSettings): Promise<CashflowSettings>;
    allSettings(): Promise<CashflowSettings[]>;
    putForecast(f: StoredForecast): Promise<StoredForecast>;
    latestForecast(smeId: Id): Promise<StoredForecast | undefined>;
    /** false when an alert for this gap was already sent. */
    putAlert(a: CashflowAlert): Promise<boolean>;
    alerts(smeId: Id): Promise<CashflowAlert[]>;
  };
  approvals: Table<Approval> & { pending(): Promise<Approval[]> };
  creditReviews: Table<CreditReview> & { bySme(smeId: Id): Promise<CreditReview[]> };
  bureauReports: { put(r: BureauReport): Promise<BureauReport>; latest(subjectType: BureauReport['subjectType'], subjectId: Id): Promise<BureauReport | undefined> };
  signIns: { append(e: Omit<SignInEvent, 'id' | 'at'>): Promise<void>; bySubject(subject: string, limit?: number): Promise<SignInEvent[]> };
  audit: {
    append(entry: Omit<AuditEntry, 'at' | 'hash' | 'prevHash'>): Promise<void>;
    all(limit?: number): Promise<AuditEntry[]>;
    /** Recomputes the hash chain. Returns the first broken entry, if any. */
    verify(): Promise<{ intact: boolean; checked: number; firstBrokenId?: number }>;
  };
  close(): Promise<void>;
}

/** Compliance records: a few indexed columns, the rest as JSON. */
export interface DocRepo<T extends DocBase> extends Table<T> {
  bySme(smeId: Id): Promise<T[]>;
  bySubject(subject: string): Promise<T[]>;
  byStatus(statuses: string[]): Promise<T[]>;
  byRef(ref: string): Promise<T | undefined>;
}

export interface Table<T extends { id: Id }> {
  get(id: Id): Promise<T | undefined>;
  put(row: T): Promise<T>;
  all(): Promise<T[]>;
}

class MemTable<T extends { id: Id }> implements Table<T> {
  protected rows = new Map<Id, T>();
  async get(id: Id) { const r = this.rows.get(id); return r ? structuredClone(r) : undefined; }
  async put(row: T) { this.rows.set(row.id, structuredClone(row)); return row; }
  async all() { return [...this.rows.values()].map((r) => structuredClone(r)); }
  protected where(pred: (r: T) => boolean) { return [...this.rows.values()].filter(pred).map((r) => structuredClone(r)); }
}

class MemInvoices extends MemTable<Invoice> {
  async byEtaUuid(uuid: string) { return this.where((i) => i.etaUuid === uuid)[0]; }
  async bySme(smeId: Id, direction?: Invoice['direction']) {
    return this.where((i) => i.smeId === smeId && (!direction || i.direction === direction));
  }
  async byCounterparty(counterpartyId: Id) { return this.where((i) => i.counterpartyId === counterpartyId); }
}
class MemFactoring extends MemTable<FactoringRequest> {
  async bySme(smeId: Id) { return this.where((r) => r.smeId === smeId); }
  async byStatus(s: FactoringRequest['status'][]) { return this.where((r) => s.includes(r.status)); }
  async byInvoice(invoiceId: Id) { return this.where((r) => r.invoiceIds.includes(invoiceId)); }
  async byReference(reference: string) { return this.where((r) => r.reference === reference)[0]; }
}
class MemBySme<T extends { id: Id; smeId: Id }> extends MemTable<T> {
  async bySme(smeId: Id) { return this.where((r) => r.smeId === smeId); }
}
class MemDocRepo<T extends DocBase> extends MemTable<T> implements DocRepo<T> {
  constructor(private readonly guard?: (row: T, all: T[], old?: T) => void) { super(); }
  override async put(row: T) {
    if (this.guard) this.guard(row, [...this.rows.values()], this.rows.get(row.id));
    if (row.ref && [...this.rows.values()].some((r) => r.ref === row.ref && r.id !== row.id)) throw new Error('duplicate ref');
    return super.put(row);
  }
  async bySme(smeId: Id) { return this.where((r) => r.smeId === smeId); }
  async bySubject(subject: string) { return this.where((r) => r.subject === subject); }
  async byStatus(st: string[]) { return this.where((r) => st.includes(r.status)); }
  async byRef(ref: string) { return this.where((r) => r.ref === ref)[0]; }
}
class MemFeeInvoices extends MemBySme<FeeInvoice> {
  async byRequest(requestId: Id) { return this.where((f) => f.requestId === requestId)[0]; }
}
class MemSupplierPayments extends MemBySme<SupplierPayment> {
  async byStatus(s: SupplierPayment['status'][]) { return this.where((p) => s.includes(p.status)); }
}
class MemByTaxNo<T extends { id: Id; taxRegistrationNo: string }> extends MemTable<T> {
  async byTaxNo(taxNo: string) { return this.where((r) => r.taxRegistrationNo === taxNo)[0]; }
}
class MemSmes extends MemByTaxNo<Sme> {
  async byStatus(status: Sme['status']) { return this.where((s) => s.status === status); }
}
class MemCompanyUsers extends MemBySme<CompanyUser> {
  async bySubject(subject: string) { return this.where((u) => u.subject === subject && u.status !== 'removed'); }
  async invitedByPhone(phone: string) { return this.where((u) => u.phone === phone && u.status === 'invited'); }
}
class MemNewestFirst<T extends { id: Id; smeId: Id; createdAt: string }> extends MemTable<T> {
  async bySme(smeId: Id) { return this.where((r) => r.smeId === smeId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
}
class MemPayoutVerifications extends MemNewestFirst<PayoutVerification> {
  async byStatus(status: PayoutVerification['status']) { return this.where((r) => r.status === status); }
}
class MemDocuments extends MemTable<SmeDocument> {
  async bySme(smeId: Id) { return this.where((d) => d.smeId === smeId).sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt)); }
}
class MemOwners extends MemTable<SmeOwner> {
  async bySme(smeId: Id) { return this.where((o) => o.smeId === smeId); }
  async replaceForSme(smeId: Id, owners: SmeOwner[]) {
    for (const o of this.where((x) => x.smeId === smeId)) this.rows.delete(o.id);
    for (const o of owners) await this.put(o);
  }
}
class MemBankTransactions extends MemTable<BankTransaction> {
  async byStatus(status: BankTransaction['status']) { return this.where((t) => t.status === status); }
  async byRequest(requestId: Id) { return this.where((t) => t.matchedRequestId === requestId); }
  async byBankRef(account: string, bankRef: string) { return this.where((t) => t.account === account && t.bankRef === bankRef)[0]; }
}
class MemBuyerUsers extends MemTable<BuyerUser> {
  async byCounterparty(id: Id) { return this.where((u) => u.counterpartyId === id); }
  async bySubject(subject: string) { return this.where((u) => u.subject === subject && u.status !== 'removed'); }
  async invitedByPhone(phone: string) { return this.where((u) => u.phone === phone && u.status === 'invited'); }
}
class MemNotices extends MemTable<AssignmentNotice> {
  async byCounterparty(id: Id) { return this.where((n) => n.counterpartyId === id).sort((a, b) => b.sentAt.localeCompare(a.sentAt)); }
  async byRequest(id: Id) { return this.where((n) => n.requestId === id); }
}
class MemLines extends MemTable<FundingLine> {
  async byBank(bankId: Id) { return this.where((l) => l.bankId === bankId); }
}
class MemBankUsers extends MemTable<BankUser> {
  async byBank(id: Id) { return this.where((u) => u.bankId === id); }
  async bySubject(subject: string) { return this.where((u) => u.subject === subject && u.status !== 'removed'); }
  async invitedByPhone(phone: string) { return this.where((u) => u.phone === phone && u.status === 'invited'); }
}
class MemApprovals extends MemTable<Approval> {
  async pending() { return this.where((a) => a.status === 'pending'); }
}

export function createInMemoryStore(): Store {
  const auditLog: AuditEntry[] = [];
  const signIns: SignInEvent[] = [];
  return {
    newId: () => randomUUID(),
    transaction: (fn) => fn(),
    smes: new MemSmes(),
    companyUsers: new MemCompanyUsers(),
    documents: new MemDocuments(),
    owners: new MemOwners(),
    identityChecks: new MemNewestFirst<IdentityCheck>(),
    payoutVerifications: new MemPayoutVerifications(),
    counterparties: new MemByTaxNo<Counterparty>(),
    invoices: new MemInvoices(),
    assessments: new MemTable<CreditAssessment>(),
    factoring: new MemFactoring(),
    suppliers: new MemBySme<SmeSupplier>(),
    supplierPayments: new MemSupplierPayments(),
    mandates: new MemBySme<PaymentMandate>(),
    amlProfiles: new MemDocRepo<AmlProfile>(),
    amlAlerts: new MemDocRepo<AmlAlert>((a, all) => { if (all.some((x) => x.dedupeKey === a.dedupeKey && x.id !== a.id)) throw new Error('duplicate key value violates unique constraint "aml_alerts_dedupe_key_key"'); }),
    amlCases: new MemDocRepo<AmlCase>(),
    complaints: new MemDocRepo<Complaint>(),
    reports: new MemDocRepo<RegulatoryReport>((r, _all, old) => {
      if (old && ['approved', 'submitted'].includes(old.status) && (old.hash !== r.hash || JSON.stringify(old.data) !== JSON.stringify(r.data))) throw new Error('An approved report cannot be changed');
    }),
    consents: new MemDocRepo<Consent>((_c, _all, old) => { if (old) throw new Error('Consents are append-only: record a new consent or withdrawal'); }),
    dataRequests: new MemDocRepo<DataRequest>(),
    breaches: new MemDocRepo<DataBreach>(),
    vendors: new MemDocRepo<Vendor>(),
    glJournals: (() => {
      const t = new MemTable<GlJournal>();
      return {
        put: async (j: GlJournal) => {
          const old = await t.get(j.id);
          if (old?.status === 'posted') throw new Error('A posted journal cannot be changed');
          if (old && old.linesHash !== j.linesHash) throw new Error('Journal lines cannot be changed');
          if (!old && (await t.all()).some((x) => x.ref === j.ref)) throw new Error('duplicate journal ref');
          return t.put(j);
        },
        all: async () => (await t.all()).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.ref.localeCompare(b.ref)),
        byStatus: async (st: GlJournal['status'][]) => (await t.all()).filter((j) => st.includes(j.status)).sort((a, b) => a.ref.localeCompare(b.ref)),
      };
    })(),
    glReconciliations: (() => {
      const rows: GlReconciliation[] = [];
      return {
        put: async (r: GlReconciliation) => { rows.push(structuredClone(r)); return r; },
        recent: async (limit = 30) => rows.slice(-limit).reverse().map((r) => structuredClone(r)),
      };
    })(),
    feeInvoices: new MemFeeInvoices(),
    cashflow: (() => {
      const settings = new Map<Id, CashflowSettings>();
      const forecasts: StoredForecast[] = [];
      const alerts: CashflowAlert[] = [];
      return {
        settings: async (smeId: Id) => structuredClone(settings.get(smeId)),
        putSettings: async (x: CashflowSettings) => { settings.set(x.smeId, structuredClone(x)); return x; },
        allSettings: async () => [...settings.values()].map((x) => structuredClone(x)),
        putForecast: async (f: StoredForecast) => { forecasts.push(structuredClone(f)); return f; },
        latestForecast: async (smeId: Id) => structuredClone(forecasts.filter((f) => f.smeId === smeId).at(-1)),
        putAlert: async (a: CashflowAlert) => {
          if (alerts.some((x) => x.smeId === a.smeId && x.gapStart === a.gapStart)) return false;
          alerts.push(structuredClone(a)); return true;
        },
        alerts: async (smeId: Id) => alerts.filter((a) => a.smeId === smeId).map((a) => structuredClone(a)),
      };
    })(),
    approvals: new MemApprovals(),
    payoutBatches: new MemTable<PayoutBatch>(),
    buyerUsers: new MemBuyerUsers(),
    banks: new MemTable<PartnerBank>(),
    fundingLines: new MemLines(),
    bankUsers: new MemBankUsers(),
    lineChecks: (() => {
      const rows = new Map<string, LineCheck>();
      return {
        put: async (c: LineCheck) => { rows.set(`${c.lineId}:${c.checkedOn}`, structuredClone(c)); return c; },
        byLine: async (id: Id) => [...rows.values()].filter((c) => c.lineId === id).sort((a, b) => b.checkedOn.localeCompare(a.checkedOn)).map((c) => structuredClone(c)),
      };
    })(),
    notices: new MemNotices(),
    confirmations: (() => {
      const rows = new Map<string, InvoiceConfirmation>();
      return {
        put: async (c: InvoiceConfirmation) => { rows.set(`${c.requestId}:${c.invoiceId}`, structuredClone(c)); return c; },
        byRequest: async (id: Id) => [...rows.values()].filter((c) => c.requestId === id).map((c) => structuredClone(c)),
      };
    })(),
    bankTransactions: new MemBankTransactions(),
    ledger: (() => {
      const rows: LedgerEntry[] = [];
      return {
        // Same uniqueness as the database: one late-interest entry per day, one dilution entry per credit note.
        append: async (e: LedgerEntry) => {
          const dup = rows.some((r) => r.requestId === e.requestId && r.kind === e.kind
            && ((e.kind === 'late_interest' && r.valueDate === e.valueDate) || (e.kind === 'dilution' && r.ref === e.ref)));
          if (dup) return false;
          rows.push(structuredClone(e)); return true;
        },
        byRequest: async (id: Id) => rows.filter((r) => r.requestId === id).map((r) => structuredClone(r)),
      };
    })(),
    creditReviews: new MemNewestFirst<CreditReview>(),
    bureauReports: (() => {
      const rows: BureauReport[] = [];
      return {
        put: async (r: BureauReport) => { rows.push(structuredClone(r)); return r; },
        latest: async (t: BureauReport['subjectType'], id: Id) =>
          structuredClone(rows.filter((r) => r.subjectType === t && r.subjectId === id).sort((a, b) => b.pulledAt.localeCompare(a.pulledAt))[0]),
      };
    })(),
    signIns: {
      append: async (e) => { signIns.push({ ...e, id: signIns.length + 1, at: new Date().toISOString() }); },
      bySubject: async (subject, limit = 50) => signIns.filter((s) => s.subject === subject).slice(-limit).reverse(),
    },
    audit: {
      append: async (e) => {
        const prevHash = auditLog.at(-1)?.hash ?? GENESIS;
        const at = new Date().toISOString();
        auditLog.push({ ...e, id: auditLog.length + 1, at, prevHash, hash: auditHash(prevHash, { ...e, at }) });
      },
      all: async (limit = 1000) => auditLog.slice(-limit),
      verify: async () => {
        let prev = GENESIS;
        for (const e of auditLog) {
          if (e.prevHash !== prev || e.hash !== auditHash(prev, e)) return { intact: false, checked: auditLog.length, firstBrokenId: e.id };
          prev = e.hash!;
        }
        return { intact: true, checked: auditLog.length };
      },
    },
    close: async () => {},
  };
}

// Hash chain shared with the PostgreSQL trigger (db/migrations/002): sha256 of
// the previous hash and the entry's canonical JSON.
import { createHash } from 'node:crypto';
export const GENESIS = '0'.repeat(64);
export function auditHash(prevHash: string, e: Pick<AuditEntry, 'at' | 'actor' | 'action' | 'entity' | 'entityId' | 'details'>): string {
  const body = JSON.stringify([new Date(e.at).toISOString(), e.actor, e.action, e.entity, e.entityId, canonical(e.details)]);
  return createHash('sha256').update(prevHash + body).digest('hex');
}
export function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  }
  return v;
}
