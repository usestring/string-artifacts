-- Where a page's localStorage is saved: NULL for each viewer's own area (scope private), or 'shared' for the artifact's
-- shared collections. Code from before 0036 runs unchanged on this schema: the column is nullable and that code never
-- reads it. The code that uses it checks for the column first, so until a person applies this every page's localStorage
-- is its viewers' own and update_artifact_settings answers 503, not enabled yet, for state.local_storage shared.
ALTER TABLE artifacts ADD COLUMN state_local_storage TEXT CHECK (state_local_storage IN ('shared'));
