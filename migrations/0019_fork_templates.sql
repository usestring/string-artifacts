-- Forks and templates. A fork copies one version's files into a new artifact, and the copy's first
-- version records where they came from as `<artifact id>@<version>`. is_template marks an artifact
-- that list_templates offers to start from; projects have had it since 0007. Code from before 0019
-- runs unchanged on this schema: both columns are new, one nullable and one with a default, and it
-- reads neither. The code that uses them checks for them first, so it deploys first and this runs
-- after; until then a fork still works and records its source only in its events, and templates
-- answer that they are not enabled yet.
ALTER TABLE versions ADD COLUMN forked_from TEXT;
ALTER TABLE artifacts ADD COLUMN is_template INTEGER NOT NULL DEFAULT 0;
CREATE INDEX artifacts_templates ON artifacts (updated_at DESC, id DESC) WHERE is_template = 1 AND deleted_at IS NULL;
