-- The Postgres twin of ../0006_restored_from.sql: which version a restore brought back. Code from before
-- 0006 runs unchanged on this schema, and restoring checks for the column first.
ALTER TABLE versions ADD COLUMN restored_from INTEGER;
