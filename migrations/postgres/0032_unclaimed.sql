-- The Postgres twin of ../0032_unclaimed.sql: pages an agent published with no key, until a person claims them or
-- the purge job removes them, and the reports made on them. Code from before 0032 runs unchanged on this schema,
-- and the code that uses them checks for unclaimed_pages first.
-- json_valid is SQLite's; here the cast refuses text that is not JSON.
CREATE TABLE unclaimed_pages (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  blob_prefix  TEXT NOT NULL,
  files        TEXT NOT NULL CHECK (files::jsonb IS NOT NULL),
  bytes        INTEGER NOT NULL,
  provenance   TEXT CHECK (provenance IS NULL OR provenance::jsonb IS NOT NULL),
  preview_hash TEXT NOT NULL UNIQUE,
  claim_hash   TEXT NOT NULL UNIQUE,
  ip_hash      TEXT NOT NULL,
  state        TEXT NOT NULL DEFAULT 'unclaimed' CHECK (state IN ('unclaimed', 'claimed', 'removed')),
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  claimed_by   TEXT REFERENCES principals (id),
  claimed_at   TEXT,
  removed_by   TEXT REFERENCES principals (id),
  purge_claim  TEXT,
  purged_at    TEXT
);
CREATE INDEX unclaimed_pages_by_address ON unclaimed_pages (ip_hash, state, expires_at);
CREATE INDEX unclaimed_pages_due ON unclaimed_pages (purged_at, state, expires_at);

CREATE TABLE unclaimed_reports (
  id             TEXT PRIMARY KEY,
  page_id        TEXT NOT NULL REFERENCES unclaimed_pages (id),
  reason         TEXT NOT NULL,
  reporter_email TEXT,
  ip_hash        TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  handled_at     TEXT,
  handled_by     TEXT REFERENCES principals (id),
  outcome        TEXT CHECK (outcome IN ('removed', 'dismissed', 'claimed', 'expired'))
);
CREATE INDEX unclaimed_reports_open ON unclaimed_reports (handled_at, created_at DESC);
CREATE INDEX unclaimed_reports_by_page ON unclaimed_reports (page_id);
