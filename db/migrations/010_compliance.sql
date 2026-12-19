-- Step 11: compliance. AML/CFT (risk ratings, EDD, screening, transaction monitoring, cases and STRs),
-- complaints, regulatory reports with maker-checker, and data protection (Law 151/2020: consents,
-- data subject requests, breach register; FRA Decree 141 outsourcing register).
-- Every table has the same shape: indexed columns for lookups and the record itself as JSON.

CREATE TABLE aml_profiles (
  id          UUID PRIMARY KEY,
  ref         TEXT UNIQUE,
  sme_id      UUID REFERENCES smes(id),
  subject     TEXT,
  status      TEXT NOT NULL,
  due_at      TIMESTAMPTZ,
  data        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX aml_profiles_status ON aml_profiles (status);
CREATE INDEX aml_profiles_sme ON aml_profiles (sme_id) WHERE sme_id IS NOT NULL;
CREATE INDEX aml_profiles_subject ON aml_profiles (subject) WHERE subject IS NOT NULL;

CREATE TABLE aml_alerts (
  id          UUID PRIMARY KEY,
  ref         TEXT UNIQUE,
  sme_id      UUID REFERENCES smes(id),
  subject     TEXT,
  status      TEXT NOT NULL,
  due_at      TIMESTAMPTZ,
  data        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  dedupe_key TEXT NOT NULL UNIQUE
);
CREATE INDEX aml_alerts_status ON aml_alerts (status);
CREATE INDEX aml_alerts_sme ON aml_alerts (sme_id) WHERE sme_id IS NOT NULL;
CREATE INDEX aml_alerts_subject ON aml_alerts (subject) WHERE subject IS NOT NULL;

CREATE TABLE aml_cases (
  id          UUID PRIMARY KEY,
  ref         TEXT UNIQUE,
  sme_id      UUID REFERENCES smes(id),
  subject     TEXT,
  status      TEXT NOT NULL,
  due_at      TIMESTAMPTZ,
  data        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX aml_cases_status ON aml_cases (status);
CREATE INDEX aml_cases_sme ON aml_cases (sme_id) WHERE sme_id IS NOT NULL;
CREATE INDEX aml_cases_subject ON aml_cases (subject) WHERE subject IS NOT NULL;

CREATE TABLE complaints (
  id          UUID PRIMARY KEY,
  ref         TEXT UNIQUE,
  sme_id      UUID REFERENCES smes(id),
  subject     TEXT,
  status      TEXT NOT NULL,
  due_at      TIMESTAMPTZ,
  data        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX complaints_status ON complaints (status);
CREATE INDEX complaints_sme ON complaints (sme_id) WHERE sme_id IS NOT NULL;
CREATE INDEX complaints_subject ON complaints (subject) WHERE subject IS NOT NULL;

CREATE TABLE regulatory_reports (
  id          UUID PRIMARY KEY,
  ref         TEXT UNIQUE,
  sme_id      UUID REFERENCES smes(id),
  subject     TEXT,
  status      TEXT NOT NULL,
  due_at      TIMESTAMPTZ,
  data        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX regulatory_reports_status ON regulatory_reports (status);
CREATE INDEX regulatory_reports_sme ON regulatory_reports (sme_id) WHERE sme_id IS NOT NULL;
CREATE INDEX regulatory_reports_subject ON regulatory_reports (subject) WHERE subject IS NOT NULL;

CREATE TABLE consents (
  id          UUID PRIMARY KEY,
  ref         TEXT UNIQUE,
  sme_id      UUID REFERENCES smes(id),
  subject     TEXT,
  status      TEXT NOT NULL,
  due_at      TIMESTAMPTZ,
  data        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX consents_status ON consents (status);
CREATE INDEX consents_sme ON consents (sme_id) WHERE sme_id IS NOT NULL;
CREATE INDEX consents_subject ON consents (subject) WHERE subject IS NOT NULL;

CREATE TABLE data_requests (
  id          UUID PRIMARY KEY,
  ref         TEXT UNIQUE,
  sme_id      UUID REFERENCES smes(id),
  subject     TEXT,
  status      TEXT NOT NULL,
  due_at      TIMESTAMPTZ,
  data        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX data_requests_status ON data_requests (status);
CREATE INDEX data_requests_sme ON data_requests (sme_id) WHERE sme_id IS NOT NULL;
CREATE INDEX data_requests_subject ON data_requests (subject) WHERE subject IS NOT NULL;

CREATE TABLE data_breaches (
  id          UUID PRIMARY KEY,
  ref         TEXT UNIQUE,
  sme_id      UUID REFERENCES smes(id),
  subject     TEXT,
  status      TEXT NOT NULL,
  due_at      TIMESTAMPTZ,
  data        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX data_breaches_status ON data_breaches (status);
CREATE INDEX data_breaches_sme ON data_breaches (sme_id) WHERE sme_id IS NOT NULL;
CREATE INDEX data_breaches_subject ON data_breaches (subject) WHERE subject IS NOT NULL;

CREATE TABLE outsourcing_vendors (
  id          UUID PRIMARY KEY,
  ref         TEXT UNIQUE,
  sme_id      UUID REFERENCES smes(id),
  subject     TEXT,
  status      TEXT NOT NULL,
  due_at      TIMESTAMPTZ,
  data        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX outsourcing_vendors_status ON outsourcing_vendors (status);
CREATE INDEX outsourcing_vendors_sme ON outsourcing_vendors (sme_id) WHERE sme_id IS NOT NULL;
CREATE INDEX outsourcing_vendors_subject ON outsourcing_vendors (subject) WHERE subject IS NOT NULL;

-- An approved regulatory report is frozen: what was approved is what is submitted.
CREATE OR REPLACE FUNCTION regulatory_report_frozen() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Regulatory reports are never deleted'; END IF;
  IF OLD.status IN ('approved','submitted') AND (NEW.data->'data' IS DISTINCT FROM OLD.data->'data' OR NEW.data->>'hash' IS DISTINCT FROM OLD.data->>'hash') THEN
    RAISE EXCEPTION 'An approved report cannot be changed';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER regulatory_report_frozen BEFORE UPDATE OR DELETE ON regulatory_reports FOR EACH ROW EXECUTE FUNCTION regulatory_report_frozen();

-- Consents are a history: rows are added, never changed.
CREATE OR REPLACE FUNCTION consents_append_only() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'Consents are append-only: record a new consent or withdrawal'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER consents_append_only BEFORE UPDATE OR DELETE ON consents FOR EACH ROW EXECUTE FUNCTION consents_append_only();
