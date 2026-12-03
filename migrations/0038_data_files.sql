-- Data files: what an agent replaces on a page without publishing a new version, such as a dashboard's
-- data/latest.json. Code from before 0038 runs unchanged on this schema: the table is new and that code never reads
-- it. The code that uses it checks for the artifact_data table first, so until a person applies this the data file
-- tools answer 503, not enabled yet, and every page serves its version's files alone.

-- One data file of an artifact, at a path under data/ that the content host serves in place of the version's file
-- there. Its bytes are the blob blob_key names, under the artifact's own prefix, so the purge removes them with its
-- versions'; each write stores a new blob, which a reader that has the old row may still open. version counts its
-- writes and its deletes from 1, so a write can refuse to overwrite one made meanwhile. A delete keeps the row, with
-- deleted_at set and no blob, so a file written at that path again goes on from its version and never matches a
-- version of the one deleted.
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
