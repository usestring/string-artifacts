-- The Postgres twin of ../0014_comments.sql: comments, their mentions, and who may comment on an
-- artifact or a project. Code from before 0014 runs unchanged on this schema, and the code that uses
-- comments checks for the comments table first. A cast to jsonb checks the anchor where SQLite has
-- json_valid.
CREATE TABLE comments (
  id          TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts (id),
  version     INTEGER NOT NULL,
  parent_id   TEXT REFERENCES comments (id),
  author_id   TEXT NOT NULL REFERENCES principals (id),
  body        TEXT NOT NULL,
  anchor      TEXT CHECK (anchor IS NULL OR (anchor::jsonb) IS NOT NULL),
  internal    INTEGER NOT NULL DEFAULT 0,
  external    INTEGER NOT NULL DEFAULT 0,
  resolved_at TEXT,
  resolved_by TEXT REFERENCES principals (id),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  deleted_at  TEXT
);
CREATE INDEX comments_by_artifact ON comments (artifact_id, id);
CREATE INDEX comments_by_parent ON comments (parent_id) WHERE parent_id IS NOT NULL;

CREATE TABLE comment_mentions (
  comment_id   TEXT NOT NULL REFERENCES comments (id),
  principal_id TEXT NOT NULL REFERENCES principals (id),
  PRIMARY KEY (comment_id, principal_id)
);
CREATE INDEX comment_mentions_by_principal ON comment_mentions (principal_id);

ALTER TABLE artifacts ADD COLUMN comments_mode TEXT CHECK (comments_mode IN ('off', 'org', 'shared', 'link'));
ALTER TABLE projects ADD COLUMN comments_mode TEXT CHECK (comments_mode IN ('off', 'org', 'shared', 'link'));
