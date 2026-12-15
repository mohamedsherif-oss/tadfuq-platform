-- Release 0 foundation (15 Dec 2026): what the PostgreSQL store needs, plus
-- maker-checker approvals, sign-in records (FRA Decision 140), a hash-chained
-- audit log, collection routes and an invoice-level loan tape.

-- SMEs: payout account and encrypted ETA credentials ------------------------------
ALTER TABLE smes ADD COLUMN payout_iban TEXT;
ALTER TABLE smes ADD COLUMN eta_credentials_enc TEXT;   -- AES-256-GCM, key from ETA_CRED_KEY

-- Buyers: Buyer Portal registration (collection route 1) ---------------------------
ALTER TABLE counterparties ADD COLUMN buyer_portal_status TEXT NOT NULL DEFAULT 'not_registered'
  CHECK (buyer_portal_status IN ('not_registered','invited','registered','suspended'));
ALTER TABLE counterparties ADD COLUMN buyer_registered_at TIMESTAMPTZ;

-- Factoring requests ----------------------------------------------------------------
ALTER TABLE factoring_requests DROP COLUMN registry_freeze_ref;
ALTER TABLE factoring_requests ADD COLUMN registry_freeze_refs TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE factoring_requests ADD COLUMN disbursement_ref TEXT;
ALTER TABLE factoring_requests ADD COLUMN collection_route TEXT NOT NULL DEFAULT 'undisclosed'
  CHECK (collection_route IN ('buyer_direct','notified','undisclosed'));
ALTER TABLE factoring_request_invoices ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
-- Supplier-finance requests have no per-invoice assessment.
ALTER TABLE factoring_request_invoices ALTER COLUMN assessment_id DROP NOT NULL;
CREATE INDEX factoring_requests_sme_idx ON factoring_requests (sme_id);
CREATE INDEX factoring_requests_status_idx ON factoring_requests (status);
CREATE INDEX factoring_request_invoices_invoice_idx ON factoring_request_invoices (invoice_id);
CREATE INDEX invoices_counterparty_idx ON invoices (counterparty_id);

-- Maker-checker approvals ---------------------------------------------------------------
CREATE TABLE approvals (
  id          UUID PRIMARY KEY,
  kind        TEXT NOT NULL,
  entity      TEXT NOT NULL,
  entity_id   TEXT NOT NULL,
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  status      TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','cancelled')),
  maker_id    TEXT NOT NULL,
  maker_at    TIMESTAMPTZ NOT NULL,
  checker_id  TEXT,
  checker_at  TIMESTAMPTZ,
  reason      TEXT,
  -- The database refuses the same person deciding their own request.
  CONSTRAINT approvals_four_eyes CHECK (checker_id IS NULL OR checker_id <> maker_id)
);
CREATE INDEX approvals_pending_idx ON approvals (status) WHERE status = 'pending';

-- Sign-in records (FRA Decision 140 of 2023) ----------------------------------------------
CREATE TABLE sign_in_events (
  id          BIGSERIAL PRIMARY KEY,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  subject     TEXT NOT NULL,
  realm       TEXT NOT NULL CHECK (realm IN ('customers','staff')),
  method      TEXT NOT NULL,
  factors     TEXT[] NOT NULL,
  outcome     TEXT NOT NULL CHECK (outcome IN ('success','failure','locked')),
  ip          INET,
  user_agent  TEXT,
  location    JSONB
);
CREATE INDEX sign_in_events_subject_idx ON sign_in_events (subject, at DESC);

-- Hash-chained, append-only audit log --------------------------------------------------
ALTER TABLE audit_log ADD COLUMN prev_hash TEXT;
ALTER TABLE audit_log ADD COLUMN hash TEXT;
CREATE OR REPLACE FUNCTION audit_log_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();

-- Invoice-level loan tape: the format banks, rating agencies and a future
-- securitisation ask for. One row per financed invoice.
CREATE VIEW loan_tape AS
SELECT
  fr.id                AS request_id,
  fr.kind,
  fr.status,
  fr.collection_route,
  fr.sme_id,
  s.tax_registration_no AS seller_tax_no,
  i.id                 AS invoice_id,
  i.eta_uuid,
  i.counterparty_id    AS buyer_id,
  c.tax_registration_no AS buyer_tax_no,
  ca.grade,
  ca.buyer_score,
  ca.seller_score,
  ca.advance_rate_bps,
  ca.annual_rate_bps,
  i.total_piastres     AS invoice_piastres,
  ca.net_amount_piastres,
  COALESCE(ca.advance_piastres, fr.advance_piastres)  AS advance_piastres,
  COALESCE(ca.discount_piastres, fr.discount_piastres) AS discount_piastres,
  COALESCE(ca.fee_piastres, fr.fee_piastres)          AS fee_piastres,
  ca.tenor_days,
  i.issued_at::date    AS issue_date,
  fr.created_at::date  AS financed_on,
  i.due_date,
  i.paid_at,
  CASE WHEN i.paid_at IS NOT NULL THEN GREATEST(0, i.paid_at - i.due_date)
       ELSE GREATEST(0, current_date - i.due_date) END AS days_past_due
FROM factoring_requests fr
JOIN factoring_request_invoices fri ON fri.request_id = fr.id
JOIN invoices i ON i.id = fri.invoice_id
JOIN smes s ON s.id = fr.sme_id
JOIN counterparties c ON c.id = i.counterparty_id
LEFT JOIN credit_assessments ca ON ca.id = fri.assessment_id
WHERE fr.status IN ('accepted','disbursed','settled');
