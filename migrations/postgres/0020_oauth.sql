-- The Postgres twin of ../0020_oauth.sql: OAuth clients, codes and tokens, connections as api_keys rows of
-- kind oauth, and an organization's cap on how long a connection lasts. Code from before 0020 runs unchanged
-- on this schema, and the code that uses OAuth checks for oauth_tokens first.
CREATE TABLE oauth_clients (
  client_id     TEXT PRIMARY KEY,
  source        TEXT NOT NULL CHECK (source IN ('cimd', 'dcr')),
  client_name   TEXT NOT NULL,
  client_uri    TEXT,
  redirect_uris TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  fetched_at    TEXT NOT NULL,
  cached_until  TEXT
);

ALTER TABLE api_keys ADD COLUMN kind TEXT NOT NULL DEFAULT 'key' CHECK (kind IN ('key', 'oauth'));
ALTER TABLE api_keys ADD COLUMN client_id TEXT REFERENCES oauth_clients (client_id);
CREATE INDEX api_keys_by_client ON api_keys (client_id);

CREATE TABLE oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  key_id         TEXT NOT NULL REFERENCES api_keys (id),
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  used_at        TEXT
);

CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  key_id     TEXT NOT NULL REFERENCES api_keys (id),
  scope      TEXT NOT NULL CHECK (scope IN ('read', 'write')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  retried_at TEXT
);
CREATE INDEX oauth_tokens_by_connection ON oauth_tokens (key_id);
CREATE INDEX oauth_tokens_by_expiry ON oauth_tokens (expires_at);

ALTER TABLE organization_settings ADD COLUMN max_connection_days INTEGER CHECK (max_connection_days BETWEEN 1 AND 3650);
