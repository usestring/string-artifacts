-- The Postgres twin of ../0010_key_restrictions.sql: per-key restrictions, as JSON. Code from before 0010 runs
-- unchanged on this schema, and the code that writes the column checks for it first.
-- json_valid is SQLite's; here the cast refuses text that is not JSON.
ALTER TABLE api_keys ADD COLUMN restrictions TEXT CHECK (restrictions IS NULL OR restrictions::jsonb IS NOT NULL);
