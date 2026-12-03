-- Abuse controls for public artifacts. Code from before this migration runs unchanged on it: the
-- columns are nullable and the tables are new. The code that uses them checks for them first, so
-- until a person applies this, takedowns, abuse reports, quotas and the rate limits kept in the
-- database are off; the secret scan, noindex and Cloudflare's rate-limit bindings need none of it.

-- An admin's takedown. While taken_down_at is set the page and every file of it answer 451.
ALTER TABLE artifacts ADD COLUMN taken_down_at TEXT;
ALTER TABLE artifacts ADD COLUMN takedown_reason TEXT;

-- Reports from the "Report abuse" link. Reporting needs no sign-in, so a reporter is known only by
-- the email they chose to leave and a keyed hash of their address.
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

-- An organization's quotas. A missing row or a NULL takes the configured default.
CREATE TABLE organization_settings (
  organization_id TEXT PRIMARY KEY,
  quota_bytes     INTEGER CHECK (quota_bytes >= 0),
  quota_artifacts INTEGER CHECK (quota_artifacts >= 0),
  updated_by      TEXT NOT NULL REFERENCES principals (id),
  updated_at      TEXT NOT NULL
);

-- A key's daily publish quota; NULL takes the configured default.
ALTER TABLE api_keys ADD COLUMN quota_publishes_per_day INTEGER CHECK (quota_publishes_per_day >= 0);

-- Leaky buckets, for the daily publish quota and for the rate limits of a runtime without
-- Cloudflare's bindings. level is the calls in the bucket as of updated_at (milliseconds since the
-- epoch); it leaks at the limit per period, and a call that would take it past the limit is
-- refused. A row that has leaked empty means the same as no row.
CREATE TABLE rate_limits (
  bucket     TEXT PRIMARY KEY,
  level      REAL NOT NULL,
  updated_at INTEGER NOT NULL
);
