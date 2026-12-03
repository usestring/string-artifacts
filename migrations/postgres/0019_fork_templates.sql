-- The Postgres twin of ../0019_fork_templates.sql: where a fork's files came from, on its first version,
-- and which artifacts are templates. Code from before 0019 runs unchanged on this schema, and the code
-- that uses forks and templates checks for these columns first.
ALTER TABLE versions ADD COLUMN forked_from TEXT;
ALTER TABLE artifacts ADD COLUMN is_template INTEGER NOT NULL DEFAULT 0;
CREATE INDEX artifacts_templates ON artifacts (updated_at DESC, id DESC) WHERE is_template = 1 AND deleted_at IS NULL;
