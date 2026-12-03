-- The Postgres twin of ../0002_organizations.sql. Code written for 0001 runs unchanged on this schema:
-- both columns are nullable, and it never reads them.

-- The organization from the person's last sign-in.
ALTER TABLE principals ADD COLUMN organization_id TEXT;

-- The owner's organization when the artifact was last published or had its visibility changed.
-- An org artifact opens to that organization's members, and only they see it listed.
ALTER TABLE artifacts ADD COLUMN organization_id TEXT;
CREATE INDEX artifacts_by_organization ON artifacts (organization_id, visibility, updated_at DESC);
