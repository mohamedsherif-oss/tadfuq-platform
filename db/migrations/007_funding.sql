-- Build step 8: funding lines from partner banks, borrowing base and covenants,
-- concentration limits (buyer group, sector), the leverage cap, and the Partner
-- Bank Portal.

-- Buyers: sector and group, for concentration limits.
ALTER TABLE counterparties ADD COLUMN sector TEXT;
ALTER TABLE counterparties ADD COLUMN group_name TEXT;

CREATE TABLE partner_banks (
  id          UUID PRIMARY KEY,
  name        TEXT NOT NULL,
  code        TEXT NOT NULL UNIQUE,                    -- e.g. CBE bank code
  created_by  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL
);

-- A credit line a bank gives Tadfuq to fund advances.
CREATE TABLE funding_lines (
  id                    UUID PRIMARY KEY,
  bank_id               UUID NOT NULL REFERENCES partner_banks(id),
  name                  TEXT NOT NULL,
  limit_piastres        BIGINT NOT NULL CHECK (limit_piastres > 0),
  cost_bps              INTEGER NOT NULL,                -- annual cost of funds
  advance_rate_bps      INTEGER NOT NULL,                -- share of eligible receivables the bank funds (borrowing base)
  eligibility           JSONB NOT NULL,                  -- grades, max tenor, max days past due, excluded sectors
  covenants             JSONB NOT NULL,                  -- max PAR30, max single-buyer share, max leverage
  starts_on             DATE NOT NULL,
  matures_on            DATE NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('active','held_by_bank','covenant_breach','closed')),
  hold_reason           TEXT,
  priority              INTEGER NOT NULL DEFAULT 100,    -- lower draws first
  created_at            TIMESTAMPTZ NOT NULL
);

-- Which line funds each advance (set when the payout batch is approved).
ALTER TABLE factoring_requests ADD COLUMN funding_line_id UUID REFERENCES funding_lines(id);
-- Share of the advance the bank funds (the rest is Tadfuq's own money), e.g. 9000 = 90%.
ALTER TABLE factoring_requests ADD COLUMN funding_share_bps INTEGER CHECK (funding_share_bps BETWEEN 0 AND 10000);
CREATE INDEX factoring_requests_line_idx ON factoring_requests (funding_line_id) WHERE funding_line_id IS NOT NULL;

-- Daily covenant and borrowing-base checks, kept for the bank.
CREATE TABLE line_checks (
  id          UUID PRIMARY KEY,
  line_id     UUID NOT NULL REFERENCES funding_lines(id),
  checked_on  DATE NOT NULL,
  metrics     JSONB NOT NULL,
  breaches    JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL,
  UNIQUE (line_id, checked_on)
);

-- People at a partner bank who use the Partner Bank Portal.
CREATE TABLE bank_users (
  id          UUID PRIMARY KEY,
  bank_id     UUID NOT NULL REFERENCES partner_banks(id),
  subject     TEXT,
  phone       TEXT NOT NULL,
  full_name   TEXT NOT NULL,
  email       TEXT,
  role        TEXT NOT NULL CHECK (role IN ('bank_admin','bank_viewer')),
  status      TEXT NOT NULL CHECK (status IN ('invited','active','removed')),
  invited_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX bank_users_member_idx ON bank_users (bank_id, phone) WHERE status <> 'removed';
CREATE INDEX bank_users_subject_idx ON bank_users (subject) WHERE subject IS NOT NULL;
CREATE INDEX bank_users_phone_idx ON bank_users (phone) WHERE status = 'invited';
