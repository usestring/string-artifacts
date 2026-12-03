-- OAuth connections, so claude.ai, ChatGPT and other MCP clients connect without a key in the URL: an
-- authorization server in the app, authorization codes with PKCE (S256), and refresh tokens that rotate.
-- Code from before 0020 runs unchanged on this schema: the tables are new and the new columns have defaults.
-- The code that uses them checks for oauth_tokens first, so it deploys first and this runs after; until then
-- the discovery documents and every /oauth/ endpoint answer 404, a 401 from /mcp names no authorization
-- server, and nothing caps how long a connection lasts.

-- A client: one known by the Client ID Metadata Document at its https client_id, fetched and kept until
-- cached_until (source cimd), or one that registered itself at /oauth/register (source dcr), public clients
-- only either way. redirect_uris is a JSON array of the addresses its codes may be sent to.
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

-- A connection is an api_keys row of kind oauth that its person's consent made, for one client: it acts as
-- them or as the agent the consent made, with the scope and expiry they chose. Its own secret is never shown;
-- its client holds tokens instead, so revoking the row ends the connection.
ALTER TABLE api_keys ADD COLUMN kind TEXT NOT NULL DEFAULT 'key' CHECK (kind IN ('key', 'oauth'));
ALTER TABLE api_keys ADD COLUMN client_id TEXT REFERENCES oauth_clients (client_id);
CREATE INDEX api_keys_by_client ON api_keys (client_id);

-- An authorization code, by its digest, for the connection its consent made. It is exchanged once, within
-- minutes, with its PKCE verifier; used_at marks that, and a second exchange revokes the connection.
CREATE TABLE oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  key_id         TEXT NOT NULL REFERENCES api_keys (id),
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  used_at        TEXT
);

-- Access tokens (oat_) and refresh tokens (ort_), by digest, each for one connection and only for this server's
-- /mcp. A refresh token is used once: used_at marks it, and the next pair replaces it. Within a minute it may be
-- used once more, by a client retrying, which retried_at marks; any other use revokes the connection. scope is
-- what the token was issued for, an access token's read when its refresh asked for less than the connection's
-- write. Revoking deletes tokens; the scheduled cleanup deletes them once expires_at passes.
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

-- The longest a connection made in the organization may last, in days, at most ten years; NULL takes
-- MAX_CONNECTION_DAYS.
ALTER TABLE organization_settings ADD COLUMN max_connection_days INTEGER CHECK (max_connection_days BETWEEN 1 AND 3650);
