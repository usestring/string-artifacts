-- The Postgres twin of ../0031_device_login.sql: device login requests, by the digests of their codes, and the
-- agent and key each approval leads to. Code from before 0031 runs unchanged on this schema, and the code that
-- uses device login checks for device_codes first.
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
