-- The Postgres twin of ../0009_principals_grants.sql: agent principals and grants, and pages filed under
-- someone else's project moved to General. Code from before 0009 runs unchanged on this schema, and the
-- code that uses agents and grants checks for the grants table first. Postgres widens a CHECK in place,
-- so principals is altered where SQLite rebuilds it.
ALTER TABLE principals DROP CONSTRAINT principals_kind_check;
ALTER TABLE principals ADD CONSTRAINT principals_kind_check CHECK (kind IN ('user', 'service', 'agent'));
ALTER TABLE principals ADD COLUMN sponsor_id TEXT REFERENCES principals (id);
ALTER TABLE principals ADD COLUMN agent_type TEXT;
CREATE INDEX principals_by_sponsor ON principals (sponsor_id) WHERE sponsor_id IS NOT NULL;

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
SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'svc_system', 'artifact.move', a.id,
       json_build_object('from', a.project_id, 'to', 'prj_default_' || a.organization_id, 'reason', 'filed under a project someone else made, before roles')::text
FROM artifacts a JOIN refiled_by_0009 r ON r.id = a.id;

UPDATE artifacts SET project_id = 'prj_default_' || organization_id WHERE id IN (SELECT id FROM refiled_by_0009);
DROP TABLE refiled_by_0009;
