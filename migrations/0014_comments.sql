-- Comments. Code from before 0014 runs unchanged on this schema: the tables are new, the columns are
-- nullable, and that code never reads them. The code that uses them checks for the comments table
-- first, so until a person applies this the comment tools answer 503, not enabled yet, the viewer
-- page's panel says so, every summary's open_comments is 0, and no comments_mode can be set.

-- A thread is a comment with no parent_id; its replies point at it. version is the one the comment was
-- made on. anchor holds W3C Web Annotation selectors (src/browser/anchor.ts), at most 1 KB of JSON.
-- internal threads are seen only by members of the artifact's organization, and a reply copies its
-- thread's flag; external records that the author was outside that organization when they wrote it.
-- A thread is resolved on its first comment.
CREATE TABLE comments (
  id          TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts (id),
  version     INTEGER NOT NULL,
  parent_id   TEXT REFERENCES comments (id),
  author_id   TEXT NOT NULL REFERENCES principals (id),
  body        TEXT NOT NULL,
  anchor      TEXT CHECK (anchor IS NULL OR json_valid(anchor)),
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

-- Whom a comment's body names as @email.
CREATE TABLE comment_mentions (
  comment_id   TEXT NOT NULL REFERENCES comments (id),
  principal_id TEXT NOT NULL REFERENCES principals (id),
  PRIMARY KEY (comment_id, principal_id)
);
CREATE INDEX comment_mentions_by_principal ON comment_mentions (principal_id);

-- Who may comment besides those with the commenter role. NULL takes the project's, then the
-- organization's default.
ALTER TABLE artifacts ADD COLUMN comments_mode TEXT CHECK (comments_mode IN ('off', 'org', 'shared', 'link'));
ALTER TABLE projects ADD COLUMN comments_mode TEXT CHECK (comments_mode IN ('off', 'org', 'shared', 'link'));
