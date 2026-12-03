-- The Postgres twin of ../0011_organizations_audit.sql: organizations, their members, and the audit
-- columns of the event log, with the same data steps. Code from before 0011 runs unchanged on this
-- schema, and the code that uses them checks for organization_members and events.request_id first.
CREATE TABLE organizations (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  settings   TEXT NOT NULL DEFAULT '{}' CHECK (settings::json IS NOT NULL),
  created_at TEXT NOT NULL
);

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

UPDATE events e SET
  organization_id = COALESCE(
    parsed.d ->> 'organization_id',
    CASE WHEN parsed.d ->> 'resource_type' = 'org' THEN parsed.d ->> 'resource_id' END,
    (SELECT p.detail::json ->> 'organization_id' FROM events p
     WHERE p.artifact_id = e.artifact_id AND p.id < e.id AND p.detail::json ->> 'organization_id' IS NOT NULL
     ORDER BY p.id DESC LIMIT 1),
    (SELECT a.organization_id FROM artifacts a WHERE a.id = e.artifact_id),
    (SELECT p.organization_id FROM projects p WHERE p.id = COALESCE(
      parsed.d ->> 'project_id',
      CASE WHEN parsed.d ->> 'resource_type' = 'project' THEN parsed.d ->> 'resource_id' END)),
    (SELECT g.organization_id FROM principals g WHERE g.id = parsed.d ->> 'agent_id' AND g.kind = 'agent')),
  project_id = COALESCE(
    parsed.d ->> 'project_id',
    CASE WHEN parsed.d ->> 'resource_type' = 'project' THEN parsed.d ->> 'resource_id' END,
    (SELECT a.project_id FROM artifacts a WHERE a.id = e.artifact_id)),
  result = CASE WHEN parsed.d ->> 'result' = 'denied' THEN 'denied' ELSE 'ok' END,
  deny_reason = parsed.d ->> 'deny_reason',
  key_id = parsed.d ->> 'key_id',
  actor_kind = (SELECT kind FROM principals WHERE id = e.actor_id),
  target_principal_id = COALESCE(parsed.d ->> 'principal_id', parsed.d ->> 'agent_id')
FROM (SELECT id, detail::json AS d FROM events) parsed
WHERE parsed.id = e.id;

INSERT INTO organizations (id, name, created_at)
SELECT organization_id, organization_id, MIN(at) FROM (
  SELECT organization_id, created_at AS at FROM principals WHERE organization_id IS NOT NULL
  UNION ALL SELECT organization_id, created_at FROM artifacts WHERE organization_id IS NOT NULL
  UNION ALL SELECT organization_id, created_at FROM projects
  UNION ALL SELECT organization_id, updated_at FROM organization_settings
  UNION ALL SELECT resource_id, created_at FROM grants WHERE resource_type = 'org'
) known GROUP BY organization_id;

INSERT INTO organization_members (organization_id, principal_id, role, created_at)
SELECT organization_id, id, 'member', created_at
FROM principals WHERE kind = 'user' AND organization_id IS NOT NULL;
