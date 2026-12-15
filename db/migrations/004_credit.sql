-- Build step 5: credit engine v2. Company credit reviews (initial and annual)
-- with I-Score and bank statements, a facility per SME (limit, grade, review
-- date), cached bureau reports, and route-aware pricing inputs.

-- Bank statements become a document type; CSV exports can be analysed.
ALTER TABLE sme_documents DROP CONSTRAINT sme_documents_doc_type_check;
ALTER TABLE sme_documents ADD CONSTRAINT sme_documents_doc_type_check
  CHECK (doc_type IN ('commercial_register','tax_card','signatory_national_id','bank_letter','bank_statement','other'));
ALTER TABLE sme_documents DROP CONSTRAINT sme_documents_content_type_check;
ALTER TABLE sme_documents ADD CONSTRAINT sme_documents_content_type_check
  CHECK (content_type IN ('application/pdf','image/jpeg','image/png','text/csv'));

-- The SME's financing facility, set only by an approved credit review.
ALTER TABLE smes ADD COLUMN facility_status TEXT NOT NULL DEFAULT 'none'
  CHECK (facility_status IN ('none','active','suspended','expired'));
ALTER TABLE smes ADD COLUMN credit_limit_piastres BIGINT;
ALTER TABLE smes ADD COLUMN seller_score INTEGER;
ALTER TABLE smes ADD COLUMN seller_grade TEXT CHECK (seller_grade IN ('A','B','C','D'));
ALTER TABLE smes ADD COLUMN facility_approved_at TIMESTAMPTZ;
ALTER TABLE smes ADD COLUMN facility_review_due_on DATE;
ALTER TABLE smes ADD COLUMN facility_review_id UUID;
-- The demo company from before reviews existed keeps financing, with a review due.
UPDATE smes SET facility_status = 'active', credit_limit_piastres = 500000000, facility_review_due_on = current_date + 365
  WHERE status = 'active';

-- Buyers: when their bureau band was last refreshed.
ALTER TABLE counterparties ADD COLUMN iscore_checked_at TIMESTAMPTZ;

-- Every bureau report pulled, kept as evidence for the credit file.
CREATE TABLE bureau_reports (
  id            UUID PRIMARY KEY,
  subject_type  TEXT NOT NULL CHECK (subject_type IN ('sme','buyer')),
  subject_id    UUID NOT NULL,
  tax_no        TEXT NOT NULL,
  provider      TEXT NOT NULL,
  provider_ref  TEXT NOT NULL,
  score         INTEGER,
  band          TEXT CHECK (band IN ('A','B','C','D','E')),
  summary       JSONB NOT NULL,
  pulled_by     TEXT NOT NULL,
  pulled_at     TIMESTAMPTZ NOT NULL
);
CREATE INDEX bureau_reports_subject_idx ON bureau_reports (subject_type, subject_id, pulled_at DESC);

-- Company credit reviews. The officer proposes, the head of credit decides (approvals table).
CREATE TABLE credit_reviews (
  id                   UUID PRIMARY KEY,
  sme_id               UUID NOT NULL REFERENCES smes(id),
  kind                 TEXT NOT NULL CHECK (kind IN ('initial','annual','ad_hoc')),
  status               TEXT NOT NULL CHECK (status IN ('draft','proposed','approved','rejected','superseded')),
  policy_version       TEXT NOT NULL,
  inputs               JSONB NOT NULL,          -- ETA, bureau and bank figures used
  seller_score         INTEGER NOT NULL,
  seller_grade         TEXT NOT NULL CHECK (seller_grade IN ('A','B','C','D')),
  score_breakdown      JSONB NOT NULL,
  rule_limit_piastres  BIGINT NOT NULL,
  hard_stops           JSONB NOT NULL,          -- reasons that force a decline
  flags                JSONB NOT NULL,          -- points for the officer to look at
  recommendation       TEXT NOT NULL CHECK (recommendation IN ('approve','decline')),
  decision             TEXT CHECK (decision IN ('approve','decline')),
  proposed_limit_piastres BIGINT,
  officer_note         TEXT,
  approval_id          UUID,
  created_by           TEXT NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL,
  decided_at           TIMESTAMPTZ
);
CREATE INDEX credit_reviews_sme_idx ON credit_reviews (sme_id, created_at DESC);
