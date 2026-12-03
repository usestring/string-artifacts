-- Which version a restore brought back. A restore publishes the next version pointing at an earlier
-- version's files (its blob_prefix and manifest), so no bytes are copied; this records which one.
-- Code from before 0006 runs unchanged on this schema, and restoring checks for the column first:
-- until a person applies this migration, a restore still works and records nothing here.
ALTER TABLE versions ADD COLUMN restored_from INTEGER;
