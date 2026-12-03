-- The Postgres twin of ../0027_link_limits.sql: a label and a use limit on share links, and several live links per
-- artifact, of which only its public link has no label. Code from before it runs unchanged on this schema until
-- someone makes a recipient's link, and the code that uses the columns checks for share_links.max_uses first.
ALTER TABLE share_links ADD COLUMN label TEXT;
ALTER TABLE share_links ADD COLUMN max_uses INTEGER CHECK (max_uses IS NULL OR max_uses >= 1);
DROP INDEX share_links_unrevoked;
CREATE UNIQUE INDEX share_links_public ON share_links (artifact_id) WHERE revoked_at IS NULL AND label IS NULL;
