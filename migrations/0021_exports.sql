-- Organization exports and imports. Code from before 0021 runs unchanged on this schema: it never reads these
-- tables. The code that uses them checks for the exports table first, so it deploys first and this runs after;
-- until then export_organization, get_export, import_organization and import_file answer 503, not enabled yet,
-- and the purge job has no export copies to remove.

-- One export of an organization, which the call that asks for it, the calls that read it and the scheduled jobs
-- run a step at a time: it copies the files to exports/<organization_id>/<id>/files/ in the file store, then
-- writes manifest_key. One runs at a time per organization. full_provenance is whether whoever asked is staff,
-- who see everything a version declared. progress is where an unfinished one resumes, and claimed_until keeps a
-- second runner off it. Its files go, and purged_at is set, seven days after it was created.
CREATE TABLE exports (
  id              TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed')),
  manifest_key    TEXT,
  created_by      TEXT NOT NULL REFERENCES principals (id),
  created_at      TEXT NOT NULL,
  finished_at     TEXT,
  error           TEXT,
  since           TEXT,
  include_events  INTEGER NOT NULL DEFAULT 0,
  full_provenance INTEGER NOT NULL DEFAULT 0,
  progress        TEXT NOT NULL DEFAULT '{}',
  claimed_until   TEXT,
  purged_at       TEXT
);
CREATE INDEX exports_by_organization ON exports (organization_id, created_at DESC);
CREATE UNIQUE INDEX exports_running ON exports (organization_id) WHERE status = 'running';
CREATE INDEX exports_to_purge ON exports (created_at) WHERE purged_at IS NULL;

-- Each artifact an export copied, up to which version, so purging the artifact removes its copies too.
CREATE TABLE export_items (
  export_id       TEXT NOT NULL REFERENCES exports (id),
  artifact_id     TEXT NOT NULL REFERENCES artifacts (id),
  through_version INTEGER NOT NULL,
  PRIMARY KEY (export_id, artifact_id)
);
CREATE INDEX export_items_by_artifact ON export_items (artifact_id);

-- One import into an organization by one of its admins. The manifest arrives in batches and the files one at a
-- time; summary counts what was imported and what was not, and why. An import nobody touched for a day expires,
-- and the files of the artifacts it never wrote are removed.
CREATE TABLE imports (
  id              TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('open', 'done', 'expired')),
  source          TEXT NOT NULL DEFAULT '{}',
  summary         TEXT NOT NULL DEFAULT '{}',
  created_by      TEXT NOT NULL REFERENCES principals (id),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  finished_at     TEXT
);
CREATE INDEX imports_open ON imports (updated_at) WHERE status = 'open';

-- What an import maps and holds. old_id is a principal, project or artifact id from the manifest and new_id the
-- one it has here, null for one that could not be matched; a file is <artifact>/<version>/<path>, parent its
-- artifact's old id and new_id its key in the file store. An artifact waits in data, staged, until every file
-- it declared is uploaded, and is written when it is committed. The reserved index keeps two imports from
-- giving two artifacts one id.
CREATE TABLE import_items (
  import_id TEXT NOT NULL REFERENCES imports (id),
  kind      TEXT NOT NULL CHECK (kind IN ('principal', 'project', 'artifact', 'file', 'comment')),
  old_id    TEXT NOT NULL,
  parent    TEXT,
  new_id    TEXT,
  state     TEXT NOT NULL CHECK (state IN ('mapped', 'unmatched', 'staged', 'committed', 'failed', 'declared', 'uploaded')),
  data      TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (import_id, kind, old_id)
);
CREATE UNIQUE INDEX import_items_reserved ON import_items (new_id) WHERE kind = 'artifact' AND state <> 'failed';
CREATE INDEX import_items_by_parent ON import_items (import_id, parent) WHERE kind = 'file';
