-- The Postgres twin of ../0021_exports.sql: organization exports and imports. Code from before 0021 runs
-- unchanged on this schema, and the code that uses these tables checks for exports first.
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

CREATE TABLE export_items (
  export_id       TEXT NOT NULL REFERENCES exports (id),
  artifact_id     TEXT NOT NULL REFERENCES artifacts (id),
  through_version INTEGER NOT NULL,
  PRIMARY KEY (export_id, artifact_id)
);
CREATE INDEX export_items_by_artifact ON export_items (artifact_id);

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
