import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type {
  Approval, AuditEntry, Counterparty, CreditAssessment, FactoringRequest, Id, Invoice, SignInEvent, Sme,
  SmeSupplier, SupplierPayment,
} from '../domain/types.js';
import type { FieldCipher } from '../lib/secrets.js';
import { auditHash, GENESIS, type Store } from './store.js';

// BIGINT piastres fit safely in a JS number (up to EGP 90 trillion). Dates stay strings.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1082, (v) => v);

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : (v as string));
const opt = <T>(v: T | null): T | undefined => (v === null ? undefined : v);

/**
 * PostgreSQL implementation of the Store (schema: db/migrations). Calls made
 * inside store.transaction() share one connection and commit or roll back together.
 */
export class PgStore implements Store {
  private readonly tx = new AsyncLocalStorage<pg.PoolClient>();
  constructor(private readonly pool: pg.Pool, private readonly cipher: FieldCipher) {}

  static connect(databaseUrl: string, cipher: FieldCipher, max = 10) {
    return new PgStore(new pg.Pool({ connectionString: databaseUrl, max }), cipher);
  }

  newId = () => randomUUID();

  private q = async (sql: string, params: unknown[] = []): Promise<Row[]> =>
    (await (this.tx.getStore() ?? this.pool).query(sql, params)).rows;

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.tx.getStore()) return fn();             // already inside one: join it
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const out = await this.tx.run(client, fn);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async close() { await this.pool.end(); }

  // --- SMEs ----------------------------------------------------------------------
  private toSme = (r: Row): Sme => ({
    id: r.id, legalName: r.legal_name, taxRegistrationNo: r.tax_registration_no,
    commercialRegistryNo: opt(r.commercial_registry_no), etaOnboardedOn: opt(r.eta_onboarded_on),
    iscoreScore: opt(r.iscore_score), kycStatus: r.kyc_status, payoutIban: opt(r.payout_iban),
    etaCredentials: r.eta_credentials_enc ? JSON.parse(this.cipher.decrypt(r.eta_credentials_enc)) : undefined,
    createdAt: iso(r.created_at),
  });
  smes = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM smes WHERE id = $1', [id]); return r && this.toSme(r); },
    byTaxNo: async (t: string) => { const [r] = await this.q('SELECT * FROM smes WHERE tax_registration_no = $1', [t]); return r && this.toSme(r); },
    all: async () => (await this.q('SELECT * FROM smes ORDER BY created_at')).map(this.toSme),
    put: async (s: Sme) => {
      await this.q(`INSERT INTO smes (id, legal_name, tax_registration_no, commercial_registry_no, eta_onboarded_on,
          iscore_score, kyc_status, payout_iban, eta_credentials_enc, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT (id) DO UPDATE SET legal_name=$2, tax_registration_no=$3, commercial_registry_no=$4, eta_onboarded_on=$5,
          iscore_score=$6, kyc_status=$7, payout_iban=$8, eta_credentials_enc=$9`,
      [s.id, s.legalName, s.taxRegistrationNo, s.commercialRegistryNo ?? null, s.etaOnboardedOn ?? null, s.iscoreScore ?? null,
        s.kycStatus, s.payoutIban ?? null, s.etaCredentials ? this.cipher.encrypt(JSON.stringify(s.etaCredentials)) : null, s.createdAt]);
      return s;
    },
  };

  // --- Counterparties --------------------------------------------------------------
  private toCp = (r: Row): Counterparty => ({
    id: r.id, taxRegistrationNo: r.tax_registration_no, legalName: r.legal_name, iscoreBand: opt(r.iscore_band),
    blocked: r.blocked, defaultPaymentTermsDays: r.default_payment_terms_days,
  });
  counterparties = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM counterparties WHERE id = $1', [id]); return r && this.toCp(r); },
    byTaxNo: async (t: string) => { const [r] = await this.q('SELECT * FROM counterparties WHERE tax_registration_no = $1', [t]); return r && this.toCp(r); },
    all: async () => (await this.q('SELECT * FROM counterparties ORDER BY legal_name')).map(this.toCp),
    put: async (c: Counterparty) => {
      await this.q(`INSERT INTO counterparties (id, tax_registration_no, legal_name, iscore_band, blocked, default_payment_terms_days)
        VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (id) DO UPDATE SET tax_registration_no=$2, legal_name=$3, iscore_band=$4, blocked=$5, default_payment_terms_days=$6`,
      [c.id, c.taxRegistrationNo, c.legalName, c.iscoreBand ?? null, c.blocked, c.defaultPaymentTermsDays]);
      return c;
    },
  };

  // --- Invoices ------------------------------------------------------------------------
  private toInv = (r: Row): Invoice => ({
    id: r.id, smeId: r.sme_id, etaUuid: r.eta_uuid, internalId: opt(r.internal_id), docType: r.doc_type,
    etaStatus: r.eta_status, direction: r.direction, counterpartyId: r.counterparty_id, issuedAt: iso(r.issued_at),
    dueDate: r.due_date, dueDateSource: r.due_date_source, totalPiastres: r.total_piastres,
    referencesUuid: opt(r.references_uuid), paidAt: opt(r.paid_at),
  });
  invoices = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM invoices WHERE id = $1', [id]); return r && this.toInv(r); },
    byEtaUuid: async (u: string) => { const [r] = await this.q('SELECT * FROM invoices WHERE eta_uuid = $1', [u]); return r && this.toInv(r); },
    bySme: async (smeId: Id, direction?: Invoice['direction']) =>
      (await this.q('SELECT * FROM invoices WHERE sme_id = $1 AND ($2::text IS NULL OR direction = $2) ORDER BY issued_at',
        [smeId, direction ?? null])).map(this.toInv),
    byCounterparty: async (id: Id) => (await this.q('SELECT * FROM invoices WHERE counterparty_id = $1 ORDER BY issued_at', [id])).map(this.toInv),
    all: async () => (await this.q('SELECT * FROM invoices ORDER BY issued_at')).map(this.toInv),
    put: async (i: Invoice) => {
      await this.q(`INSERT INTO invoices (id, sme_id, eta_uuid, internal_id, doc_type, eta_status, direction, counterparty_id,
          issued_at, due_date, due_date_source, total_piastres, references_uuid, paid_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        ON CONFLICT (id) DO UPDATE SET internal_id=$4, doc_type=$5, eta_status=$6, direction=$7, counterparty_id=$8,
          issued_at=$9, due_date=$10, due_date_source=$11, total_piastres=$12, references_uuid=$13, paid_at=$14`,
      [i.id, i.smeId, i.etaUuid, i.internalId ?? null, i.docType, i.etaStatus, i.direction, i.counterpartyId, i.issuedAt,
        i.dueDate, i.dueDateSource, i.totalPiastres, i.referencesUuid ?? null, i.paidAt ?? null]);
      return i;
    },
  };

  // --- Credit assessments ---------------------------------------------------------------
  private toAssess = (r: Row): CreditAssessment => ({
    id: r.id, invoiceId: r.invoice_id, engineVersion: r.engine_version, eligible: r.eligible, reasons: r.reasons, notes: r.notes,
    buyerScore: opt(r.buyer_score), sellerScore: opt(r.seller_score), grade: opt(r.grade), advanceRateBps: opt(r.advance_rate_bps),
    annualRateBps: opt(r.annual_rate_bps), netAmountPiastres: r.net_amount_piastres, advancePiastres: r.advance_piastres,
    discountPiastres: r.discount_piastres, feePiastres: r.fee_piastres, tenorDays: r.tenor_days, inputs: r.inputs,
    createdAt: iso(r.created_at),
  });
  assessments = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM credit_assessments WHERE id = $1', [id]); return r && this.toAssess(r); },
    all: async () => (await this.q('SELECT * FROM credit_assessments ORDER BY created_at')).map(this.toAssess),
    put: async (a: CreditAssessment) => {
      // Assessments are decisions on record: inserted once, never changed.
      await this.q(`INSERT INTO credit_assessments (id, invoice_id, engine_version, eligible, reasons, notes, buyer_score, seller_score,
          grade, advance_rate_bps, annual_rate_bps, net_amount_piastres, advance_piastres, discount_piastres, fee_piastres,
          tenor_days, inputs, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT (id) DO NOTHING`,
      [a.id, a.invoiceId, a.engineVersion, a.eligible, JSON.stringify(a.reasons), JSON.stringify(a.notes), a.buyerScore ?? null,
        a.sellerScore ?? null, a.grade ?? null, a.advanceRateBps ?? null, a.annualRateBps ?? null, a.netAmountPiastres,
        a.advancePiastres, a.discountPiastres, a.feePiastres, a.tenorDays, JSON.stringify(a.inputs), a.createdAt]);
      return a;
    },
  };

  // --- Factoring requests -----------------------------------------------------------------
  private FR_SELECT = `SELECT fr.*,
      COALESCE(array_agg(fri.invoice_id ORDER BY fri.position) FILTER (WHERE fri.invoice_id IS NOT NULL), '{}') AS invoice_ids,
      COALESCE(array_agg(fri.assessment_id ORDER BY fri.position) FILTER (WHERE fri.assessment_id IS NOT NULL), '{}') AS assessment_ids
    FROM factoring_requests fr LEFT JOIN factoring_request_invoices fri ON fri.request_id = fr.id`;
  private toFr = (r: Row): FactoringRequest => ({
    id: r.id, smeId: r.sme_id, kind: r.kind, status: r.status, invoiceIds: r.invoice_ids, assessmentIds: r.assessment_ids,
    advancePiastres: r.advance_piastres, discountPiastres: r.discount_piastres, feePiastres: r.fee_piastres,
    offerExpiresAt: iso(r.offer_expires_at), registryFreezeRefs: r.registry_freeze_refs, loanCoreRef: opt(r.loan_core_ref),
    disbursementRef: opt(r.disbursement_ref), collectionRoute: r.collection_route, createdAt: iso(r.created_at),
  });
  factoring = {
    get: async (id: Id) => { const [r] = await this.q(`${this.FR_SELECT} WHERE fr.id = $1 GROUP BY fr.id`, [id]); return r && this.toFr(r); },
    bySme: async (smeId: Id) => (await this.q(`${this.FR_SELECT} WHERE fr.sme_id = $1 GROUP BY fr.id ORDER BY fr.created_at`, [smeId])).map(this.toFr),
    byStatus: async (s: FactoringRequest['status'][]) =>
      (await this.q(`${this.FR_SELECT} WHERE fr.status = ANY($1) GROUP BY fr.id ORDER BY fr.created_at`, [s])).map(this.toFr),
    byInvoice: async (invoiceId: Id) => (await this.q(`${this.FR_SELECT} WHERE fr.id IN
        (SELECT request_id FROM factoring_request_invoices WHERE invoice_id = $1) GROUP BY fr.id ORDER BY fr.created_at`, [invoiceId])).map(this.toFr),
    all: async () => (await this.q(`${this.FR_SELECT} GROUP BY fr.id ORDER BY fr.created_at`)).map(this.toFr),
    put: (f: FactoringRequest) => this.transaction(async () => {
      await this.q(`INSERT INTO factoring_requests (id, sme_id, kind, status, advance_piastres, discount_piastres, fee_piastres,
          offer_expires_at, registry_freeze_refs, loan_core_ref, disbursement_ref, collection_route, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT (id) DO UPDATE SET status=$4, advance_piastres=$5, discount_piastres=$6, fee_piastres=$7, offer_expires_at=$8,
          registry_freeze_refs=$9, loan_core_ref=$10, disbursement_ref=$11, collection_route=$12`,
      [f.id, f.smeId, f.kind, f.status, f.advancePiastres, f.discountPiastres, f.feePiastres, f.offerExpiresAt,
        f.registryFreezeRefs, f.loanCoreRef ?? null, f.disbursementRef ?? null, f.collectionRoute, f.createdAt]);
      await this.q('DELETE FROM factoring_request_invoices WHERE request_id = $1', [f.id]);
      for (const [pos, invoiceId] of f.invoiceIds.entries()) {
        await this.q('INSERT INTO factoring_request_invoices (request_id, invoice_id, assessment_id, position) VALUES ($1,$2,$3,$4)',
          [f.id, invoiceId, f.assessmentIds[pos] ?? null, pos]);
      }
      return f;
    }),
  };

  // --- Suppliers and supplier payments --------------------------------------------------------
  private toSup = (r: Row): SmeSupplier => ({
    id: r.id, smeId: r.sme_id, counterpartyId: r.counterparty_id, iban: r.iban, accountName: r.account_name,
    verification: r.verification, screening: r.screening, createdAt: iso(r.created_at),
  });
  suppliers = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM sme_suppliers WHERE id = $1', [id]); return r && this.toSup(r); },
    bySme: async (smeId: Id) => (await this.q('SELECT * FROM sme_suppliers WHERE sme_id = $1 ORDER BY created_at', [smeId])).map(this.toSup),
    all: async () => (await this.q('SELECT * FROM sme_suppliers ORDER BY created_at')).map(this.toSup),
    put: async (s: SmeSupplier) => {
      await this.q(`INSERT INTO sme_suppliers (id, sme_id, counterparty_id, iban, account_name, verification, screening, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (id) DO UPDATE SET iban=$4, account_name=$5, verification=$6, screening=$7`,
      [s.id, s.smeId, s.counterpartyId, s.iban, s.accountName, s.verification, s.screening, s.createdAt]);
      return s;
    },
  };

  private SP_SELECT = `SELECT sp.*, COALESCE(json_agg(json_build_object('approverId', a.approver_id, 'at', a.approved_at)
      ORDER BY a.approved_at) FILTER (WHERE a.approver_id IS NOT NULL), '[]') AS approvals
    FROM supplier_payments sp LEFT JOIN supplier_payment_approvals a ON a.payment_id = sp.id`;
  private toSp = (r: Row): SupplierPayment => ({
    id: r.id, smeId: r.sme_id, supplierId: r.supplier_id, mode: r.mode, amountPiastres: r.amount_piastres,
    scheduledFor: r.scheduled_for, etaInvoiceUuid: opt(r.eta_invoice_uuid), status: r.status,
    approvalsRequired: r.approvals_required,
    approvals: (r.approvals as { approverId: string; at: string }[]).map((a) => ({ approverId: a.approverId, at: new Date(a.at).toISOString() })),
    providerRef: opt(r.provider_ref), financingRequestId: opt(r.financing_request_id), createdAt: iso(r.created_at),
  });
  supplierPayments = {
    get: async (id: Id) => { const [r] = await this.q(`${this.SP_SELECT} WHERE sp.id = $1 GROUP BY sp.id`, [id]); return r && this.toSp(r); },
    bySme: async (smeId: Id) => (await this.q(`${this.SP_SELECT} WHERE sp.sme_id = $1 GROUP BY sp.id ORDER BY sp.created_at`, [smeId])).map(this.toSp),
    all: async () => (await this.q(`${this.SP_SELECT} GROUP BY sp.id ORDER BY sp.created_at`)).map(this.toSp),
    put: (p: SupplierPayment) => this.transaction(async () => {
      await this.q(`INSERT INTO supplier_payments (id, sme_id, supplier_id, mode, amount_piastres, scheduled_for, eta_invoice_uuid,
          status, approvals_required, provider_ref, financing_request_id, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT (id) DO UPDATE SET status=$8, provider_ref=$10, financing_request_id=$11`,
      [p.id, p.smeId, p.supplierId, p.mode, p.amountPiastres, p.scheduledFor, p.etaInvoiceUuid ?? null, p.status,
        p.approvalsRequired, p.providerRef ?? null, p.financingRequestId ?? null, p.createdAt]);
      for (const a of p.approvals) {
        await this.q(`INSERT INTO supplier_payment_approvals (payment_id, approver_id, approved_at) VALUES ($1,$2,$3)
          ON CONFLICT DO NOTHING`, [p.id, a.approverId, a.at]);
      }
      return p;
    }),
  };

  // --- Maker-checker approvals -------------------------------------------------------------------
  private toAppr = (r: Row): Approval => ({
    id: r.id, kind: r.kind, entity: r.entity, entityId: r.entity_id, payload: r.payload, status: r.status,
    makerId: r.maker_id, makerAt: iso(r.maker_at), checkerId: opt(r.checker_id),
    checkerAt: r.checker_at ? iso(r.checker_at) : undefined, reason: opt(r.reason),
  });
  approvals = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM approvals WHERE id = $1', [id]); return r && this.toAppr(r); },
    pending: async () => (await this.q(`SELECT * FROM approvals WHERE status = 'pending' ORDER BY maker_at`)).map(this.toAppr),
    all: async () => (await this.q('SELECT * FROM approvals ORDER BY maker_at')).map(this.toAppr),
    put: async (a: Approval) => {
      await this.q(`INSERT INTO approvals (id, kind, entity, entity_id, payload, status, maker_id, maker_at, checker_id, checker_at, reason)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT (id) DO UPDATE SET status=$6, checker_id=$9, checker_at=$10, reason=$11`,
      [a.id, a.kind, a.entity, a.entityId, JSON.stringify(a.payload), a.status, a.makerId, a.makerAt,
        a.checkerId ?? null, a.checkerAt ?? null, a.reason ?? null]);
      return a;
    },
  };

  // --- Sign-in records ------------------------------------------------------------------------------
  signIns = {
    append: async (e: Omit<SignInEvent, 'id' | 'at'>) => {
      await this.q(`INSERT INTO sign_in_events (subject, realm, method, factors, outcome, ip, user_agent, location)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [e.subject, e.realm, e.method, e.factors, e.outcome, e.ip ?? null, e.userAgent ?? null, e.location ? JSON.stringify(e.location) : null]);
    },
    bySubject: async (subject: string, limit = 50): Promise<SignInEvent[]> =>
      (await this.q('SELECT * FROM sign_in_events WHERE subject = $1 ORDER BY at DESC LIMIT $2', [subject, limit])).map((r) => ({
        id: Number(r.id), at: iso(r.at), subject: r.subject, realm: r.realm, method: r.method, factors: r.factors,
        outcome: r.outcome, ip: opt(r.ip), userAgent: opt(r.user_agent), location: opt(r.location),
      })),
  };

  // --- Audit log: append-only, hash-chained ---------------------------------------------------------------
  private toAudit = (r: Row): AuditEntry => ({
    id: Number(r.id), at: iso(r.at), actor: r.actor, action: r.action, entity: r.entity, entityId: r.entity_id,
    details: r.details, prevHash: r.prev_hash, hash: r.hash,
  });
  audit = {
    append: (e: Omit<AuditEntry, 'at' | 'hash' | 'prevHash'>) => this.transaction(async () => {
      // Serialise writers so the chain has no forks; the lock ends with the transaction.
      await this.q('SELECT pg_advisory_xact_lock(727002)');
      const [last] = await this.q('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1');
      const prevHash = last?.hash ?? GENESIS;
      const at = new Date().toISOString();
      const details = e.details ?? {};
      await this.q(`INSERT INTO audit_log (at, actor, action, entity, entity_id, details, prev_hash, hash)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [at, e.actor, e.action, e.entity, e.entityId, JSON.stringify(details), prevHash, auditHash(prevHash, { ...e, details, at })]);
    }),
    all: async (limit = 1000) => (await this.q('SELECT * FROM (SELECT * FROM audit_log ORDER BY id DESC LIMIT $1) t ORDER BY id', [limit])).map(this.toAudit),
    verify: async () => {
      let prev = GENESIS; let checked = 0; let lastId = 0;
      // Walk the whole log in pages.
      for (;;) {
        const rows = (await this.q('SELECT * FROM audit_log WHERE id > $1 ORDER BY id LIMIT 5000', [lastId])).map(this.toAudit);
        if (!rows.length) break;
        for (const e of rows) {
          checked++;
          if (e.hash === null || e.hash === undefined) { prev = GENESIS; continue; } // rows from before the chain started
          if (e.prevHash !== prev || e.hash !== auditHash(prev, e)) return { intact: false, checked, firstBrokenId: e.id };
          prev = e.hash;
        }
        lastId = rows.at(-1)!.id!;
      }
      return { intact: true, checked };
    },
  };
}
