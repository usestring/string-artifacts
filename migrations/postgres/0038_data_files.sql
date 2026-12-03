-- The Postgres twin of ../0038_data_files.sql: each artifact's data files, which an agent replaces without publishing
-- a new version. Code from before 0038 runs unchanged on this schema, and the code that uses data files checks for the
-- artifact_data table first.
CREATE TABLE artifact_data (
  artifact_id  TEXT NOT NULL REFERENCES artifacts (id),
  path         TEXT NOT NULL,
  blob_key     TEXT NOT NULL,
  content_type TEXT NOT NULL,
  bytes        INTEGER NOT NULL,
  sha256       TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 1,
  created_by   TEXT NOT NULL REFERENCES principals (id),
  created_at   TEXT NOT NULL,
  updated_by   TEXT NOT NULL REFERENCES principals (id),
  updated_at   TEXT NOT NULL,
  deleted_at   TEXT,
  PRIMARY KEY (artifact_id, path)
);
