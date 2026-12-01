import { createHash, randomUUID } from 'node:crypto';
import type { Advance, AdvisoryRequest, Complaint, CompanyDocument, ContactMessage, SignInRecord } from '../domain/platform.js';
import type {
  AuditEntry, Counterparty, CreditAssessment, FactoringRequest, Id, Invoice, KycSession, Sme,
  SmeSupplier, SupplierPayment, User,
} from '../domain/types.js';

/**
 * Persistence boundary. The services depend only on this interface, so the
 * in-memory version below (dev and tests) can be swapped for a PostgreSQL
 * implementation of db/migrations/001_init.sql without touching business logic.
 */
export interface Store {
  newId(): Id;
  smes: Table<Sme>;
  counterparties: Table<Counterparty> & { byTaxNo(taxNo: string): Counterparty | undefined };
  invoices: Table<Invoice> & {
    byEtaUuid(uuid: string): Invoice | undefined;
    bySme(smeId: Id, direction?: Invoice['direction']): Invoice[];
  };
  assessments: Table<CreditAssessment>;
  factoring: Table<FactoringRequest> & { bySme(smeId: Id): FactoringRequest[] };
  suppliers: Table<SmeSupplier> & { bySme(smeId: Id): SmeSupplier[] };
  supplierPayments: Table<SupplierPayment> & { bySme(smeId: Id): SupplierPayment[] };
  users: Table<User> & { byMobile(mobile: string): User | undefined; byEmail(email: string): User | undefined };
  kycSessions: Table<KycSession> & { bySme(smeId: Id): KycSession[] };
  signIns: Table<SignInRecord>;
  advances: Table<Advance> & { bySme(smeId: Id): Advance[]; byRef(ref: string): Advance | undefined };
  documents: Table<CompanyDocument> & { bySme(smeId: Id): CompanyDocument[] };
  /** Document files. Production: object storage in Egypt, encrypted. */
  files: Map<Id, Buffer>;
  advisory: Table<AdvisoryRequest>;
  complaints: Table<Complaint>;
  contactMessages: Table<ContactMessage>;
  /** Human-readable references: TQ-24201, ADV-10001, CMP-10001, TQV-... */
  nextRef(kind: 'advance' | 'advisory' | 'complaint'): string;
  /** Append-only and hash-chained: each entry carries a fingerprint of itself and of the one before. */
  audit: { append(entry: Omit<AuditEntry, 'at' | 'hash' | 'prevHash'>): void; all(): AuditEntry[] };
}

export interface Table<T extends { id: Id }> {
  get(id: Id): T | undefined;
  put(row: T): T;
  all(): T[];
}

class MemTable<T extends { id: Id }> implements Table<T> {
  protected rows = new Map<Id, T>();
  get(id: Id) { const r = this.rows.get(id); return r ? structuredClone(r) : undefined; }
  put(row: T) { this.rows.set(row.id, structuredClone(row)); return row; }
  all() { return [...this.rows.values()].map((r) => structuredClone(r)); }
}

export function createInMemoryStore(): Store {
  const counterparties = Object.assign(new MemTable<Counterparty>(), {
    byTaxNo(this: MemTable<Counterparty>, taxNo: string) {
      return this.all().find((c) => c.taxRegistrationNo === taxNo);
    },
  });
  const invoices = Object.assign(new MemTable<Invoice>(), {
    byEtaUuid(this: MemTable<Invoice>, uuid: string) {
      return this.all().find((i) => i.etaUuid === uuid);
    },
    bySme(this: MemTable<Invoice>, smeId: Id, direction?: Invoice['direction']) {
      return this.all().filter((i) => i.smeId === smeId && (!direction || i.direction === direction));
    },
  });
  const bySme = <T extends { id: Id; smeId: Id }>() =>
    Object.assign(new MemTable<T>(), {
      bySme(this: MemTable<T>, smeId: Id) { return this.all().filter((r) => r.smeId === smeId); },
    });
  const users = Object.assign(new MemTable<User>(), {
    byMobile(this: MemTable<User>, mobile: string) { return this.all().find((u) => u.mobile === mobile); },
    byEmail(this: MemTable<User>, email: string) { return this.all().find((u) => u.email === email.toLowerCase()); },
  });
  const auditLog: AuditEntry[] = [];
  const seq = { advance: 24200, advisory: 10000, complaint: 10000 };
  const advances = Object.assign(bySme<Advance>(), {
    byRef(this: MemTable<Advance>, ref: string) { return this.all().find((a) => a.ref === ref); },
  });

  return {
    newId: () => randomUUID(),
    smes: new MemTable<Sme>(),
    counterparties,
    invoices,
    assessments: new MemTable<CreditAssessment>(),
    factoring: bySme<FactoringRequest>(),
    suppliers: bySme<SmeSupplier>(),
    supplierPayments: bySme<SupplierPayment>(),
    users,
    kycSessions: bySme<KycSession>(),
    signIns: new MemTable<SignInRecord>(),
    advances,
    documents: bySme<CompanyDocument>(),
    files: new Map(),
    advisory: new MemTable<AdvisoryRequest>(),
    complaints: new MemTable<Complaint>(),
    contactMessages: new MemTable<ContactMessage>(),
    nextRef: (kind) => {
      seq[kind]++;
      return kind === 'advance' ? `TQ-${seq.advance}` : kind === 'advisory' ? `ADV-${seq.advisory}` : `CMP-${seq.complaint}`;
    },
    audit: {
      append: (e) => {
        const prevHash = auditLog.at(-1)?.hash ?? 'GENESIS';
        const at = new Date().toISOString();
        const hash = createHash('sha256').update(JSON.stringify({ ...e, at, prevHash })).digest('hex');
        auditLog.push(Object.freeze({ ...e, at, prevHash, hash }));
      },
      all: () => [...auditLog],
    },
  };
}
