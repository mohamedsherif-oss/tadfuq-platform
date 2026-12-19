-- Step 10: accounting. Daily summarised journals to Odoo, sub-ledger ↔ GL reconciliation,
-- and Tadfuq's own fee tax invoices (issued in Odoo, submitted to the ETA by its Egyptian module).

-- One row per journal sent (or to be sent) to the general ledger. A day's journal is the
-- difference between the sub-ledger balances on that day and everything journaled before,
-- so late or back-dated events are picked up by the next journal and nothing is posted twice.
CREATE TABLE gl_journals (
  id              UUID PRIMARY KEY,
  ref             TEXT NOT NULL UNIQUE,              -- TQ-GL-YYYY-MM-DD-N, also the Odoo move ref
  journal_date    DATE NOT NULL,
  lines           JSONB NOT NULL,                    -- [{account, analytic, label, debit, credit}] in piastres
  total_piastres  BIGINT NOT NULL CHECK (total_piastres > 0),
  lines_hash      TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending','posted','failed')),
  move_id         TEXT,
  error           TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  created_by      TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  posted_at       TIMESTAMPTZ
);
CREATE INDEX gl_journals_date ON gl_journals (journal_date);

-- A posted journal never changes: corrections go in a later journal.
CREATE OR REPLACE FUNCTION gl_journal_frozen() RETURNS trigger AS $$
BEGIN
  IF OLD.status = 'posted' THEN RAISE EXCEPTION 'A posted journal cannot be changed'; END IF;
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Journals are never deleted'; END IF;
  IF NEW.lines IS DISTINCT FROM OLD.lines OR NEW.lines_hash IS DISTINCT FROM OLD.lines_hash THEN
    RAISE EXCEPTION 'Journal lines cannot be changed';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER gl_journal_frozen BEFORE UPDATE OR DELETE ON gl_journals FOR EACH ROW EXECUTE FUNCTION gl_journal_frozen();

CREATE TABLE gl_reconciliations (
  id                 UUID PRIMARY KEY,
  as_of              DATE NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('ok','differences')),
  accounts           JSONB NOT NULL,                  -- [{account, name, subledger, gl, difference}]
  loan_core          JSONB NOT NULL,                  -- [{reference, contractId, subledger, loanCore, difference}]
  unposted_journals  INTEGER NOT NULL,
  run_by             TEXT NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX gl_reconciliations_as_of ON gl_reconciliations (as_of DESC, created_at DESC);

CREATE TABLE fee_invoices (
  id                 UUID PRIMARY KEY,
  request_id         UUID NOT NULL UNIQUE REFERENCES factoring_requests(id),
  sme_id             UUID NOT NULL REFERENCES smes(id),
  ref                TEXT NOT NULL UNIQUE,            -- FEE-TQ-XXXXXXXX
  issue_date         DATE NOT NULL,
  net_piastres       BIGINT NOT NULL,
  tax_piastres       BIGINT NOT NULL,
  total_piastres     BIGINT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('pending','issued','failed')),
  odoo_invoice_id    TEXT,
  number             TEXT,
  eta_uuid           TEXT,
  eta_status         TEXT CHECK (eta_status IN ('pending','valid','invalid','rejected')),
  error              TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX fee_invoices_sme ON fee_invoices (sme_id, issue_date DESC);
