-- Password sign-in (AUTH_PROVIDER=password): each person's password, which the server hashes with argon2id, and the
-- set-password link an admin hands out. Code from before 0039 runs unchanged on this schema: the table is new and that
-- code never reads it. The code that uses it checks for the passwords table first, so until a person applies this,
-- the sign-in page says password sign-in is not set up, set-password refuses to run, and the admin page waits for it.

-- One person's password sign-in. hash is the PHC string argon2id writes, carrying its salt and parameters; it is null
-- while only a set-password link is out, after an admin added the person or reset their password. set_at is when the
-- hash was written. link_hash is the SHA-256 digest of a set-password link's token: whoever holds the link chooses the
-- password, once, until link_expires_at, and choosing it clears both. Removing password sign-in deletes the row.
CREATE TABLE passwords (
  principal_id    TEXT PRIMARY KEY REFERENCES principals (id),
  hash            TEXT,
  set_at          TEXT,
  link_hash       TEXT UNIQUE,
  link_expires_at TEXT,
  created_at      TEXT NOT NULL,
  CHECK (hash IS NOT NULL OR link_hash IS NOT NULL)
);
