-- The Postgres twin of ../0036_local_storage.sql: where a page's localStorage is saved, NULL for each viewer's own area
-- or 'shared' for the artifact's shared collections. Code from before 0036 runs unchanged on this schema, and the code
-- that uses the column checks for it first.
ALTER TABLE artifacts ADD COLUMN state_local_storage TEXT CHECK (state_local_storage IN ('shared'));
