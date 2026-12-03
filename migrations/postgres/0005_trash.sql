-- The Postgres twin of ../0005_trash.sql. Deleting an artifact keeps its files until purge_after, when the
-- scheduled purge job removes them and records purged_at. Code from before 0005 runs unchanged on this
-- schema, and the trash code checks for these columns first.
ALTER TABLE artifacts ADD COLUMN purge_after TEXT;
ALTER TABLE artifacts ADD COLUMN purged_at TEXT;
CREATE INDEX artifacts_to_purge ON artifacts (purge_after) WHERE deleted_at IS NOT NULL AND purged_at IS NULL;

-- The account scheduled jobs act as, so their events have an actor. /admin does not list it, and no
-- key can be issued for it.
INSERT INTO principals (id, kind, email, name, created_at)
VALUES ('svc_system', 'service', NULL, 'system', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));

-- Deleted by the trash code before this migration: the files are still there, and the latest delete
-- event holds the purge date. The service writes every detail as JSON, so the cast needs no json_valid.
UPDATE artifacts SET purge_after = (
  SELECT e.detail::jsonb ->> 'purge_after' FROM events e
  WHERE e.artifact_id = artifacts.id AND e.action = 'artifact.delete'
  ORDER BY e.id DESC LIMIT 1
)
WHERE deleted_at IS NOT NULL;

-- Deleted before the trash existed: the files were removed at the time.
UPDATE artifacts SET purge_after = deleted_at, purged_at = deleted_at
WHERE deleted_at IS NOT NULL AND purge_after IS NULL;
