-- Tadfuq core schema (PostgreSQL 15+)
-- Money is stored in piastres (1 EGP = 100 piastres) as BIGINT to avoid rounding errors.
-- All customer data must stay in Egypt (FRA Decree 139 of 2023): deploy this database
-- only on Egypt-hosted infrastructure.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- SMEs (Tadfuq's customers) -------------------------------------------------
CREATE TABLE smes (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_name            TEXT NOT NULL,
  tax_registration_no   TEXT NOT NULL UNIQUE,          -- ETA taxpayer ID (9 digits)
  commercial_registry_no TEXT,
  eta_onboarded_on      DATE,                          -- first month on ETA e-invoicing
  iscore_score          INTEGER,                       -- latest iScore SME score, if pulled
  kyc_status            TEXT NOT NULL DEFAULT 'pending'
                        CHECK (kyc_status IN ('pending','verified','rejected')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Counterparties: the SME's buyers (debtors) and suppliers (creditors) --------
CREATE TABLE counterparties (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tax_registration_no TEXT NOT NULL UNIQUE,
  legal_name          TEXT NOT NULL,
  iscore_band         TEXT CHECK (iscore_band IN ('A','B','C','D','E')),
  blocked             BOOLEAN NOT NULL DEFAULT false,
  default_payment_terms_days INTEGER NOT NULL DEFAULT 60,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- E-invoices pulled from the ETA ----------------------------------------------
CREATE TABLE invoices (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sme_id              UUID NOT NULL REFERENCES smes(id),
  eta_uuid            TEXT NOT NULL UNIQUE,            -- ETA document UUID
  internal_id         TEXT,
  doc_type            TEXT NOT NULL CHECK (doc_type IN ('I','C','D')),  -- invoice / credit / debit note
  eta_status          TEXT NOT NULL,                   -- Valid, Invalid, Cancelled, Rejected
  direction           TEXT NOT NULL CHECK (direction IN ('receivable','payable')),
  counterparty_id     UUID NOT NULL REFERENCES counterparties(id),
  issued_at           TIMESTAMPTZ NOT NULL,
  due_date            DATE NOT NULL,
  due_date_source     TEXT NOT NULL CHECK (due_date_source IN ('eta_payment_terms','buyer_default_terms','manual')),
  total_piastres      BIGINT NOT NULL CHECK (total_piastres >= 0),
  references_uuid     TEXT,                            -- for credit/debit notes: the invoice they adjust
  paid_at             DATE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX invoices_sme_idx ON invoices (sme_id, direction, due_date);

-- Credit assessments (every decision is stored for audit and model training) --
CREATE TABLE credit_assessments (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id       UUID NOT NULL REFERENCES invoices(id),
  engine_version   TEXT NOT NULL,
  eligible         BOOLEAN NOT NULL,
  reasons          JSONB NOT NULL,                     -- failed rules, human-readable
  notes            JSONB NOT NULL DEFAULT '[]'::jsonb, -- context for the credit officer
  buyer_score      INTEGER,
  seller_score     INTEGER,
  grade            TEXT,
  advance_rate_bps INTEGER,
  annual_rate_bps  INTEGER,
  net_amount_piastres BIGINT NOT NULL,
  advance_piastres BIGINT NOT NULL DEFAULT 0,
  discount_piastres BIGINT NOT NULL DEFAULT 0,
  fee_piastres     BIGINT NOT NULL DEFAULT 0,
  tenor_days       INTEGER NOT NULL,
  inputs           JSONB NOT NULL,                     -- snapshot of inputs, for explainability
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Factoring requests and contracts ---------------------------------------------
CREATE TABLE factoring_requests (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sme_id              UUID NOT NULL REFERENCES smes(id),
  kind                TEXT NOT NULL CHECK (kind IN ('factoring','supplier_finance')),
  status              TEXT NOT NULL CHECK (status IN ('offered','accepted','disbursed','settled','declined','expired','cancelled')),
  advance_piastres    BIGINT NOT NULL,
  discount_piastres   BIGINT NOT NULL,
  fee_piastres        BIGINT NOT NULL,
  offer_expires_at    TIMESTAMPTZ NOT NULL,
  registry_freeze_ref TEXT,                            -- FRA digital factoring registry reference
  loan_core_ref       TEXT,                            -- contract id in the licensed loan-management core
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE factoring_request_invoices (
  request_id  UUID NOT NULL REFERENCES factoring_requests(id),
  invoice_id  UUID NOT NULL REFERENCES invoices(id),
  assessment_id UUID NOT NULL REFERENCES credit_assessments(id),
  PRIMARY KEY (request_id, invoice_id)
);

-- Suppliers and supplier payments ---------------------------------------------------
CREATE TABLE sme_suppliers (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sme_id           UUID NOT NULL REFERENCES smes(id),
  counterparty_id  UUID NOT NULL REFERENCES counterparties(id),
  iban             TEXT NOT NULL,
  account_name     TEXT NOT NULL,
  verification     TEXT NOT NULL CHECK (verification IN ('pending','verified','failed')),
  screening        TEXT NOT NULL CHECK (screening IN ('pending','clear','hit')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (sme_id, counterparty_id)
);
CREATE TABLE supplier_payments (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sme_id             UUID NOT NULL REFERENCES smes(id),
  supplier_id        UUID NOT NULL REFERENCES sme_suppliers(id),
  mode               TEXT NOT NULL CHECK (mode IN ('own_funds','supplier_finance')),
  amount_piastres    BIGINT NOT NULL CHECK (amount_piastres > 0),
  scheduled_for      DATE NOT NULL,
  eta_invoice_uuid   TEXT,
  status             TEXT NOT NULL CHECK (status IN ('pending_approval','approved','submitted','paid','failed','cancelled')),
  approvals_required INTEGER NOT NULL,
  provider_ref       TEXT,                             -- bank / PSP transfer reference
  financing_request_id UUID REFERENCES factoring_requests(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE supplier_payment_approvals (
  payment_id  UUID NOT NULL REFERENCES supplier_payments(id),
  approver_id TEXT NOT NULL,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (payment_id, approver_id)
);

-- Append-only audit log (FRA Decree 139: digital records must be traceable) ---------
CREATE TABLE audit_log (
  id          BIGSERIAL PRIMARY KEY,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  entity      TEXT NOT NULL,
  entity_id   TEXT NOT NULL,
  details     JSONB NOT NULL DEFAULT '{}'::jsonb
);
REVOKE UPDATE, DELETE ON audit_log FROM PUBLIC;
