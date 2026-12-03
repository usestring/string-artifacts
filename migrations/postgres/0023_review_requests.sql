-- The Postgres twin of ../0023_review_requests.sql: changes that wait for a person's review, and what each folder
-- asks to review. Code from before 0023 runs unchanged on this schema, and the code that uses them checks for
-- review_requests first.
-- json_valid is SQLite's; here the cast refuses text that is not JSON.
CREATE TABLE review_requests (
  id              TEXT PRIMARY KEY,
  change          TEXT NOT NULL CHECK (change IN ('publish', 'visibility', 'share')),
  resource_type   TEXT NOT NULL CHECK (resource_type IN ('artifact', 'project', 'org')),
  resource_id     TEXT NOT NULL,
  organization_id TEXT,
  project_id      TEXT,
  version         INTEGER,
  title           TEXT NOT NULL,
  payload         TEXT NOT NULL CHECK (payload::jsonb IS NOT NULL),
  reasons         TEXT NOT NULL CHECK (reasons::jsonb IS NOT NULL),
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

ALTER TABLE projects ADD COLUMN review TEXT CHECK (review IS NULL OR review::jsonb IS NOT NULL);
