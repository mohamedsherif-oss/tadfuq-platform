-- Build step 6: factoring core. Signed agreements, payout batches (two people),
-- a ledger per advance (late interest, dilution, repayments, rebates, write-off,
-- recoveries), the collection account's bank lines and their matching, and
-- credit insurance cover.

ALTER TABLE factoring_requests DROP CONSTRAINT factoring_requests_status_check;
ALTER TABLE factoring_requests ADD CONSTRAINT factoring_requests_status_check
  CHECK (status IN ('offered','accepted','in_batch','disbursed','settled','defaulted','written_off','declined','expired','cancelled'));
ALTER TABLE factoring_requests ADD COLUMN reference TEXT;                 -- TQ-XXXXXXXX, quoted on every repayment
UPDATE factoring_requests SET reference = 'TQ-' || upper(substr(replace(id::text, '-', ''), 1, 8)) WHERE reference IS NULL;
ALTER TABLE factoring_requests ALTER COLUMN reference SET NOT NULL;
CREATE UNIQUE INDEX factoring_requests_reference_idx ON factoring_requests (reference);
ALTER TABLE factoring_requests ADD COLUMN due_date DATE;
ALTER TABLE factoring_requests ADD COLUMN agreement JSONB;                -- hash, signature ref, signer, time
ALTER TABLE factoring_requests ADD COLUMN batch_id UUID;
ALTER TABLE factoring_requests ADD COLUMN insurance JSONB;                -- policy ref, premium, claim
ALTER TABLE factoring_requests ADD COLUMN notice_due BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE factoring_requests ADD COLUMN accelerated_at TIMESTAMPTZ;
ALTER TABLE factoring_requests ADD COLUMN defaulted_at TIMESTAMPTZ;
ALTER TABLE factoring_requests ADD COLUMN closed_at TIMESTAMPTZ;

-- Every money event on an advance. Balances are sums of this table, never stored.
CREATE TABLE request_ledger (
  id           UUID PRIMARY KEY,
  request_id   UUID NOT NULL REFERENCES factoring_requests(id),
  kind         TEXT NOT NULL CHECK (kind IN ('advance','late_interest','dilution','repayment_interest','repayment_principal',
                                             'rebate','write_off','recovery')),
  amount_piastres BIGINT NOT NULL CHECK (amount_piastres > 0),
  value_date   DATE NOT NULL,
  ref          TEXT,                                                       -- bank line, credit note, approval
  note         TEXT,
  created_by   TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX request_ledger_request_idx ON request_ledger (request_id, value_date);
-- Late interest is accrued once per advance per day.
CREATE UNIQUE INDEX request_ledger_interest_day_idx ON request_ledger (request_id, value_date) WHERE kind = 'late_interest';
CREATE UNIQUE INDEX request_ledger_dilution_idx ON request_ledger (request_id, ref) WHERE kind = 'dilution';

-- Payout batches: prepared by one person, approved by another, then sent to the bank.
CREATE TABLE payout_batches (
  id            UUID PRIMARY KEY,
  status        TEXT NOT NULL CHECK (status IN ('prepared','approved','sent','rejected')),
  items         JSONB NOT NULL,          -- [{kind: advance|rebate, requestId, smeId, iban, amount}]
  total_piastres BIGINT NOT NULL,
  approval_id   UUID,
  prepared_by   TEXT NOT NULL,
  prepared_at   TIMESTAMPTZ NOT NULL,
  sent_at       TIMESTAMPTZ
);

-- Lines on Tadfuq's collection account, and what each was matched to.
CREATE TABLE bank_transactions (
  id            UUID PRIMARY KEY,
  account       TEXT NOT NULL,
  bank_ref      TEXT NOT NULL,
  value_date    DATE NOT NULL,
  amount_piastres BIGINT NOT NULL CHECK (amount_piastres > 0),
  narrative     TEXT NOT NULL,
  payer_name    TEXT,
  status        TEXT NOT NULL CHECK (status IN ('unmatched','matched','pending_approval','refund_due','ignored')),
  matched_request_id UUID REFERENCES factoring_requests(id),
  match_method  TEXT CHECK (match_method IN ('reference','invoice','manual')),
  imported_by   TEXT NOT NULL,
  imported_at   TIMESTAMPTZ NOT NULL,
  UNIQUE (account, bank_ref)
);
CREATE INDEX bank_transactions_status_idx ON bank_transactions (status);
CREATE INDEX bank_transactions_request_idx ON bank_transactions (matched_request_id) WHERE matched_request_id IS NOT NULL;
