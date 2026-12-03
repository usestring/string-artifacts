-- Link limits: a share link can carry a label, which makes it a recipient's link, and a use limit, max_uses, 1 for
-- single use; and a public artifact can hold several live links at once. Its public link, the one public_url shows,
-- has no label, and share_links_public keeps that one to a single unrevoked row as share_links_unrevoked kept every
-- link. The code that uses the columns checks for share_links.max_uses first, so it deploys first and this runs
-- after; until then each artifact has one link, and labels and use limits answer that they are not enabled yet.
-- Code from before this migration runs unchanged on it until someone makes a recipient's link: it joins every
-- unrevoked link of an artifact, so roll it back only once those are revoked.
ALTER TABLE share_links ADD COLUMN label TEXT;
ALTER TABLE share_links ADD COLUMN max_uses INTEGER CHECK (max_uses IS NULL OR max_uses >= 1);
DROP INDEX share_links_unrevoked;
CREATE UNIQUE INDEX share_links_public ON share_links (artifact_id) WHERE revoked_at IS NULL AND label IS NULL;
