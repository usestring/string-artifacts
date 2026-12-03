-- The Postgres twin of ../0008_abuse.sql: takedowns, abuse reports, quotas and the rate limits kept in
-- the database. Code from before it runs unchanged on this schema, and the code that uses it checks first.
-- quota_bytes and updated_at are bigint where SQLite's integers are 64-bit already: a quota passes 2 GB and
-- updated_at is milliseconds since the epoch. level is a double, as SQLite's REAL is.
ALTER TABLE artifacts ADD COLUMN taken_down_at TEXT;
ALTER TABLE artifacts ADD COLUMN takedown_reason TEXT;

CREATE TABLE abuse_reports (
  id             TEXT PRIMARY KEY,
  artifact_id    TEXT NOT NULL REFERENCES artifacts (id),
  reason         TEXT NOT NULL,
  reporter_email TEXT,
  ip_hash        TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  handled_at     TEXT,
  handled_by     TEXT REFERENCES principals (id),
  outcome        TEXT CHECK (outcome IN ('taken_down', 'dismissed'))
);
CREATE INDEX abuse_reports_open ON abuse_reports (handled_at, created_at DESC);
CREATE INDEX abuse_reports_by_artifact ON abuse_reports (artifact_id);

CREATE TABLE organization_settings (
  organization_id TEXT PRIMARY KEY,
  quota_bytes     BIGINT CHECK (quota_bytes >= 0),
  quota_artifacts INTEGER CHECK (quota_artifacts >= 0),
  updated_by      TEXT NOT NULL REFERENCES principals (id),
  updated_at      TEXT NOT NULL
);

ALTER TABLE api_keys ADD COLUMN quota_publishes_per_day INTEGER CHECK (quota_publishes_per_day >= 0);

CREATE TABLE rate_limits (
  bucket     TEXT PRIMARY KEY,
  level      DOUBLE PRECISION NOT NULL,
  updated_at BIGINT NOT NULL
);
