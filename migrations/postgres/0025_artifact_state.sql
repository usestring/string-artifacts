-- The Postgres twin of ../0025_artifact_state.sql: each artifact's saved state, and who besides its editors reads
-- and writes it. Code from before 0025 runs unchanged on this schema, and the code that uses saved state checks for
-- the artifact_state table first. A cast to jsonb checks the data where SQLite has json_valid.
CREATE TABLE artifact_state (
  artifact_id TEXT NOT NULL REFERENCES artifacts (id),
  owner_id    TEXT NOT NULL DEFAULT '',
  collection  TEXT NOT NULL,
  doc_id      TEXT NOT NULL,
  data        TEXT NOT NULL CHECK ((data::jsonb) IS NOT NULL),
  bytes       INTEGER NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  created_by  TEXT NOT NULL REFERENCES principals (id),
  created_at  TEXT NOT NULL,
  updated_by  TEXT NOT NULL REFERENCES principals (id),
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (artifact_id, owner_id, collection, doc_id)
);

ALTER TABLE artifacts ADD COLUMN state_read TEXT CHECK (state_read IN ('editors', 'org', 'viewers'));
ALTER TABLE artifacts ADD COLUMN state_write TEXT CHECK (state_write IN ('editors', 'org', 'viewers'));
