-- The Postgres twin of ../0013_share_links.sql: share links, and how a public artifact opens for someone with
-- no role on it. Code from before it runs unchanged on this schema, and the code that uses links checks for
-- share_links first.
CREATE TABLE share_links (
  id             TEXT PRIMARY KEY,
  artifact_id    TEXT NOT NULL REFERENCES artifacts (id),
  token_hash     TEXT NOT NULL UNIQUE,
  expires_at     TEXT,
  password_hash  TEXT,
  created_by     TEXT NOT NULL REFERENCES principals (id),
  created_at     TEXT NOT NULL,
  revoked_at     TEXT,
  last_used_at   TEXT,
  uses           INTEGER NOT NULL DEFAULT 0,
  failures       INTEGER NOT NULL DEFAULT 0,
  failures_since TEXT
);
CREATE UNIQUE INDEX share_links_unrevoked ON share_links (artifact_id) WHERE revoked_at IS NULL;
CREATE INDEX share_links_by_artifact ON share_links (artifact_id, created_at DESC);

ALTER TABLE artifacts ADD COLUMN public_mode TEXT NOT NULL DEFAULT 'id' CHECK (public_mode IN ('id', 'link'));
