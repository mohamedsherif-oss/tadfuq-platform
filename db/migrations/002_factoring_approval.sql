-- Maker-checker on factoring payouts: the SME accepts (maker), a Tadfuq analyst
-- approves or declines (checker) before the contract is booked and paid out.
-- A request with status 'accepted' is waiting in the Ops Console.
ALTER TABLE factoring_requests
  ADD COLUMN accepted_by      TEXT,
  ADD COLUMN accepted_at      TIMESTAMPTZ,
  ADD COLUMN decided_by       TEXT,
  ADD COLUMN decided_at       TIMESTAMPTZ,
  ADD COLUMN decision_note    TEXT,
  ADD COLUMN disbursement_ref TEXT,                    -- partner bank transfer reference
  ADD COLUMN disbursed_on     DATE,
  ADD CONSTRAINT factoring_maker_checker CHECK (decided_by IS NULL OR decided_by <> accepted_by);

-- Supplier finance: when the SME repays Tadfuq (drives the cash-flow forecast).
ALTER TABLE supplier_payments ADD COLUMN repayment_date DATE;
