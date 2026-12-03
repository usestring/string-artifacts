-- The Postgres twin of ../0024_notifications.sql: thumbnails of each version, and the notifications people get in
-- Slack or by email, and when each person last signed in. Code from before 0024 runs unchanged on this schema, and
-- the code that uses it checks for each table and column first.
CREATE TABLE thumbnails (
  artifact_id  TEXT NOT NULL REFERENCES artifacts (id),
  version      INTEGER NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('rendering', 'ready', 'failed')),
  blob_key     TEXT,
  content_type TEXT,
  width        INTEGER,
  height       INTEGER,
  attempts     INTEGER NOT NULL DEFAULT 1,
  error        TEXT,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (artifact_id, version)
);

CREATE TABLE notification_settings (
  principal_id TEXT NOT NULL REFERENCES principals (id),
  kind         TEXT NOT NULL CHECK (kind IN ('shared', 'comment', 'mention', 'review', 'expiring')),
  channel      TEXT NOT NULL CHECK (channel IN ('slack', 'email', 'off')),
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (principal_id, kind)
);

CREATE TABLE notifications (
  id              TEXT PRIMARY KEY,
  principal_id    TEXT NOT NULL REFERENCES principals (id),
  kind            TEXT NOT NULL CHECK (kind IN ('shared', 'comment', 'mention', 'review', 'expiring')),
  subject         TEXT NOT NULL,
  event_id        BIGINT,
  artifact_id     TEXT,
  detail          TEXT NOT NULL CHECK (detail::json IS NOT NULL),
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'skipped', 'failed')),
  channel         TEXT CHECK (channel IN ('slack', 'email')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  reason          TEXT,
  created_at      TEXT NOT NULL,
  sent_at         TEXT
);
CREATE UNIQUE INDEX notifications_once ON notifications (subject, principal_id);
CREATE INDEX notifications_due ON notifications (status, next_attempt_at);

-- The notify job looks every minute for shares about to expire, so it reads only those that expire at all.
CREATE INDEX share_links_expiring ON share_links (expires_at) WHERE revoked_at IS NULL AND expires_at IS NOT NULL;
CREATE INDEX grants_expiring ON grants (expires_at) WHERE revoked_at IS NULL AND expires_at IS NOT NULL;

-- When each person last signed in, which their provider checked their address for: notifications email only people
-- who have. Anyone who held a session or a key, opened a page signed in, or did anything before this ran counts as
-- signed in from when their row was made.
ALTER TABLE principals ADD COLUMN signed_in_at TEXT;
UPDATE principals SET signed_in_at = created_at WHERE kind = 'user' AND id IN (
  SELECT principal_id FROM sessions UNION SELECT principal_id FROM api_keys UNION SELECT viewer_id FROM views WHERE viewer_id IS NOT NULL
  UNION SELECT actor_id FROM events
);

CREATE TABLE notification_cursor (
  id       INTEGER PRIMARY KEY CHECK (id = 1),
  event_id BIGINT NOT NULL
);
INSERT INTO notification_cursor (id, event_id) SELECT 1, COALESCE(MAX(id), 0) FROM events;
