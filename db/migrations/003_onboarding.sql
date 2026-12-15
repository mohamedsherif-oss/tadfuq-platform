-- Build step 4: onboarding. Application status, team members with a role per
-- company, KYC documents, owners and controllers (all shareholders, must total
-- 100%), the signatory's identity check, and payout-account test transfers.

-- SMEs: application life cycle and what the ETA link found -------------------------
ALTER TABLE smes ADD COLUMN status TEXT NOT NULL DEFAULT 'draft'
  CHECK (status IN ('draft','in_review','active','declined','suspended'));
UPDATE smes SET status = 'active';                       -- rows from before onboarding existed
ALTER TABLE smes ADD COLUMN sector TEXT;
ALTER TABLE smes ADD COLUMN registered_address TEXT;
ALTER TABLE smes ADD COLUMN eta_turnover_12m_piastres BIGINT;
ALTER TABLE smes ADD COLUMN eta_months_history INTEGER;
ALTER TABLE smes ADD COLUMN eta_invoice_count_12m INTEGER;
ALTER TABLE smes ADD COLUMN proposed_limit_piastres BIGINT;
ALTER TABLE smes ADD COLUMN submitted_at TIMESTAMPTZ;
ALTER TABLE smes ADD COLUMN decision_note TEXT;
ALTER TABLE smes ADD COLUMN payout_bank TEXT;
ALTER TABLE smes ADD COLUMN payout_account_holder TEXT;

-- Users of a company, each with a role in that company. An invitation has a phone
-- and no subject until the person signs up or signs in with that phone.
CREATE TABLE company_users (
  id          UUID PRIMARY KEY,
  sme_id      UUID NOT NULL REFERENCES smes(id),
  subject     TEXT,                                     -- Keycloak user id
  phone       TEXT NOT NULL,                            -- E.164
  full_name   TEXT NOT NULL,
  email       TEXT,
  role        TEXT NOT NULL CHECK (role IN ('owner','signatory','finance_manager','viewer')),
  status      TEXT NOT NULL CHECK (status IN ('invited','active','removed')),
  invited_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX company_users_member_idx ON company_users (sme_id, phone) WHERE status <> 'removed';
CREATE INDEX company_users_subject_idx ON company_users (subject) WHERE subject IS NOT NULL;
CREATE INDEX company_users_phone_idx ON company_users (phone) WHERE status = 'invited';

-- KYC documents. The file itself is encrypted in document storage (Egypt-hosted).
CREATE TABLE sme_documents (
  id            UUID PRIMARY KEY,
  sme_id        UUID NOT NULL REFERENCES smes(id),
  doc_type      TEXT NOT NULL CHECK (doc_type IN ('commercial_register','tax_card','signatory_national_id','bank_letter','other')),
  file_name     TEXT NOT NULL,
  content_type  TEXT NOT NULL CHECK (content_type IN ('application/pdf','image/jpeg','image/png')),
  size_bytes    INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  sha256        TEXT NOT NULL,
  storage_key   TEXT NOT NULL,
  issued_on     DATE,
  uploaded_by   TEXT NOT NULL,
  uploaded_at   TIMESTAMPTZ NOT NULL,
  superseded    BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX sme_documents_sme_idx ON sme_documents (sme_id, doc_type);

-- Owners and controllers (beneficial ownership). ID numbers are encrypted; only
-- the last four digits are readable.
CREATE TABLE sme_owners (
  id             UUID PRIMARY KEY,
  sme_id         UUID NOT NULL REFERENCES smes(id),
  full_name      TEXT NOT NULL,
  nationality    TEXT NOT NULL,                         -- ISO 3166 alpha-2
  id_type        TEXT NOT NULL CHECK (id_type IN ('national_id','passport')),
  id_number_enc  TEXT NOT NULL,
  id_last4       TEXT NOT NULL,
  date_of_birth  DATE NOT NULL,
  share_bps      INTEGER NOT NULL CHECK (share_bps BETWEEN 0 AND 10000),
  roles          TEXT[] NOT NULL,                       -- shareholder, director, manager, signatory
  pep            BOOLEAN NOT NULL,
  review_status  TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending','verified','rejected')),
  created_at     TIMESTAMPTZ NOT NULL
);
CREATE INDEX sme_owners_sme_idx ON sme_owners (sme_id);

-- The signatory's eKYC check (national ID + selfie, FRA-registered provider).
CREATE TABLE identity_checks (
  id                UUID PRIMARY KEY,
  sme_id            UUID NOT NULL REFERENCES smes(id),
  subject           TEXT NOT NULL,
  full_name         TEXT NOT NULL,
  national_id_last4 TEXT NOT NULL,
  date_of_birth     DATE NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('verified','checking','not_verified')),
  reason            TEXT,
  provider_ref      TEXT,
  created_at        TIMESTAMPTZ NOT NULL
);
CREATE INDEX identity_checks_sme_idx ON identity_checks (sme_id, created_at DESC);

-- Payout-account test transfer (FRA Decision 140): under EGP 1 with an LFV- code.
-- The amount is stored only as a salted hash: staff never see it.
CREATE TABLE payout_verifications (
  id              UUID PRIMARY KEY,
  sme_id          UUID NOT NULL REFERENCES smes(id),
  iban            TEXT NOT NULL,
  code            TEXT NOT NULL UNIQUE,                 -- LFV-XXXXXX, in the transfer description
  amount_hash     TEXT NOT NULL,
  amount_enc      TEXT NOT NULL,                        -- needed once, to send the transfer
  status          TEXT NOT NULL CHECK (status IN ('pending_send','sent','verified','failed','cancelled')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  provider_ref    TEXT,
  sent_at         TIMESTAMPTZ,
  expires_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL
);
CREATE INDEX payout_verifications_sme_idx ON payout_verifications (sme_id, created_at DESC);
CREATE INDEX payout_verifications_pending_idx ON payout_verifications (status) WHERE status = 'pending_send';
