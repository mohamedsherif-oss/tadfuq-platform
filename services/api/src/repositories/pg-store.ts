import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type {
  Approval, AssignmentNotice, AuditEntry, BankTransaction, BankUser, BureauReport, BuyerUser, FundingLine, LineCheck, PartnerBank, CompanyUser, InvoiceConfirmation, LedgerEntry, PayoutBatch, Counterparty, CreditAssessment, CreditReview, FactoringRequest, Id, IdentityCheck, Invoice,
  PayoutVerification, DocBase, AmlProfile, AmlAlert, AmlCase, Complaint, RegulatoryReport, Consent, DataRequest, DataBreach, Vendor, GlJournal, GlReconciliation, FeeInvoice, PaymentMandate, CashflowSettings, StoredForecast, CashflowAlert, SignInEvent, Sme, SmeDocument, SmeOwner, SmeSupplier, SupplierPayment,
} from '../domain/types.js';
import type { FieldCipher } from '../lib/secrets.js';
import { auditHash, GENESIS, type DocRepo, type Store } from './store.js';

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
    status: r.status, sector: opt(r.sector), registeredAddress: opt(r.registered_address),
    etaProfile: r.eta_turnover_12m_piastres === null ? undefined : {
      turnover12mPiastres: r.eta_turnover_12m_piastres, monthsHistory: r.eta_months_history,
      invoiceCount12m: r.eta_invoice_count_12m, proposedLimitPiastres: r.proposed_limit_piastres,
    },
    submittedAt: r.submitted_at ? iso(r.submitted_at) : undefined, decisionNote: opt(r.decision_note),
    payoutBank: opt(r.payout_bank), payoutAccountHolder: opt(r.payout_account_holder),
    facility: r.facility_status === 'none' ? undefined : {
      status: r.facility_status, limitPiastres: opt(r.credit_limit_piastres), sellerScore: opt(r.seller_score),
      sellerGrade: opt(r.seller_grade), approvedAt: r.facility_approved_at ? iso(r.facility_approved_at) : undefined,
      reviewDueOn: opt(r.facility_review_due_on), reviewId: opt(r.facility_review_id),
    },
    createdAt: iso(r.created_at),
  });
  smes = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM smes WHERE id = $1', [id]); return r && this.toSme(r); },
    byTaxNo: async (t: string) => { const [r] = await this.q('SELECT * FROM smes WHERE tax_registration_no = $1', [t]); return r && this.toSme(r); },
    byStatus: async (st: Sme['status']) => (await this.q('SELECT * FROM smes WHERE status = $1 ORDER BY submitted_at NULLS LAST, created_at', [st])).map(this.toSme),
    all: async () => (await this.q('SELECT * FROM smes ORDER BY created_at')).map(this.toSme),
    put: async (s: Sme) => {
      const e = s.etaProfile;
      await this.q(`INSERT INTO smes (id, legal_name, tax_registration_no, commercial_registry_no, eta_onboarded_on,
          iscore_score, kyc_status, payout_iban, eta_credentials_enc, created_at, status, sector, registered_address,
          eta_turnover_12m_piastres, eta_months_history, eta_invoice_count_12m, proposed_limit_piastres, submitted_at,
          decision_note, payout_bank, payout_account_holder, facility_status, credit_limit_piastres, seller_score, seller_grade,
          facility_approved_at, facility_review_due_on, facility_review_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)
        ON CONFLICT (id) DO UPDATE SET legal_name=$2, tax_registration_no=$3, commercial_registry_no=$4, eta_onboarded_on=$5,
          iscore_score=$6, kyc_status=$7, payout_iban=$8, eta_credentials_enc=$9, status=$11, sector=$12, registered_address=$13,
          eta_turnover_12m_piastres=$14, eta_months_history=$15, eta_invoice_count_12m=$16, proposed_limit_piastres=$17,
          submitted_at=$18, decision_note=$19, payout_bank=$20, payout_account_holder=$21, facility_status=$22,
          credit_limit_piastres=$23, seller_score=$24, seller_grade=$25, facility_approved_at=$26, facility_review_due_on=$27,
          facility_review_id=$28`,
      [s.id, s.legalName, s.taxRegistrationNo, s.commercialRegistryNo ?? null, s.etaOnboardedOn ?? null, s.iscoreScore ?? null,
        s.kycStatus, s.payoutIban ?? null, s.etaCredentials ? this.cipher.encrypt(JSON.stringify(s.etaCredentials)) : null, s.createdAt,
        s.status, s.sector ?? null, s.registeredAddress ?? null, e?.turnover12mPiastres ?? null, e?.monthsHistory ?? null,
        e?.invoiceCount12m ?? null, e?.proposedLimitPiastres ?? null, s.submittedAt ?? null, s.decisionNote ?? null,
        s.payoutBank ?? null, s.payoutAccountHolder ?? null, s.facility?.status ?? 'none', s.facility?.limitPiastres ?? null,
        s.facility?.sellerScore ?? null, s.facility?.sellerGrade ?? null, s.facility?.approvedAt ?? null,
        s.facility?.reviewDueOn ?? null, s.facility?.reviewId ?? null]);
      return s;
    },
  };

  // --- Company users -----------------------------------------------------------------
  private toCu = (r: Row): CompanyUser => ({
    id: r.id, smeId: r.sme_id, subject: opt(r.subject), phone: r.phone, fullName: r.full_name, email: opt(r.email),
    role: r.role, status: r.status, invitedBy: opt(r.invited_by), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  });
  companyUsers = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM company_users WHERE id = $1', [id]); return r && this.toCu(r); },
    bySme: async (smeId: Id) => (await this.q('SELECT * FROM company_users WHERE sme_id = $1 ORDER BY created_at', [smeId])).map(this.toCu),
    bySubject: async (sub: string) => (await this.q(`SELECT * FROM company_users WHERE subject = $1 AND status <> 'removed'`, [sub])).map(this.toCu),
    invitedByPhone: async (phone: string) => (await this.q(`SELECT * FROM company_users WHERE phone = $1 AND status = 'invited'`, [phone])).map(this.toCu),
    all: async () => (await this.q('SELECT * FROM company_users ORDER BY created_at')).map(this.toCu),
    put: async (u: CompanyUser) => {
      await this.q(`INSERT INTO company_users (id, sme_id, subject, phone, full_name, email, role, status, invited_by, created_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT (id) DO UPDATE SET subject=$3, phone=$4, full_name=$5, email=$6, role=$7, status=$8, updated_at=$11`,
      [u.id, u.smeId, u.subject ?? null, u.phone, u.fullName, u.email ?? null, u.role, u.status, u.invitedBy ?? null, u.createdAt, u.updatedAt]);
      return u;
    },
  };

  // --- KYC documents ------------------------------------------------------------------
  private toDoc = (r: Row): SmeDocument => ({
    id: r.id, smeId: r.sme_id, docType: r.doc_type, fileName: r.file_name, contentType: r.content_type, sizeBytes: r.size_bytes,
    sha256: r.sha256, storageKey: r.storage_key, issuedOn: opt(r.issued_on), uploadedBy: r.uploaded_by,
    uploadedAt: iso(r.uploaded_at), superseded: r.superseded,
  });
  documents = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM sme_documents WHERE id = $1', [id]); return r && this.toDoc(r); },
    bySme: async (smeId: Id) => (await this.q('SELECT * FROM sme_documents WHERE sme_id = $1 ORDER BY uploaded_at DESC', [smeId])).map(this.toDoc),
    all: async () => (await this.q('SELECT * FROM sme_documents ORDER BY uploaded_at')).map(this.toDoc),
    put: async (d: SmeDocument) => {
      await this.q(`INSERT INTO sme_documents (id, sme_id, doc_type, file_name, content_type, size_bytes, sha256, storage_key,
          issued_on, uploaded_by, uploaded_at, superseded)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO UPDATE SET superseded=$12`,
      [d.id, d.smeId, d.docType, d.fileName, d.contentType, d.sizeBytes, d.sha256, d.storageKey, d.issuedOn ?? null,
        d.uploadedBy, d.uploadedAt, d.superseded]);
      return d;
    },
  };

  // --- Owners and controllers -----------------------------------------------------------
  private toOwner = (r: Row): SmeOwner => ({
    id: r.id, smeId: r.sme_id, fullName: r.full_name, nationality: r.nationality, idType: r.id_type, idNumberEnc: r.id_number_enc,
    idLast4: r.id_last4, dateOfBirth: r.date_of_birth, shareBps: r.share_bps, roles: r.roles, pep: r.pep,
    reviewStatus: r.review_status, createdAt: iso(r.created_at),
  });
  private putOwner = async (o: SmeOwner) => {
    await this.q(`INSERT INTO sme_owners (id, sme_id, full_name, nationality, id_type, id_number_enc, id_last4, date_of_birth,
        share_bps, roles, pep, review_status, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      ON CONFLICT (id) DO UPDATE SET full_name=$3, nationality=$4, id_type=$5, id_number_enc=$6, id_last4=$7, date_of_birth=$8,
        share_bps=$9, roles=$10, pep=$11, review_status=$12`,
    [o.id, o.smeId, o.fullName, o.nationality, o.idType, o.idNumberEnc, o.idLast4, o.dateOfBirth, o.shareBps, o.roles, o.pep,
      o.reviewStatus, o.createdAt]);
    return o;
  };
  owners = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM sme_owners WHERE id = $1', [id]); return r && this.toOwner(r); },
    bySme: async (smeId: Id) => (await this.q('SELECT * FROM sme_owners WHERE sme_id = $1 ORDER BY created_at, full_name', [smeId])).map(this.toOwner),
    put: this.putOwner,
    replaceForSme: (smeId: Id, owners: SmeOwner[]) => this.transaction(async () => {
      await this.q('DELETE FROM sme_owners WHERE sme_id = $1', [smeId]);
      for (const o of owners) await this.putOwner(o);
    }),
  };

  // --- Identity checks ---------------------------------------------------------------------
  private toIdc = (r: Row): IdentityCheck => ({
    id: r.id, smeId: r.sme_id, subject: r.subject, fullName: r.full_name, nationalIdLast4: r.national_id_last4,
    dateOfBirth: r.date_of_birth, status: r.status, reason: opt(r.reason), providerRef: opt(r.provider_ref), createdAt: iso(r.created_at),
  });
  identityChecks = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM identity_checks WHERE id = $1', [id]); return r && this.toIdc(r); },
    bySme: async (smeId: Id) => (await this.q('SELECT * FROM identity_checks WHERE sme_id = $1 ORDER BY created_at DESC', [smeId])).map(this.toIdc),
    all: async () => (await this.q('SELECT * FROM identity_checks ORDER BY created_at')).map(this.toIdc),
    put: async (c: IdentityCheck) => {
      await this.q(`INSERT INTO identity_checks (id, sme_id, subject, full_name, national_id_last4, date_of_birth, status, reason, provider_ref, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO UPDATE SET status=$7, reason=$8, provider_ref=$9`,
      [c.id, c.smeId, c.subject, c.fullName, c.nationalIdLast4, c.dateOfBirth, c.status, c.reason ?? null, c.providerRef ?? null, c.createdAt]);
      return c;
    },
  };

  // --- Payout-account test transfers ------------------------------------------------------------
  private toPv = (r: Row): PayoutVerification => ({
    id: r.id, smeId: r.sme_id, iban: r.iban, code: r.code, amountHash: r.amount_hash, amountEnc: r.amount_enc, status: r.status,
    attempts: r.attempts, providerRef: opt(r.provider_ref), sentAt: r.sent_at ? iso(r.sent_at) : undefined,
    expiresAt: r.expires_at ? iso(r.expires_at) : undefined, createdAt: iso(r.created_at),
  });
  payoutVerifications = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM payout_verifications WHERE id = $1', [id]); return r && this.toPv(r); },
    bySme: async (smeId: Id) => (await this.q('SELECT * FROM payout_verifications WHERE sme_id = $1 ORDER BY created_at DESC', [smeId])).map(this.toPv),
    byStatus: async (st: PayoutVerification['status']) => (await this.q('SELECT * FROM payout_verifications WHERE status = $1 ORDER BY created_at', [st])).map(this.toPv),
    all: async () => (await this.q('SELECT * FROM payout_verifications ORDER BY created_at')).map(this.toPv),
    put: async (v: PayoutVerification) => {
      await this.q(`INSERT INTO payout_verifications (id, sme_id, iban, code, amount_hash, amount_enc, status, attempts, provider_ref,
          sent_at, expires_at, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT (id) DO UPDATE SET status=$7, attempts=$8, provider_ref=$9, sent_at=$10, expires_at=$11`,
      [v.id, v.smeId, v.iban, v.code, v.amountHash, v.amountEnc, v.status, v.attempts, v.providerRef ?? null,
        v.sentAt ?? null, v.expiresAt ?? null, v.createdAt]);
      return v;
    },
  };

  // --- Counterparties --------------------------------------------------------------
  private toCp = (r: Row): Counterparty => ({
    id: r.id, taxRegistrationNo: r.tax_registration_no, legalName: r.legal_name, iscoreBand: opt(r.iscore_band),
    iscoreCheckedAt: r.iscore_checked_at ? iso(r.iscore_checked_at) : undefined, buyerPortalStatus: r.buyer_portal_status,
    contact: r.contact_name || r.contact_phone || r.contact_email || r.registered_address
      ? { name: opt(r.contact_name), phone: opt(r.contact_phone), email: opt(r.contact_email), address: opt(r.registered_address) } : undefined,
    buyerTerms: opt(r.buyer_terms), sector: opt(r.sector), groupName: opt(r.group_name),
    blocked: r.blocked, defaultPaymentTermsDays: r.default_payment_terms_days,
  });
  counterparties = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM counterparties WHERE id = $1', [id]); return r && this.toCp(r); },
    byTaxNo: async (t: string) => { const [r] = await this.q('SELECT * FROM counterparties WHERE tax_registration_no = $1', [t]); return r && this.toCp(r); },
    all: async () => (await this.q('SELECT * FROM counterparties ORDER BY legal_name')).map(this.toCp),
    put: async (c: Counterparty) => {
      await this.q(`INSERT INTO counterparties (id, tax_registration_no, legal_name, iscore_band, blocked, default_payment_terms_days,
          iscore_checked_at, buyer_portal_status, contact_name, contact_phone, contact_email, registered_address, buyer_terms, sector, group_name)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
        ON CONFLICT (id) DO UPDATE SET tax_registration_no=$2, legal_name=$3, iscore_band=$4, blocked=$5, default_payment_terms_days=$6,
          iscore_checked_at=$7, buyer_portal_status=$8, contact_name=$9, contact_phone=$10, contact_email=$11, registered_address=$12, buyer_terms=$13, sector=$14, group_name=$15`,
      [c.id, c.taxRegistrationNo, c.legalName, c.iscoreBand ?? null, c.blocked, c.defaultPaymentTermsDays,
        c.iscoreCheckedAt ?? null, c.buyerPortalStatus ?? 'not_registered', c.contact?.name ?? null, c.contact?.phone ?? null,
        c.contact?.email ?? null, c.contact?.address ?? null, c.buyerTerms ? JSON.stringify(c.buyerTerms) : null, c.sector ?? null, c.groupName ?? null]);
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
    disbursementRef: opt(r.disbursement_ref), collectionRoute: r.collection_route, reference: r.reference,
    dueDate: opt(r.due_date), agreement: opt(r.agreement), batchId: opt(r.batch_id), insurance: opt(r.insurance), fundingLineId: opt(r.funding_line_id), fundingShareBps: opt(r.funding_share_bps),
    noticeDue: r.notice_due, acceleratedAt: r.accelerated_at ? iso(r.accelerated_at) : undefined,
    defaultedAt: r.defaulted_at ? iso(r.defaulted_at) : undefined, closedAt: r.closed_at ? iso(r.closed_at) : undefined,
    createdAt: iso(r.created_at),
  });
  factoring = {
    get: async (id: Id) => { const [r] = await this.q(`${this.FR_SELECT} WHERE fr.id = $1 GROUP BY fr.id`, [id]); return r && this.toFr(r); },
    bySme: async (smeId: Id) => (await this.q(`${this.FR_SELECT} WHERE fr.sme_id = $1 GROUP BY fr.id ORDER BY fr.created_at`, [smeId])).map(this.toFr),
    byStatus: async (s: FactoringRequest['status'][]) =>
      (await this.q(`${this.FR_SELECT} WHERE fr.status = ANY($1) GROUP BY fr.id ORDER BY fr.created_at`, [s])).map(this.toFr),
    byReference: async (ref: string) => { const [r] = await this.q(`${this.FR_SELECT} WHERE fr.reference = $1 GROUP BY fr.id`, [ref]); return r && this.toFr(r); },
    byInvoice: async (invoiceId: Id) => (await this.q(`${this.FR_SELECT} WHERE fr.id IN
        (SELECT request_id FROM factoring_request_invoices WHERE invoice_id = $1) GROUP BY fr.id ORDER BY fr.created_at`, [invoiceId])).map(this.toFr),
    all: async () => (await this.q(`${this.FR_SELECT} GROUP BY fr.id ORDER BY fr.created_at`)).map(this.toFr),
    put: (f: FactoringRequest) => this.transaction(async () => {
      await this.q(`INSERT INTO factoring_requests (id, sme_id, kind, status, advance_piastres, discount_piastres, fee_piastres,
          offer_expires_at, registry_freeze_refs, loan_core_ref, disbursement_ref, collection_route, created_at, reference, due_date,
          agreement, batch_id, insurance, notice_due, accelerated_at, defaulted_at, closed_at, funding_line_id, funding_share_bps)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
        ON CONFLICT (id) DO UPDATE SET status=$4, advance_piastres=$5, discount_piastres=$6, fee_piastres=$7, offer_expires_at=$8,
          registry_freeze_refs=$9, loan_core_ref=$10, disbursement_ref=$11, collection_route=$12, due_date=$15, agreement=$16,
          batch_id=$17, insurance=$18, notice_due=$19, accelerated_at=$20, defaulted_at=$21, closed_at=$22, funding_line_id=$23, funding_share_bps=$24`,
      [f.id, f.smeId, f.kind, f.status, f.advancePiastres, f.discountPiastres, f.feePiastres, f.offerExpiresAt,
        f.registryFreezeRefs, f.loanCoreRef ?? null, f.disbursementRef ?? null, f.collectionRoute, f.createdAt, f.reference,
        f.dueDate ?? null, f.agreement ? JSON.stringify(f.agreement) : null, f.batchId ?? null,
        f.insurance ? JSON.stringify(f.insurance) : null, f.noticeDue ?? false, f.acceleratedAt ?? null, f.defaultedAt ?? null, f.closedAt ?? null,
        f.fundingLineId ?? null, f.fundingShareBps ?? null]);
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
    verification: r.verification, screening: r.screening, status: r.status, pendingChange: opt(r.pending_change),
    screeningReview: opt(r.screening_review), addedBy: opt(r.added_by), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  });
  suppliers = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM sme_suppliers WHERE id = $1', [id]); return r && this.toSup(r); },
    bySme: async (smeId: Id) => (await this.q('SELECT * FROM sme_suppliers WHERE sme_id = $1 ORDER BY created_at', [smeId])).map(this.toSup),
    all: async () => (await this.q('SELECT * FROM sme_suppliers ORDER BY created_at')).map(this.toSup),
    put: async (s: SmeSupplier) => {
      await this.q(`INSERT INTO sme_suppliers (id, sme_id, counterparty_id, iban, account_name, verification, screening, created_at,
          status, pending_change, screening_review, added_by, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now())
        ON CONFLICT (id) DO UPDATE SET iban=$4, account_name=$5, verification=$6, screening=$7, status=$9, pending_change=$10,
          screening_review=$11, updated_at=now()`,
      [s.id, s.smeId, s.counterpartyId, s.iban, s.accountName, s.verification, s.screening, s.createdAt,
        s.status, s.pendingChange ? JSON.stringify(s.pendingChange) : null, s.screeningReview ? JSON.stringify(s.screeningReview) : null, s.addedBy ?? null]);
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
    createdBy: opt(r.created_by), reference: opt(r.reference), mandateId: opt(r.mandate_id), payeeIban: opt(r.payee_iban),
    submittedAt: r.submitted_at ? iso(r.submitted_at) : undefined, paidAt: opt(r.paid_at), cancelledBy: opt(r.cancelled_by),
    cancelReason: opt(r.cancel_reason), failureReason: opt(r.failure_reason), updatedAt: iso(r.updated_at),
  });
  supplierPayments = {
    get: async (id: Id) => { const [r] = await this.q(`${this.SP_SELECT} WHERE sp.id = $1 GROUP BY sp.id`, [id]); return r && this.toSp(r); },
    bySme: async (smeId: Id) => (await this.q(`${this.SP_SELECT} WHERE sp.sme_id = $1 GROUP BY sp.id ORDER BY sp.created_at`, [smeId])).map(this.toSp),
    all: async () => (await this.q(`${this.SP_SELECT} GROUP BY sp.id ORDER BY sp.created_at`)).map(this.toSp),
    byStatus: async (st: SupplierPayment['status'][]) => (await this.q(`${this.SP_SELECT} WHERE sp.status = ANY($1) GROUP BY sp.id ORDER BY sp.scheduled_for, sp.created_at`, [st])).map(this.toSp),
    put: (p: SupplierPayment) => this.transaction(async () => {
      await this.q(`INSERT INTO supplier_payments (id, sme_id, supplier_id, mode, amount_piastres, scheduled_for, eta_invoice_uuid,
          status, approvals_required, provider_ref, financing_request_id, created_at, created_by, reference, mandate_id, payee_iban,
          submitted_at, paid_at, cancelled_by, cancel_reason, failure_reason, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,now())
        ON CONFLICT (id) DO UPDATE SET status=$8, provider_ref=$10, financing_request_id=$11, mandate_id=$15, payee_iban=$16,
          submitted_at=$17, paid_at=$18, cancelled_by=$19, cancel_reason=$20, failure_reason=$21, updated_at=now()`,
      [p.id, p.smeId, p.supplierId, p.mode, p.amountPiastres, p.scheduledFor, p.etaInvoiceUuid ?? null, p.status,
        p.approvalsRequired, p.providerRef ?? null, p.financingRequestId ?? null, p.createdAt, p.createdBy ?? null, p.reference ?? null,
        p.mandateId ?? null, p.payeeIban ?? null, p.submittedAt ?? null, p.paidAt ?? null, p.cancelledBy ?? null, p.cancelReason ?? null, p.failureReason ?? null]);
      // Approvals can be withdrawn (e.g. when the supplier's account changes): keep the table in step.
      await this.q('DELETE FROM supplier_payment_approvals WHERE payment_id = $1 AND NOT (approver_id = ANY($2))', [p.id, p.approvals.map((a) => a.approverId)]);
      for (const a of p.approvals) {
        await this.q(`INSERT INTO supplier_payment_approvals (payment_id, approver_id, approved_at) VALUES ($1,$2,$3)
          ON CONFLICT DO NOTHING`, [p.id, a.approverId, a.at]);
      }
      return p;
    }),
  };

  // --- Compliance records (step 11): indexed columns + JSON ---------------------------------------------------
  private doc<T extends DocBase>(table: string, extraCols: Record<string, (row: T) => unknown> = {}): DocRepo<T> {
    const to = (r: Row): T => ({ ...r.data, id: r.id, ref: opt(r.ref), smeId: opt(r.sme_id), subject: opt(r.subject), status: r.status,
      dueAt: r.due_at ? iso(r.due_at) : undefined, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) });
    const extra = Object.keys(extraCols);
    return {
      get: async (id: Id) => { const [r] = await this.q(`SELECT * FROM ${table} WHERE id = $1`, [id]); return r && to(r); },
      all: async () => (await this.q(`SELECT * FROM ${table} ORDER BY created_at, id`)).map(to),
      bySme: async (smeId: Id) => (await this.q(`SELECT * FROM ${table} WHERE sme_id = $1 ORDER BY created_at, id`, [smeId])).map(to),
      bySubject: async (subject: string) => (await this.q(`SELECT * FROM ${table} WHERE subject = $1 ORDER BY created_at, id`, [subject])).map(to),
      byStatus: async (st: string[]) => (await this.q(`SELECT * FROM ${table} WHERE status = ANY($1) ORDER BY created_at, id`, [st])).map(to),
      byRef: async (ref: string) => { const [r] = await this.q(`SELECT * FROM ${table} WHERE ref = $1`, [ref]); return r && to(r); },
      put: async (row: T) => {
        const { id, ref, smeId, subject, status, dueAt, createdAt, updatedAt, ...data } = row;
        const cols = ['id', 'ref', 'sme_id', 'subject', 'status', 'due_at', 'data', 'created_at', 'updated_at', ...extra.map((c) => c.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`))];
        const vals = [id, ref ?? null, smeId ?? null, subject ?? null, status, dueAt ?? null, JSON.stringify(data), createdAt, updatedAt, ...extra.map((c) => extraCols[c](row))];
        const ph = vals.map((_, i) => `$${i + 1}`).join(',');
        const upd = cols.filter((c) => !['id', 'created_at'].includes(c)).map((c) => `${c}=EXCLUDED.${c}`).join(', ');
        await this.q(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${ph}) ON CONFLICT (id) DO UPDATE SET ${upd}`, vals);
        return row;
      },
    };
  }
  amlProfiles = this.doc<AmlProfile>('aml_profiles');
  amlAlerts = this.doc<AmlAlert>('aml_alerts', { dedupeKey: (a) => a.dedupeKey });
  amlCases = this.doc<AmlCase>('aml_cases');
  complaints = this.doc<Complaint>('complaints');
  reports = this.doc<RegulatoryReport>('regulatory_reports');
  consents = this.doc<Consent>('consents');
  dataRequests = this.doc<DataRequest>('data_requests');
  breaches = this.doc<DataBreach>('data_breaches');
  vendors = this.doc<Vendor>('outsourcing_vendors');

  // --- Accounting (step 10) -----------------------------------------------------------------------------------
  private toJ = (r: Row): GlJournal => ({
    id: r.id, ref: r.ref, journalDate: r.journal_date, lines: r.lines, totalPiastres: Number(r.total_piastres), linesHash: r.lines_hash, status: r.status,
    moveId: opt(r.move_id), error: opt(r.error), attempts: r.attempts, createdBy: r.created_by, createdAt: iso(r.created_at), postedAt: r.posted_at ? iso(r.posted_at) : undefined,
  });
  glJournals = {
    put: async (j: GlJournal) => {
      await this.q(`INSERT INTO gl_journals (id, ref, journal_date, lines, total_piastres, lines_hash, status, move_id, error, attempts, created_by, created_at, posted_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT (id) DO UPDATE SET status=$7, move_id=$8, error=$9, attempts=$10, posted_at=$13`,
      [j.id, j.ref, j.journalDate, JSON.stringify(j.lines), j.totalPiastres, j.linesHash, j.status, j.moveId ?? null, j.error ?? null, j.attempts, j.createdBy, j.createdAt, j.postedAt ?? null]);
      return j;
    },
    all: async () => (await this.q('SELECT * FROM gl_journals ORDER BY created_at, ref')).map(this.toJ),
    byStatus: async (st: GlJournal['status'][]) => (await this.q('SELECT * FROM gl_journals WHERE status = ANY($1) ORDER BY ref', [st])).map(this.toJ),
  };
  glReconciliations = {
    put: async (r: GlReconciliation) => {
      await this.q(`INSERT INTO gl_reconciliations (id, as_of, status, accounts, loan_core, unposted_journals, run_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [r.id, r.asOf, r.status, JSON.stringify(r.accounts), JSON.stringify(r.loanCore), r.unpostedJournals, r.runBy, r.createdAt]);
      return r;
    },
    recent: async (limit = 30) => (await this.q('SELECT * FROM gl_reconciliations ORDER BY created_at DESC LIMIT $1', [limit])).map((r) => ({
      id: r.id, asOf: r.as_of, status: r.status, accounts: r.accounts, loanCore: r.loan_core, unpostedJournals: r.unposted_journals, runBy: r.run_by, createdAt: iso(r.created_at),
    })),
  };
  private toFi = (r: Row): FeeInvoice => ({
    id: r.id, requestId: r.request_id, smeId: r.sme_id, ref: r.ref, issueDate: r.issue_date, netPiastres: Number(r.net_piastres), taxPiastres: Number(r.tax_piastres),
    totalPiastres: Number(r.total_piastres), status: r.status, odooInvoiceId: opt(r.odoo_invoice_id), number: opt(r.number), etaUuid: opt(r.eta_uuid),
    etaStatus: opt(r.eta_status), error: opt(r.error), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  });
  feeInvoices = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM fee_invoices WHERE id = $1', [id]); return r && this.toFi(r); },
    all: async () => (await this.q('SELECT * FROM fee_invoices ORDER BY created_at')).map(this.toFi),
    byRequest: async (id: Id) => { const [r] = await this.q('SELECT * FROM fee_invoices WHERE request_id = $1', [id]); return r && this.toFi(r); },
    bySme: async (smeId: Id) => (await this.q('SELECT * FROM fee_invoices WHERE sme_id = $1 ORDER BY issue_date, created_at', [smeId])).map(this.toFi),
    put: async (f: FeeInvoice) => {
      await this.q(`INSERT INTO fee_invoices (id, request_id, sme_id, ref, issue_date, net_piastres, tax_piastres, total_piastres, status, odoo_invoice_id, number,
          eta_uuid, eta_status, error, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,now())
        ON CONFLICT (id) DO UPDATE SET status=$9, odoo_invoice_id=$10, number=$11, eta_uuid=$12, eta_status=$13, error=$14, updated_at=now()`,
      [f.id, f.requestId, f.smeId, f.ref, f.issueDate, f.netPiastres, f.taxPiastres, f.totalPiastres, f.status, f.odooInvoiceId ?? null, f.number ?? null,
        f.etaUuid ?? null, f.etaStatus ?? null, f.error ?? null, f.createdAt]);
      return f;
    },
  };

  // --- Payment mandates and cash flow (step 9) -------------------------------------------------------------
  private toMandate = (r: Row): PaymentMandate => ({
    id: r.id, smeId: r.sme_id, iban: r.iban, dailyLimitPiastres: Number(r.daily_limit_piastres), status: r.status, documentHash: r.document_hash,
    signSessionId: opt(r.sign_session_id), signatureRef: opt(r.signature_ref), signedBy: opt(r.signed_by), signedAt: r.signed_at ? iso(r.signed_at) : undefined,
    providerRef: opt(r.provider_ref), revokedBy: opt(r.revoked_by), revokedAt: r.revoked_at ? iso(r.revoked_at) : undefined, createdBy: r.created_by, createdAt: iso(r.created_at),
  });
  mandates = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM payment_mandates WHERE id = $1', [id]); return r && this.toMandate(r); },
    bySme: async (smeId: Id) => (await this.q('SELECT * FROM payment_mandates WHERE sme_id = $1 ORDER BY created_at', [smeId])).map(this.toMandate),
    all: async () => (await this.q('SELECT * FROM payment_mandates ORDER BY created_at')).map(this.toMandate),
    put: async (m: PaymentMandate) => {
      await this.q(`INSERT INTO payment_mandates (id, sme_id, iban, daily_limit_piastres, status, document_hash, sign_session_id, signature_ref, signed_by,
          signed_at, provider_ref, revoked_by, revoked_at, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
        ON CONFLICT (id) DO UPDATE SET status=$5, sign_session_id=$7, signature_ref=$8, signed_by=$9, signed_at=$10, provider_ref=$11, revoked_by=$12, revoked_at=$13`,
      [m.id, m.smeId, m.iban, m.dailyLimitPiastres, m.status, m.documentHash, m.signSessionId ?? null, m.signatureRef ?? null, m.signedBy ?? null,
        m.signedAt ?? null, m.providerRef ?? null, m.revokedBy ?? null, m.revokedAt ?? null, m.createdBy, m.createdAt]);
      return m;
    },
  };

  private toCfs = (r: Row): CashflowSettings => ({
    smeId: r.sme_id, openingBalancePiastres: Number(r.opening_balance_piastres), balanceAsOf: r.balance_as_of, minBufferPiastres: Number(r.min_buffer_piastres),
    horizonDays: r.horizon_days, recurring: r.recurring, alerts: r.alerts, updatedBy: r.updated_by, updatedAt: iso(r.updated_at),
  });
  private toFc = (r: Row): StoredForecast => ({ id: r.id, smeId: r.sme_id, asOf: r.as_of, modelVersion: r.model_version, requestHash: r.request_hash,
    result: r.result, requestedBy: r.requested_by, createdAt: iso(r.created_at) });
  cashflow = {
    settings: async (smeId: Id) => { const [r] = await this.q('SELECT * FROM cashflow_settings WHERE sme_id = $1', [smeId]); return r && this.toCfs(r); },
    allSettings: async () => (await this.q('SELECT * FROM cashflow_settings ORDER BY sme_id')).map(this.toCfs),
    putSettings: async (x: CashflowSettings) => {
      await this.q(`INSERT INTO cashflow_settings (sme_id, opening_balance_piastres, balance_as_of, min_buffer_piastres, horizon_days, recurring, alerts, updated_by, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (sme_id) DO UPDATE SET opening_balance_piastres=$2, balance_as_of=$3, min_buffer_piastres=$4,
        horizon_days=$5, recurring=$6, alerts=$7, updated_by=$8, updated_at=$9`,
      [x.smeId, x.openingBalancePiastres, x.balanceAsOf, x.minBufferPiastres, x.horizonDays, JSON.stringify(x.recurring), x.alerts, x.updatedBy, x.updatedAt]);
      return x;
    },
    putForecast: async (f: StoredForecast) => {
      await this.q(`INSERT INTO cashflow_forecasts (id, sme_id, as_of, model_version, request_hash, result, requested_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [f.id, f.smeId, f.asOf, f.modelVersion, f.requestHash, JSON.stringify(f.result), f.requestedBy, f.createdAt]);
      return f;
    },
    latestForecast: async (smeId: Id) => { const [r] = await this.q('SELECT * FROM cashflow_forecasts WHERE sme_id = $1 ORDER BY created_at DESC LIMIT 1', [smeId]); return r && this.toFc(r); },
    putAlert: async (a: CashflowAlert) => (await this.q(`INSERT INTO cashflow_alerts (id, sme_id, gap_start, shortfall_piastres, probability, forecast_id, sent_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (sme_id, gap_start) DO NOTHING RETURNING id`, [a.id, a.smeId, a.gapStart, a.shortfallPiastres, a.probability, a.forecastId, a.sentAt])).length > 0,
    alerts: async (smeId: Id) => (await this.q('SELECT * FROM cashflow_alerts WHERE sme_id = $1 ORDER BY gap_start', [smeId])).map((r) => ({
      id: r.id, smeId: r.sme_id, gapStart: r.gap_start, shortfallPiastres: Number(r.shortfall_piastres), probability: Number(r.probability), forecastId: r.forecast_id, sentAt: iso(r.sent_at),
    })),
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

  // --- Funding: partner banks, lines, checks, bank users ---------------------------------------------
  banks = {
    get: async (id: Id): Promise<PartnerBank | undefined> => { const [r] = await this.q('SELECT * FROM partner_banks WHERE id = $1', [id]); return r && { id: r.id, name: r.name, code: r.code, createdBy: r.created_by, createdAt: iso(r.created_at) }; },
    all: async (): Promise<PartnerBank[]> => (await this.q('SELECT * FROM partner_banks ORDER BY name')).map((r) => ({ id: r.id, name: r.name, code: r.code, createdBy: r.created_by, createdAt: iso(r.created_at) })),
    put: async (b: PartnerBank) => {
      await this.q('INSERT INTO partner_banks (id, name, code, created_by, created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET name=$2',
        [b.id, b.name, b.code, b.createdBy, b.createdAt]);
      return b;
    },
  };
  private toLine = (r: Row): FundingLine => ({
    id: r.id, bankId: r.bank_id, name: r.name, limitPiastres: r.limit_piastres, costBps: r.cost_bps, advanceRateBps: r.advance_rate_bps,
    eligibility: r.eligibility, covenants: r.covenants, startsOn: r.starts_on, maturesOn: r.matures_on, status: r.status,
    holdReason: opt(r.hold_reason), priority: r.priority, createdAt: iso(r.created_at),
  });
  fundingLines = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM funding_lines WHERE id = $1', [id]); return r && this.toLine(r); },
    byBank: async (id: Id) => (await this.q('SELECT * FROM funding_lines WHERE bank_id = $1 ORDER BY priority, created_at', [id])).map(this.toLine),
    all: async () => (await this.q('SELECT * FROM funding_lines ORDER BY priority, created_at')).map(this.toLine),
    put: async (l: FundingLine) => {
      await this.q(`INSERT INTO funding_lines (id, bank_id, name, limit_piastres, cost_bps, advance_rate_bps, eligibility, covenants, starts_on,
          matures_on, status, hold_reason, priority, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        ON CONFLICT (id) DO UPDATE SET name=$3, limit_piastres=$4, cost_bps=$5, advance_rate_bps=$6, eligibility=$7, covenants=$8,
          starts_on=$9, matures_on=$10, status=$11, hold_reason=$12, priority=$13`,
      [l.id, l.bankId, l.name, l.limitPiastres, l.costBps, l.advanceRateBps, JSON.stringify(l.eligibility), JSON.stringify(l.covenants),
        l.startsOn, l.maturesOn, l.status, l.holdReason ?? null, l.priority, l.createdAt]);
      return l;
    },
  };
  lineChecks = {
    put: async (c: LineCheck) => {
      await this.q(`INSERT INTO line_checks (id, line_id, checked_on, metrics, breaches, created_at) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (line_id, checked_on) DO UPDATE SET metrics=$4, breaches=$5`,
      [c.id, c.lineId, c.checkedOn, JSON.stringify(c.metrics), JSON.stringify(c.breaches), c.createdAt]);
      return c;
    },
    byLine: async (id: Id): Promise<LineCheck[]> => (await this.q('SELECT * FROM line_checks WHERE line_id = $1 ORDER BY checked_on DESC', [id])).map((r) => ({
      id: r.id, lineId: r.line_id, checkedOn: r.checked_on, metrics: r.metrics, breaches: r.breaches, createdAt: iso(r.created_at),
    })),
  };
  private toBankUser = (r: Row): BankUser => ({
    id: r.id, bankId: r.bank_id, subject: opt(r.subject), phone: r.phone, fullName: r.full_name, email: opt(r.email), role: r.role,
    status: r.status, invitedBy: opt(r.invited_by), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  });
  bankUsers = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM bank_users WHERE id = $1', [id]); return r && this.toBankUser(r); },
    byBank: async (id: Id) => (await this.q('SELECT * FROM bank_users WHERE bank_id = $1 ORDER BY created_at', [id])).map(this.toBankUser),
    bySubject: async (sub: string) => (await this.q(`SELECT * FROM bank_users WHERE subject = $1 AND status <> 'removed'`, [sub])).map(this.toBankUser),
    invitedByPhone: async (phone: string) => (await this.q(`SELECT * FROM bank_users WHERE phone = $1 AND status = 'invited'`, [phone])).map(this.toBankUser),
    all: async () => (await this.q('SELECT * FROM bank_users ORDER BY created_at')).map(this.toBankUser),
    put: async (u: BankUser) => {
      await this.q(`INSERT INTO bank_users (id, bank_id, subject, phone, full_name, email, role, status, invited_by, created_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT (id) DO UPDATE SET subject=$3, phone=$4, full_name=$5, email=$6, role=$7, status=$8, updated_at=$11`,
      [u.id, u.bankId, u.subject ?? null, u.phone, u.fullName, u.email ?? null, u.role, u.status, u.invitedBy ?? null, u.createdAt, u.updatedAt]);
      return u;
    },
  };

  // --- Buyer Portal: users, confirmations, notices ---------------------------------------------------
  private toBu = (r: Row): BuyerUser => ({
    id: r.id, counterpartyId: r.counterparty_id, subject: opt(r.subject), phone: r.phone, fullName: r.full_name, email: opt(r.email),
    role: r.role, status: r.status, invitedBy: opt(r.invited_by), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  });
  buyerUsers = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM buyer_users WHERE id = $1', [id]); return r && this.toBu(r); },
    byCounterparty: async (id: Id) => (await this.q('SELECT * FROM buyer_users WHERE counterparty_id = $1 ORDER BY created_at', [id])).map(this.toBu),
    bySubject: async (sub: string) => (await this.q(`SELECT * FROM buyer_users WHERE subject = $1 AND status <> 'removed'`, [sub])).map(this.toBu),
    invitedByPhone: async (phone: string) => (await this.q(`SELECT * FROM buyer_users WHERE phone = $1 AND status = 'invited'`, [phone])).map(this.toBu),
    all: async () => (await this.q('SELECT * FROM buyer_users ORDER BY created_at')).map(this.toBu),
    put: async (u: BuyerUser) => {
      await this.q(`INSERT INTO buyer_users (id, counterparty_id, subject, phone, full_name, email, role, status, invited_by, created_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT (id) DO UPDATE SET subject=$3, phone=$4, full_name=$5, email=$6, role=$7, status=$8, updated_at=$11`,
      [u.id, u.counterpartyId, u.subject ?? null, u.phone, u.fullName, u.email ?? null, u.role, u.status, u.invitedBy ?? null, u.createdAt, u.updatedAt]);
      return u;
    },
  };
  confirmations = {
    put: async (c: InvoiceConfirmation) => {
      await this.q(`INSERT INTO invoice_confirmations (id, invoice_id, counterparty_id, request_id, status, note, decided_by, decided_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (request_id, invoice_id) DO UPDATE SET status=$5, note=$6, decided_by=$7, decided_at=$8`,
      [c.id, c.invoiceId, c.counterpartyId, c.requestId, c.status, c.note ?? null, c.decidedBy, c.decidedAt]);
      return c;
    },
    byRequest: async (id: Id): Promise<InvoiceConfirmation[]> =>
      (await this.q('SELECT * FROM invoice_confirmations WHERE request_id = $1', [id])).map((r) => ({
        id: r.id, invoiceId: r.invoice_id, counterpartyId: r.counterparty_id, requestId: r.request_id, status: r.status,
        note: opt(r.note), decidedBy: r.decided_by, decidedAt: iso(r.decided_at),
      })),
  };
  private toNotice = (r: Row): AssignmentNotice => ({
    id: r.id, requestId: r.request_id, counterpartyId: r.counterparty_id, reason: r.reason, content: r.content, documentHash: r.document_hash,
    channels: r.channels, status: r.status, courierRef: opt(r.courier_ref), sentAt: iso(r.sent_at),
    acknowledgedAt: r.acknowledged_at ? iso(r.acknowledged_at) : undefined, acknowledgedBy: opt(r.acknowledged_by),
  });
  notices = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM assignment_notices WHERE id = $1', [id]); return r && this.toNotice(r); },
    byCounterparty: async (id: Id) => (await this.q('SELECT * FROM assignment_notices WHERE counterparty_id = $1 ORDER BY sent_at DESC', [id])).map(this.toNotice),
    byRequest: async (id: Id) => (await this.q('SELECT * FROM assignment_notices WHERE request_id = $1 ORDER BY sent_at', [id])).map(this.toNotice),
    all: async () => (await this.q('SELECT * FROM assignment_notices ORDER BY sent_at')).map(this.toNotice),
    put: async (n: AssignmentNotice) => {
      await this.q(`INSERT INTO assignment_notices (id, request_id, counterparty_id, reason, content, document_hash, channels, status, courier_ref,
          sent_at, acknowledged_at, acknowledged_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT (id) DO UPDATE SET channels=$7, status=$8, courier_ref=$9, acknowledged_at=$11, acknowledged_by=$12`,
      [n.id, n.requestId, n.counterpartyId, n.reason, JSON.stringify(n.content), n.documentHash, n.channels, n.status, n.courierRef ?? null,
        n.sentAt, n.acknowledgedAt ?? null, n.acknowledgedBy ?? null]);
      return n;
    },
  };

  // --- Advance ledger, payout batches, bank lines ----------------------------------------------------
  ledger = {
    append: async (e: LedgerEntry): Promise<boolean> => {
      const rows = await this.q(`INSERT INTO request_ledger (id, request_id, kind, amount_piastres, value_date, ref, note, created_by, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
      [e.id, e.requestId, e.kind, e.amountPiastres, e.valueDate, e.ref ?? null, e.note ?? null, e.createdBy, e.createdAt]);
      return rows.length === 1;
    },
    byRequest: async (id: Id): Promise<LedgerEntry[]> =>
      (await this.q('SELECT * FROM request_ledger WHERE request_id = $1 ORDER BY value_date, created_at', [id])).map((r) => ({
        id: r.id, requestId: r.request_id, kind: r.kind, amountPiastres: r.amount_piastres, valueDate: r.value_date,
        ref: opt(r.ref), note: opt(r.note), createdBy: r.created_by, createdAt: iso(r.created_at),
      })),
  };

  private toBatch = (r: Row): PayoutBatch => ({
    id: r.id, status: r.status, items: r.items, totalPiastres: r.total_piastres, approvalId: opt(r.approval_id),
    preparedBy: r.prepared_by, preparedAt: iso(r.prepared_at), sentAt: r.sent_at ? iso(r.sent_at) : undefined,
  });
  payoutBatches = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM payout_batches WHERE id = $1', [id]); return r && this.toBatch(r); },
    all: async () => (await this.q('SELECT * FROM payout_batches ORDER BY prepared_at')).map(this.toBatch),
    put: async (b: PayoutBatch) => {
      await this.q(`INSERT INTO payout_batches (id, status, items, total_piastres, approval_id, prepared_by, prepared_at, sent_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO UPDATE SET status=$2, items=$3, total_piastres=$4, approval_id=$5, sent_at=$8`,
      [b.id, b.status, JSON.stringify(b.items), b.totalPiastres, b.approvalId ?? null, b.preparedBy, b.preparedAt, b.sentAt ?? null]);
      return b;
    },
  };

  private toBt = (r: Row): BankTransaction => ({
    id: r.id, account: r.account, bankRef: r.bank_ref, valueDate: r.value_date, amountPiastres: r.amount_piastres, narrative: r.narrative,
    payerName: opt(r.payer_name), status: r.status, matchedRequestId: opt(r.matched_request_id), matchMethod: opt(r.match_method),
    importedBy: r.imported_by, importedAt: iso(r.imported_at),
  });
  bankTransactions = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM bank_transactions WHERE id = $1', [id]); return r && this.toBt(r); },
    all: async () => (await this.q('SELECT * FROM bank_transactions ORDER BY value_date, imported_at')).map(this.toBt),
    byStatus: async (st: BankTransaction['status']) => (await this.q('SELECT * FROM bank_transactions WHERE status = $1 ORDER BY value_date', [st])).map(this.toBt),
    byRequest: async (id: Id) => (await this.q('SELECT * FROM bank_transactions WHERE matched_request_id = $1 ORDER BY value_date', [id])).map(this.toBt),
    byBankRef: async (account: string, ref: string) => { const [r] = await this.q('SELECT * FROM bank_transactions WHERE account = $1 AND bank_ref = $2', [account, ref]); return r && this.toBt(r); },
    put: async (t: BankTransaction) => {
      await this.q(`INSERT INTO bank_transactions (id, account, bank_ref, value_date, amount_piastres, narrative, payer_name, status,
          matched_request_id, match_method, imported_by, imported_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT (id) DO UPDATE SET status=$8, matched_request_id=$9, match_method=$10`,
      [t.id, t.account, t.bankRef, t.valueDate, t.amountPiastres, t.narrative, t.payerName ?? null, t.status,
        t.matchedRequestId ?? null, t.matchMethod ?? null, t.importedBy, t.importedAt]);
      return t;
    },
  };

  // --- Credit reviews and bureau reports ------------------------------------------------------------
  private toReview = (r: Row): CreditReview => ({
    id: r.id, smeId: r.sme_id, kind: r.kind, status: r.status, policyVersion: r.policy_version, inputs: r.inputs,
    sellerScore: r.seller_score, sellerGrade: r.seller_grade, scoreBreakdown: r.score_breakdown, ruleLimitPiastres: r.rule_limit_piastres,
    hardStops: r.hard_stops, flags: r.flags, recommendation: r.recommendation, decision: opt(r.decision),
    proposedLimitPiastres: opt(r.proposed_limit_piastres), officerNote: opt(r.officer_note), approvalId: opt(r.approval_id),
    createdBy: r.created_by, createdAt: iso(r.created_at), decidedAt: r.decided_at ? iso(r.decided_at) : undefined,
  });
  creditReviews = {
    get: async (id: Id) => { const [r] = await this.q('SELECT * FROM credit_reviews WHERE id = $1', [id]); return r && this.toReview(r); },
    bySme: async (smeId: Id) => (await this.q('SELECT * FROM credit_reviews WHERE sme_id = $1 ORDER BY created_at DESC', [smeId])).map(this.toReview),
    all: async () => (await this.q('SELECT * FROM credit_reviews ORDER BY created_at')).map(this.toReview),
    put: async (c: CreditReview) => {
      await this.q(`INSERT INTO credit_reviews (id, sme_id, kind, status, policy_version, inputs, seller_score, seller_grade, score_breakdown,
          rule_limit_piastres, hard_stops, flags, recommendation, decision, proposed_limit_piastres, officer_note, approval_id,
          created_by, created_at, decided_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
        ON CONFLICT (id) DO UPDATE SET status=$4, decision=$14, proposed_limit_piastres=$15, officer_note=$16, approval_id=$17, decided_at=$20`,
      [c.id, c.smeId, c.kind, c.status, c.policyVersion, JSON.stringify(c.inputs), c.sellerScore, c.sellerGrade, JSON.stringify(c.scoreBreakdown),
        c.ruleLimitPiastres, JSON.stringify(c.hardStops), JSON.stringify(c.flags), c.recommendation, c.decision ?? null,
        c.proposedLimitPiastres ?? null, c.officerNote ?? null, c.approvalId ?? null, c.createdBy, c.createdAt, c.decidedAt ?? null]);
      return c;
    },
  };
  bureauReports = {
    put: async (b: BureauReport) => {
      await this.q(`INSERT INTO bureau_reports (id, subject_type, subject_id, tax_no, provider, provider_ref, score, band, summary, pulled_by, pulled_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [b.id, b.subjectType, b.subjectId, b.taxNo, b.provider, b.providerRef, b.score ?? null, b.band ?? null, JSON.stringify(b.summary), b.pulledBy, b.pulledAt]);
      return b;
    },
    latest: async (t: BureauReport['subjectType'], id: Id): Promise<BureauReport | undefined> => {
      const [r] = await this.q('SELECT * FROM bureau_reports WHERE subject_type = $1 AND subject_id = $2 ORDER BY pulled_at DESC LIMIT 1', [t, id]);
      return r && { id: r.id, subjectType: r.subject_type, subjectId: r.subject_id, taxNo: r.tax_no, provider: r.provider, providerRef: r.provider_ref,
        score: opt(r.score), band: opt(r.band), summary: r.summary, pulledBy: r.pulled_by, pulledAt: iso(r.pulled_at) };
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
