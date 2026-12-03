-- Device login, the OAuth 2.0 device authorization grant (RFC 8628): a CLI or headless agent asks for access, a
-- person approves it at /device, and the agent's next poll gets an API key of its own. Code from before 0031 runs
-- unchanged on this schema: the table is new. The code that uses it checks for device_codes first, so it deploys
-- first and this runs after; until then /oauth/device_authorization, a device-code token request and /device
-- answer that device login is not available on this server yet, and the metadata leaves the endpoint out.

-- One request, by the digests of its codes: the device code's SHA-256, and the user code's HMAC under the signing
-- key, since a user code is short. scope is the most it asked for. polled_at and interval_seconds pace polling: a
-- poll sooner than the interval gets slow_down, which adds five seconds to it. Approving moves status to approved
-- and, in the write that makes the agent, records it and the key it gets: key_scope, key_limits (the key's
-- restrictions besides its scope, as JSON) and key_expires_at. The agent's next poll makes that key and moves status
-- to issued, naming it in key_id, which carries no foreign key because it is written just before the key in that
-- write. A scheduled job disables the agent of an approval whose device never came for its key, and deletes
-- requests a day after they expire.
CREATE TABLE device_codes (
  id               TEXT PRIMARY KEY,
  device_code_hash TEXT NOT NULL UNIQUE,
  user_code_hash   TEXT NOT NULL UNIQUE,
  client_id        TEXT NOT NULL,
  client_name      TEXT NOT NULL,
  scope            TEXT NOT NULL CHECK (scope IN ('read', 'write')),
  created_at       TEXT NOT NULL,
  expires_at       TEXT NOT NULL,
  interval_seconds INTEGER NOT NULL,
  polled_at        TEXT,
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'issued')),
  decided_by       TEXT REFERENCES principals (id),
  decided_at       TEXT,
  agent_id         TEXT REFERENCES principals (id),
  key_scope        TEXT CHECK (key_scope IN ('read', 'write')),
  key_limits       TEXT,
  key_expires_at   TEXT,
  key_id           TEXT,
  issued_at        TEXT
);
CREATE INDEX device_codes_by_expiry ON device_codes (expires_at);
