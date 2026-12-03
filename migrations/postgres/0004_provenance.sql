-- The Postgres twin of ../0004_provenance.sql. surface is how a version reached the service, which the
-- service records; provenance is what the publisher declared, as JSON text. Code from before 0004 runs
-- unchanged on this schema, and the code that writes these columns checks for them first.
ALTER TABLE versions ADD COLUMN surface TEXT CHECK (surface IN ('browser', 'rest', 'mcp'));
-- json_valid is SQLite's; here the cast refuses text that is not JSON.
ALTER TABLE versions ADD COLUMN provenance TEXT CHECK (provenance IS NULL OR provenance::jsonb IS NOT NULL);
