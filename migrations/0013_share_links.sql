-- Share links: /s/<token> addresses that open a public artifact for anyone, which its admins can give an
-- expiry and a password, and revoke. Code from before this migration runs unchanged on it: the table is new
-- and the column has a default. The code that uses them checks for share_links first, so it deploys first and
-- this runs after; until then a public artifact opens at /a/<id> for anyone, as it always has, and the link
-- tools answer that links are not enabled yet.

-- The token itself is never stored: the service derives it from the link's id with SIGNING_KEY and keeps its
-- digest, so the table alone opens nothing. An artifact has at most one link that is not revoked; an expired
-- one can still be extended. failures counts wrong passwords since failures_since, and the fifth within a
-- minute locks the password form for a minute from then.
CREATE TABLE share_links (
  id             TEXT PRIMARY KEY,
  artifact_id    TEXT NOT NULL REFERENCES artifacts (id),
  token_hash     TEXT NOT NULL UNIQUE,
  expires_at     TEXT,
  password_hash  TEXT,
  created_by     TEXT NOT NULL REFERENCES principals (id),
  created_at     TEXT NOT NULL,
  revoked_at     TEXT,
  last_used_at   TEXT,
  uses           INTEGER NOT NULL DEFAULT 0,
  failures       INTEGER NOT NULL DEFAULT 0,
  failures_since TEXT
);
CREATE UNIQUE INDEX share_links_unrevoked ON share_links (artifact_id) WHERE revoked_at IS NULL;
CREATE INDEX share_links_by_artifact ON share_links (artifact_id, created_at DESC);

-- How a public artifact opens for someone with no role on it: id, at /a/<id> as every artifact so far has, or
-- link, only through its live share link, which the first revoked link switches it to for good.
ALTER TABLE artifacts ADD COLUMN public_mode TEXT NOT NULL DEFAULT 'id' CHECK (public_mode IN ('id', 'link'));
