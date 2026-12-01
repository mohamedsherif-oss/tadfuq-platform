-- Portal users and e-KYC sessions (SME Portal onboarding).
-- Identity moves to Keycloak in production; this table then keeps only the link
-- between the Keycloak subject and the company.

CREATE TABLE users (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name        TEXT NOT NULL,
  mobile           TEXT NOT NULL UNIQUE,              -- E.164, +20...
  email            TEXT NOT NULL UNIQUE,
  password_hash    TEXT NOT NULL,                     -- scrypt "salt:hash"; dropped once on Keycloak
  mobile_verified  BOOLEAN NOT NULL DEFAULT false,
  sme_id           UUID REFERENCES smes(id),
  role             TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One e-KYC attempt for the legal representative. ID and selfie images stay with
-- the licensed e-KYC provider; only their SHA-256 hashes are kept here.
CREATE TABLE kyc_sessions (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sme_id           UUID NOT NULL REFERENCES smes(id),
  user_id          UUID REFERENCES users(id),
  provider         TEXT NOT NULL,
  provider_ref     TEXT NOT NULL,
  national_id_no   TEXT NOT NULL,                     -- encrypt at rest (pgcrypto) in production
  status           TEXT NOT NULL CHECK (status IN ('started','verified','rejected')),
  documents        JSONB NOT NULL DEFAULT '[]',       -- [{side, sha256, bytes, at}]
  result           JSONB,                             -- checks, extracted data, reasons
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX kyc_sessions_sme_idx ON kyc_sessions (sme_id, created_at DESC);

ALTER TABLE smes ADD COLUMN payout_iban TEXT;
