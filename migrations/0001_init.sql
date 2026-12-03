-- People (signed in with Google) and service accounts, such as a helpdesk bot or Gate Inbox.
-- Admins are not stored here: ADMIN_EMAILS decides, so removing someone
-- from it takes effect on their next request.
CREATE TABLE principals (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('user', 'service')),
  email       TEXT UNIQUE,
  name        TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  disabled_at TEXT
);

-- Only a digest of each key is kept; the key itself is shown once.
CREATE TABLE api_keys (
  id           TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principals (id),
  name         TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  prefix       TEXT NOT NULL,
  scope        TEXT NOT NULL CHECK (scope IN ('read', 'write')),
  can_act_as   INTEGER NOT NULL DEFAULT 0,
  created_by   TEXT NOT NULL REFERENCES principals (id),
  created_at   TEXT NOT NULL,
  expires_at   TEXT,
  last_used_at TEXT,
  revoked_at   TEXT
);
CREATE INDEX api_keys_by_principal ON api_keys (principal_id);

CREATE TABLE sessions (
  token_hash   TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principals (id),
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL
);

-- owner_id decides who may change the artifact and who sees a private one.
-- created_by / updated_by are whoever made the call, which differs from the
-- owner when a service publishes on someone's behalf.
CREATE TABLE artifacts (
  id              TEXT PRIMARY KEY,
  title           TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  visibility      TEXT NOT NULL CHECK (visibility IN ('private', 'org', 'public')),
  owner_id        TEXT NOT NULL REFERENCES principals (id),
  current_version INTEGER NOT NULL,
  created_by      TEXT NOT NULL REFERENCES principals (id),
  created_at      TEXT NOT NULL,
  updated_by      TEXT NOT NULL REFERENCES principals (id),
  updated_at      TEXT NOT NULL,
  deleted_at      TEXT
);
CREATE INDEX artifacts_by_owner ON artifacts (owner_id, updated_at DESC);
CREATE INDEX artifacts_by_visibility ON artifacts (visibility, updated_at DESC);

-- Every publish is a new immutable version. blob_prefix is unique per publish,
-- so two racing publishers never overwrite each other's files in R2; the
-- primary key lets only one of them become the next version.
CREATE TABLE versions (
  artifact_id  TEXT NOT NULL REFERENCES artifacts (id),
  version      INTEGER NOT NULL,
  title        TEXT NOT NULL,
  blob_prefix  TEXT NOT NULL,
  files        TEXT NOT NULL,
  bytes        INTEGER NOT NULL,
  message      TEXT NOT NULL DEFAULT '',
  created_by   TEXT NOT NULL REFERENCES principals (id),
  on_behalf_of TEXT REFERENCES principals (id),
  created_at   TEXT NOT NULL,
  PRIMARY KEY (artifact_id, version)
);

CREATE TABLE events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  at           TEXT NOT NULL,
  actor_id     TEXT NOT NULL REFERENCES principals (id),
  on_behalf_of TEXT REFERENCES principals (id),
  action       TEXT NOT NULL,
  artifact_id  TEXT,
  detail       TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX events_by_artifact ON events (artifact_id, id DESC);
