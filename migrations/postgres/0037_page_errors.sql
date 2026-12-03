-- The Postgres twin of ../0037_page_errors.sql: what an artifact's page threw or failed to load as people viewed
-- it, one counted row per distinct error. Code from before 0037 runs unchanged on this schema, and the code that
-- uses it checks for page_errors first.
CREATE TABLE page_errors (
  artifact_id TEXT    NOT NULL REFERENCES artifacts (id),
  fingerprint TEXT    NOT NULL,
  version     INTEGER NOT NULL,
  kind        TEXT    NOT NULL CHECK (kind IN ('error', 'unhandledrejection', 'resource')),
  message     TEXT    NOT NULL,
  source      TEXT,
  line        INTEGER,
  col         INTEGER,
  count       INTEGER NOT NULL,
  first_at    TEXT    NOT NULL,
  last_at     TEXT    NOT NULL,
  PRIMARY KEY (artifact_id, fingerprint)
);
CREATE INDEX page_errors_by_last_at ON page_errors (last_at);
