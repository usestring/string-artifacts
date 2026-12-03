-- Review requests: a change that waits for a person to approve it before a page reaches more people. Widening
-- a page's visibility, sharing it outside its organization, or publishing where a key or a folder asks for
-- review makes one; a person with share permission approves or rejects it, and approving makes the change as
-- it was asked, as whoever asked it.
-- Code from before 0023 runs unchanged on this schema: the table is new, the column is nullable, and that code
-- reads neither. The code that uses them checks for review_requests first, so it deploys first and this runs
-- after; until then nothing waits for review, the review tools answer not enabled yet, and keys and folders
-- offer no review settings.

-- payload is the call approving replays, with the files of a publish that waits; reasons names the settings
-- that asked for review; bytes counts the files it holds of its own, which count against its organization's
-- storage while it waits; key_id is the key the call came with, which never decides it.
CREATE TABLE review_requests (
  id              TEXT PRIMARY KEY,
  change          TEXT NOT NULL CHECK (change IN ('publish', 'visibility', 'share')),
  resource_type   TEXT NOT NULL CHECK (resource_type IN ('artifact', 'project', 'org')),
  resource_id     TEXT NOT NULL,
  organization_id TEXT,
  project_id      TEXT,
  version         INTEGER,
  title           TEXT NOT NULL,
  payload         TEXT NOT NULL CHECK (json_valid(payload)),
  reasons         TEXT NOT NULL CHECK (json_valid(reasons)),
  bytes           INTEGER NOT NULL DEFAULT 0,
  requested_by    TEXT NOT NULL REFERENCES principals (id),
  actor_id        TEXT NOT NULL REFERENCES principals (id),
  key_id          TEXT REFERENCES api_keys (id),
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'superseded')),
  note            TEXT,
  decided_by      TEXT REFERENCES principals (id),
  decided_at      TEXT,
  created_at      TEXT NOT NULL
);
CREATE INDEX review_requests_by_resource ON review_requests (resource_type, resource_id, status);
CREATE INDEX review_requests_by_requester ON review_requests (requested_by, status);
CREATE INDEX review_requests_by_organization ON review_requests (organization_id, status, created_at);
CREATE INDEX review_requests_by_project ON review_requests (project_id, status);

-- What a folder asks a person to review, as a JSON list of public, org, outside and publish; null asks nothing of
-- its own. Every folder inside it asks the same.
ALTER TABLE projects ADD COLUMN review TEXT CHECK (review IS NULL OR json_valid(review));
