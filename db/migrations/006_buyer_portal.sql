-- Build step 7: Buyer Portal (collection route 1) and notices of assignment.

-- Buyer contact details (needed to notify an unregistered buyer) and the buyer's
-- signed Buyer Portal terms.
ALTER TABLE counterparties ADD COLUMN contact_name TEXT;
ALTER TABLE counterparties ADD COLUMN contact_phone TEXT;
ALTER TABLE counterparties ADD COLUMN contact_email TEXT;
ALTER TABLE counterparties ADD COLUMN registered_address TEXT;
ALTER TABLE counterparties ADD COLUMN buyer_terms JSONB;            -- hash, signature ref, signer, time, version
ALTER TABLE counterparties DROP CONSTRAINT counterparties_buyer_portal_status_check;
ALTER TABLE counterparties ADD CONSTRAINT counterparties_buyer_portal_status_check
  CHECK (buyer_portal_status IN ('not_registered','invited','pending_verification','registered','suspended'));

-- People who use the Buyer Portal for a buyer, with their role there.
CREATE TABLE buyer_users (
  id               UUID PRIMARY KEY,
  counterparty_id  UUID NOT NULL REFERENCES counterparties(id),
  subject          TEXT,
  phone            TEXT NOT NULL,
  full_name        TEXT NOT NULL,
  email            TEXT,
  role             TEXT NOT NULL CHECK (role IN ('buyer_admin','buyer_approver','buyer_viewer')),
  status           TEXT NOT NULL CHECK (status IN ('invited','active','removed')),
  invited_by       TEXT,
  created_at       TIMESTAMPTZ NOT NULL,
  updated_at       TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX buyer_users_member_idx ON buyer_users (counterparty_id, phone) WHERE status <> 'removed';
CREATE INDEX buyer_users_subject_idx ON buyer_users (subject) WHERE subject IS NOT NULL;
CREATE INDEX buyer_users_phone_idx ON buyer_users (phone) WHERE status = 'invited';

-- The buyer's answer on an invoice offered for financing on route 1.
CREATE TABLE invoice_confirmations (
  id               UUID PRIMARY KEY,
  invoice_id       UUID NOT NULL REFERENCES invoices(id),
  counterparty_id  UUID NOT NULL REFERENCES counterparties(id),
  request_id       UUID NOT NULL REFERENCES factoring_requests(id),
  status           TEXT NOT NULL CHECK (status IN ('confirmed','disputed')),
  note             TEXT,
  decided_by       TEXT NOT NULL,
  decided_at       TIMESTAMPTZ NOT NULL,
  UNIQUE (request_id, invoice_id)
);

-- Notices of assignment: telling the buyer to pay Tadfuq.
CREATE TABLE assignment_notices (
  id               UUID PRIMARY KEY,
  request_id       UUID NOT NULL REFERENCES factoring_requests(id),
  counterparty_id  UUID NOT NULL REFERENCES counterparties(id),
  reason           TEXT NOT NULL CHECK (reason IN ('payout','default','acceleration')),
  content          JSONB NOT NULL,
  document_hash    TEXT NOT NULL,
  channels         TEXT[] NOT NULL,                  -- portal, sms, email, courier
  status           TEXT NOT NULL CHECK (status IN ('sent','acknowledged')),
  courier_ref      TEXT,
  sent_at          TIMESTAMPTZ NOT NULL,
  acknowledged_at  TIMESTAMPTZ,
  acknowledged_by  TEXT,
  UNIQUE (request_id, counterparty_id, reason)
);
CREATE INDEX assignment_notices_buyer_idx ON assignment_notices (counterparty_id, sent_at DESC);
