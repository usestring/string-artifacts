-- The Postgres twin of ../0022_knowledge_base.sql: which artifacts are knowledge entries, the advisory claims on
-- them, and how an import finds the entries waiting on what replaced them. Code from before 0022 runs unchanged on
-- this schema, and the code that uses it checks for knowledge_entries first.
CREATE TABLE knowledge_entries (
  artifact_id      TEXT PRIMARY KEY REFERENCES artifacts (id),
  format           TEXT NOT NULL CHECK (format IN ('markdown', 'json')),
  verified_at      TEXT,
  verified_by      TEXT REFERENCES principals (id),
  verified_version INTEGER,
  superseded_by    TEXT REFERENCES artifacts (id),
  superseded_at    TEXT
);

CREATE TABLE knowledge_leases (
  artifact_id TEXT PRIMARY KEY REFERENCES artifacts (id),
  holder_id   TEXT NOT NULL REFERENCES principals (id),
  key_id      TEXT REFERENCES api_keys (id),
  session_id  TEXT NOT NULL DEFAULT '',
  note        TEXT,
  claimed_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);

CREATE INDEX import_items_waiting ON import_items (import_id, parent) WHERE kind = 'artifact';
