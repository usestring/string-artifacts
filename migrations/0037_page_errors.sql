-- Page errors: what an artifact's page threw, or failed to load, as people viewed it, for its editors and their
-- agents to read with list_page_errors. One row per distinct error of a version (fingerprint), counted, at most 100
-- an artifact; rows unseen for 30 days are deleted, and so are an artifact's when it is purged. Nothing here names
-- the viewer. Code from before 0037 runs unchanged on this schema: the table is new, and it reads none of it. The
-- code that uses it checks for page_errors first, so it deploys first and this runs after; until then pages report
-- nothing and list_page_errors answers that it is not enabled yet.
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
