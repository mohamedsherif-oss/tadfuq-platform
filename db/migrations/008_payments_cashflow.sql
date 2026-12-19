-- Step 9: supplier payments (debit mandates, supplier account changes, scheduling and tracking)
-- and the cash-flow forecast in the SME Portal (saved settings, stored forecasts, gap alerts).

-- Suppliers: lifecycle, account changes confirmed by a second company user, screening review.
ALTER TABLE sme_suppliers
  ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','screening_review','blocked','removed')),
  ADD COLUMN pending_change JSONB,            -- {iban, accountName, requestedBy, requestedAt, verification}
  ADD COLUMN screening_review JSONB,          -- {decision, by, at, approvalId}
  ADD COLUMN added_by TEXT,
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
UPDATE sme_suppliers SET status = 'screening_review' WHERE screening = 'hit';

-- Supplier payments: who made it (the maker never approves), cancellation, failure, payment date.
ALTER TABLE supplier_payments
  ADD COLUMN created_by TEXT,
  ADD COLUMN reference TEXT,
  ADD COLUMN mandate_id UUID,
  ADD COLUMN payee_iban TEXT,                  -- the account the payment goes to, fixed at final approval
  ADD COLUMN submitted_at TIMESTAMPTZ,
  ADD COLUMN paid_at DATE,
  ADD COLUMN cancelled_by TEXT,
  ADD COLUMN cancel_reason TEXT,
  ADD COLUMN failure_reason TEXT,
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE supplier_payments DROP CONSTRAINT supplier_payments_status_check;
ALTER TABLE supplier_payments ADD CONSTRAINT supplier_payments_status_check
  CHECK (status IN ('pending_approval','approved','submitted','paid','failed','cancelled'));
CREATE UNIQUE INDEX supplier_payments_reference ON supplier_payments (reference) WHERE reference IS NOT NULL;
CREATE INDEX supplier_payments_status ON supplier_payments (status, scheduled_for);

-- The maker of a payment can never approve it (also checked by the API).
CREATE OR REPLACE FUNCTION supplier_payment_four_eyes() RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM supplier_payments p WHERE p.id = NEW.payment_id AND p.created_by = NEW.approver_id) THEN
    RAISE EXCEPTION 'The person who made a payment cannot approve it';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER supplier_payment_four_eyes BEFORE INSERT ON supplier_payment_approvals
  FOR EACH ROW EXECUTE FUNCTION supplier_payment_four_eyes();

-- Debit mandate: the SME authorises its bank to execute Tadfuq-routed instructions from its own account,
-- up to a daily limit. Signed by an owner or signatory with an e-signature code.
CREATE TABLE payment_mandates (
  id                    UUID PRIMARY KEY,
  sme_id                UUID NOT NULL REFERENCES smes(id),
  iban                  TEXT NOT NULL,
  daily_limit_piastres  BIGINT NOT NULL CHECK (daily_limit_piastres > 0),
  status                TEXT NOT NULL CHECK (status IN ('pending_signature','active','revoked','replaced')),
  document_hash         TEXT NOT NULL,
  sign_session_id       TEXT,
  signature_ref         TEXT,
  signed_by             TEXT,
  signed_at             TIMESTAMPTZ,
  provider_ref          TEXT,
  revoked_by            TEXT,
  revoked_at            TIMESTAMPTZ,
  created_by            TEXT NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX payment_mandates_one_active ON payment_mandates (sme_id) WHERE status = 'active';

-- Cash flow: the SME's saved inputs, each stored forecast, and gap alerts sent.
CREATE TABLE cashflow_settings (
  sme_id                    UUID PRIMARY KEY REFERENCES smes(id),
  opening_balance_piastres  BIGINT NOT NULL,
  balance_as_of             DATE NOT NULL,
  min_buffer_piastres       BIGINT NOT NULL CHECK (min_buffer_piastres >= 0),
  horizon_days              INTEGER NOT NULL CHECK (horizon_days BETWEEN 7 AND 180),
  recurring                 JSONB NOT NULL DEFAULT '[]',
  alerts                    BOOLEAN NOT NULL DEFAULT true,
  updated_by                TEXT NOT NULL,
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE cashflow_forecasts (
  id             UUID PRIMARY KEY,
  sme_id         UUID NOT NULL REFERENCES smes(id),
  as_of          DATE NOT NULL,
  model_version  TEXT NOT NULL,
  request_hash   TEXT NOT NULL,
  result         JSONB NOT NULL,
  requested_by   TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX cashflow_forecasts_sme ON cashflow_forecasts (sme_id, created_at DESC);
CREATE TABLE cashflow_alerts (
  id                  UUID PRIMARY KEY,
  sme_id              UUID NOT NULL REFERENCES smes(id),
  gap_start           DATE NOT NULL,
  shortfall_piastres  BIGINT NOT NULL,
  probability         NUMERIC(5,4) NOT NULL,
  forecast_id         UUID NOT NULL REFERENCES cashflow_forecasts(id),
  sent_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (sme_id, gap_start)
);
