-- Per-key restrictions, as JSON: { tools, read_only, max_visibility, projects }. tools lists the tools a key
-- may call, max_visibility caps how visible a page it publishes or changes may be, and projects limits a
-- personal key to those projects and what is inside them; null means no such limit. scope = 'read' stays the
-- stored form of read_only, so older code and every key made before this keep meaning what they did.
-- Code from before 0010 runs unchanged on this schema: the column is nullable and that code never reads it.
-- The code that writes it checks for it first, so until a person applies this, keys carry no restrictions
-- beyond their scope and the key forms offer none.
ALTER TABLE api_keys ADD COLUMN restrictions TEXT CHECK (restrictions IS NULL OR json_valid(restrictions));
