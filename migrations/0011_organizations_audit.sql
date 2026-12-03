-- Organizations with members of their own, and the audit columns of the event log. Code from before
-- 0011 runs unchanged on this schema: it never reads the two new tables, and every column added to
-- events is nullable or has a default, so its inserts still work. The code that uses them checks for
-- organization_members and events.request_id first, so it deploys first and this runs after; until
-- then events keep their shape, a sign-in records no membership and /org says organizations are not
-- enabled yet.

-- settings holds what an organization changed from the instance's defaults: members_publish
-- (MEMBERS_PUBLISH), trash_days (TRASH_DAYS), analytics_days (90) and comments_default (org).
CREATE TABLE organizations (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  settings   TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(settings)),
  created_at TEXT NOT NULL
);

-- A person is a live member of the organization they act in, and of no other. invited_by is the admin
-- who invited them, NULL for a membership a sign-in made. removed_at is set when an admin removes them;
-- a sign-in never brings that membership back, only a new invite does.
CREATE TABLE organization_members (
  organization_id TEXT NOT NULL REFERENCES organizations (id),
  principal_id    TEXT NOT NULL REFERENCES principals (id),
  role            TEXT NOT NULL CHECK (role IN ('member', 'admin')),
  invited_by      TEXT REFERENCES principals (id),
  created_at      TEXT NOT NULL,
  removed_at      TEXT,
  PRIMARY KEY (organization_id, principal_id)
);
CREATE INDEX organization_members_by_principal ON organization_members (principal_id);

-- What the audit log filters on and shows: the organization and project an event is about, whether it
-- was refused and why, the key, the kind of actor and an agent's sponsor, who it was done to, and where
-- the call came from. client_name is the caller's own X-Client-Name, unverified.
ALTER TABLE events ADD COLUMN organization_id TEXT;
ALTER TABLE events ADD COLUMN project_id TEXT;
ALTER TABLE events ADD COLUMN result TEXT NOT NULL DEFAULT 'ok';
ALTER TABLE events ADD COLUMN deny_reason TEXT;
ALTER TABLE events ADD COLUMN key_id TEXT;
ALTER TABLE events ADD COLUMN actor_kind TEXT;
ALTER TABLE events ADD COLUMN sponsor_id TEXT;
ALTER TABLE events ADD COLUMN client_name TEXT;
ALTER TABLE events ADD COLUMN ip TEXT;
ALTER TABLE events ADD COLUMN user_agent TEXT;
ALTER TABLE events ADD COLUMN request_id TEXT;
ALTER TABLE events ADD COLUMN target_principal_id TEXT;
CREATE INDEX events_by_organization ON events (organization_id, id DESC);

-- Events from before 0011 get what they recorded, by the rule src/events.ts follows for new ones: the
-- organization and project they are about, refusals with their reason, the key from their detail and
-- the actor's kind. An artifact's event takes the organization its last create, publish or visibility
-- change before it recorded, so a page that moved keeps its history where it happened; one from before
-- organizations were recorded takes the artifact's. Where a call came from was never recorded and stays
-- NULL.
UPDATE events SET
  organization_id = COALESCE(
    json_extract(detail, '$.organization_id'),
    CASE WHEN json_extract(detail, '$.resource_type') = 'org' THEN json_extract(detail, '$.resource_id') END,
    (SELECT json_extract(p.detail, '$.organization_id') FROM events p
     WHERE p.artifact_id = events.artifact_id AND p.id < events.id AND json_extract(p.detail, '$.organization_id') IS NOT NULL
     ORDER BY p.id DESC LIMIT 1),
    (SELECT a.organization_id FROM artifacts a WHERE a.id = events.artifact_id),
    (SELECT p.organization_id FROM projects p WHERE p.id = COALESCE(
      json_extract(events.detail, '$.project_id'),
      CASE WHEN json_extract(events.detail, '$.resource_type') = 'project' THEN json_extract(events.detail, '$.resource_id') END)),
    (SELECT g.organization_id FROM principals g WHERE g.id = json_extract(events.detail, '$.agent_id') AND g.kind = 'agent')),
  project_id = COALESCE(
    json_extract(detail, '$.project_id'),
    CASE WHEN json_extract(detail, '$.resource_type') = 'project' THEN json_extract(detail, '$.resource_id') END,
    (SELECT a.project_id FROM artifacts a WHERE a.id = events.artifact_id)),
  result = CASE WHEN json_extract(detail, '$.result') = 'denied' THEN 'denied' ELSE 'ok' END,
  deny_reason = json_extract(detail, '$.deny_reason'),
  key_id = json_extract(detail, '$.key_id'),
  actor_kind = (SELECT kind FROM principals WHERE id = events.actor_id),
  target_principal_id = COALESCE(json_extract(detail, '$.principal_id'), json_extract(detail, '$.agent_id'));

-- Every organization the database already names gets a row, named by its id until a sign-in brings
-- its name. D1 allows five terms in a compound SELECT, so the sources are two groups.
INSERT INTO organizations (id, name, created_at)
SELECT organization_id, organization_id, MIN(at) FROM (
  SELECT * FROM (
    SELECT organization_id, created_at AS at FROM principals WHERE organization_id IS NOT NULL
    UNION ALL SELECT organization_id, created_at FROM artifacts WHERE organization_id IS NOT NULL
  ) people_and_pages
  UNION ALL SELECT * FROM (
    SELECT organization_id, created_at AS at FROM projects
    UNION ALL SELECT organization_id, updated_at FROM organization_settings
    UNION ALL SELECT resource_id, created_at FROM grants WHERE resource_type = 'org'
  ) folders_settings_and_grants
) known GROUP BY organization_id;

-- Every person with an organization is a member of it, and admins become their organization's admins at
-- their next sign-in. Agents are never members, and services act in the instance's organization without one.
INSERT INTO organization_members (organization_id, principal_id, role, created_at)
SELECT organization_id, id, 'member', created_at
FROM principals WHERE kind = 'user' AND organization_id IS NOT NULL;
