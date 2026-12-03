-- Agent principals and grants. Code from before 0009 runs unchanged on this schema: principals keeps
-- every column and row, and that code never reads sponsor_id, agent_type or grants. The code that uses
-- them checks for the grants table first, so it deploys first and this runs after; until then nobody
-- holds a grant, no agent can be made, and access is what ownership, visibility and organization give.
-- It also moves the pages filed under someone else's project into General (the last step below).

-- SQLite cannot widen a CHECK, so principals is rebuilt under its own name. Every other table's foreign
-- keys name principals, and enforcement stays on, so it is deferred to the end of the migration: the
-- rows dropped with the old table are back, with the same ids, before the check runs.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE principals_before_0009 AS SELECT * FROM principals;
DROP TABLE principals;

-- An agent is one agent instance (Claude on a laptop, Codex in CI) that a person, its sponsor, made.
-- It holds exactly the grants it is given; disabling the sponsor disables it.
CREATE TABLE principals (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL CHECK (kind IN ('user', 'service', 'agent')),
  email           TEXT UNIQUE,
  name            TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  disabled_at     TEXT,
  organization_id TEXT,
  sponsor_id      TEXT REFERENCES principals (id),
  agent_type      TEXT
);
INSERT INTO principals (id, kind, email, name, created_at, disabled_at, organization_id)
SELECT id, kind, email, name, created_at, disabled_at, organization_id FROM principals_before_0009;
DROP TABLE principals_before_0009;
CREATE INDEX principals_by_sponsor ON principals (sponsor_id) WHERE sponsor_id IS NOT NULL;

-- A role on an organization, a project (and everything inside it) or an artifact. Roles are ordered
-- viewer < commenter < editor < admin. A grant is live until revoked_at, or until expires_at passes;
-- re-sharing revokes the live grant and adds a new one, so a principal holds one live grant per resource.
CREATE TABLE grants (
  id            TEXT PRIMARY KEY,
  principal_id  TEXT NOT NULL REFERENCES principals (id),
  resource_type TEXT NOT NULL CHECK (resource_type IN ('org', 'project', 'artifact')),
  resource_id   TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('viewer', 'commenter', 'editor', 'admin')),
  granted_by    TEXT NOT NULL REFERENCES principals (id),
  created_at    TEXT NOT NULL,
  expires_at    TEXT,
  revoked_at    TEXT
);
CREATE UNIQUE INDEX grants_live ON grants (principal_id, resource_type, resource_id) WHERE revoked_at IS NULL;
CREATE INDEX grants_by_resource ON grants (resource_type, resource_id) WHERE revoked_at IS NULL;

-- Before roles any member could file a page in any project of its organization, and a project never
-- changed who could open what it held. From here on owning a project reaches everything inside it, so
-- a page filed under a project someone else made would open to them. Each such page moves to its
-- organization's General project, which nobody owns, and the system account records the move.
CREATE TABLE refiled_by_0009 AS
WITH RECURSIVE above (artifact_id, owner_id, project_id) AS (
  SELECT id, owner_id, project_id FROM artifacts WHERE project_id IS NOT NULL
  UNION ALL
  SELECT above.artifact_id, above.owner_id, projects.parent_id FROM above JOIN projects ON projects.id = above.project_id
  WHERE projects.parent_id IS NOT NULL
)
SELECT DISTINCT above.artifact_id AS id FROM above JOIN projects ON projects.id = above.project_id
WHERE projects.created_by IS NOT NULL AND projects.created_by <> above.owner_id;

INSERT INTO events (at, actor_id, action, artifact_id, detail)
SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'svc_system', 'artifact.move', a.id,
       json_object('from', a.project_id, 'to', 'prj_default_' || a.organization_id, 'reason', 'filed under a project someone else made, before roles')
FROM artifacts a JOIN refiled_by_0009 r ON r.id = a.id;

UPDATE artifacts SET project_id = 'prj_default_' || organization_id WHERE id IN (SELECT id FROM refiled_by_0009);
DROP TABLE refiled_by_0009;
