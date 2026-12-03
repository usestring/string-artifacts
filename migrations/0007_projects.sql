-- Projects: nestable folders inside an organization, which every artifact of that organization is
-- filed in. Code from before 0007 runs unchanged on this schema: it never reads projects, and
-- artifacts.project_id is nullable. The code that uses them checks for artifacts.project_id first, so
-- it deploys first and this runs after; an artifact the older code writes once this has run stays
-- unfiled until its next publish or visibility change.

-- created_by and updated_by are whom the call spoke for (the person, when a service acts for one), and
-- NULL for an organization's General project, which the service makes. Depth is capped at 5 in code;
-- names are unique among a project's live siblings.
CREATE TABLE projects (
  id              TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  parent_id       TEXT REFERENCES projects (id),
  name            TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  is_template     INTEGER NOT NULL DEFAULT 0,
  created_by      TEXT REFERENCES principals (id),
  created_at      TEXT NOT NULL,
  updated_by      TEXT REFERENCES principals (id),
  updated_at      TEXT NOT NULL,
  deleted_at      TEXT
);
-- A unique index treats NULLs as distinct, so top-level projects compare their parent as ''.
CREATE UNIQUE INDEX projects_by_name ON projects (organization_id, COALESCE(parent_id, ''), name) WHERE deleted_at IS NULL;
CREATE INDEX projects_by_parent ON projects (parent_id, name);
CREATE INDEX projects_by_creator ON projects (created_by);

ALTER TABLE artifacts ADD COLUMN project_id TEXT REFERENCES projects (id);
CREATE INDEX artifacts_by_project ON artifacts (project_id, updated_at DESC);

-- Every organization that already has artifacts gets its General project, with the id the code
-- uses for it, and its artifacts, deleted ones included, are filed there. Artifacts with no
-- organization stay unfiled.
INSERT INTO projects (id, organization_id, name, created_at, updated_at)
SELECT 'prj_default_' || organization_id, organization_id, 'General', MIN(created_at), MIN(created_at)
FROM artifacts WHERE organization_id IS NOT NULL GROUP BY organization_id;
UPDATE artifacts SET project_id = 'prj_default_' || organization_id WHERE project_id IS NULL AND organization_id IS NOT NULL;
