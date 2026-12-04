-- The Postgres twin of ../0039_passwords.sql: each person's password sign-in, as an argon2id hash or a set-password
-- link's digest. Code from before 0039 runs unchanged on this schema, and the code that uses password sign-in checks
-- for the passwords table first.
CREATE TABLE passwords (
  principal_id    TEXT PRIMARY KEY REFERENCES principals (id),
  hash            TEXT,
  set_at          TEXT,
  link_hash       TEXT UNIQUE,
  link_expires_at TEXT,
  created_at      TEXT NOT NULL,
  CHECK (hash IS NOT NULL OR link_hash IS NOT NULL)
);
