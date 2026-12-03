-- Thumbnails of each version, and the notifications people get in Slack or by email. Code from before 0024 runs
-- unchanged on this schema: every table is new, and nothing before it reads them; the column it adds to principals
-- and the indexes it adds to share_links and grants change nothing it answers. The code that uses them checks
-- for each table first, so it deploys first and this runs after; until then no thumbnail is rendered and link
-- previews carry none, nothing is notified, and the notification settings answer not enabled yet. Link previews
-- themselves (Slack unfurls, Open Graph, oEmbed) need nothing here.

-- One row per version the render job took: rendering while it is at it, ready once the picture is stored at
-- blob_key, failed when it could not be rendered (attempts says how often). The job renders the current version
-- of each live artifact that has no row, a failed one again after an hour up to three times, and a rendering one
-- left behind by a run that stopped.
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

-- How each person wants to hear about each kind of notification. No row is the default: Slack when the server is
-- connected to a workspace the person is in, else email.
CREATE TABLE notification_settings (
  principal_id TEXT NOT NULL REFERENCES principals (id),
  kind         TEXT NOT NULL CHECK (kind IN ('shared', 'comment', 'mention', 'review', 'expiring')),
  channel      TEXT NOT NULL CHECK (channel IN ('slack', 'email', 'off')),
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (principal_id, kind)
);

-- The outbox: one notification for one person, made by the notify job from the event log (event_id) or from a share
-- about to expire. subject is what it is about, so the job makes one per person and subject however often it reads
-- the same thing. It sends what is due as the person's settings say then, and only what they can still open;
-- detail holds the ids it needs, never what a page or comment says.
CREATE TABLE notifications (
  id              TEXT PRIMARY KEY,
  principal_id    TEXT NOT NULL REFERENCES principals (id),
  kind            TEXT NOT NULL CHECK (kind IN ('shared', 'comment', 'mention', 'review', 'expiring')),
  subject         TEXT NOT NULL,
  event_id        INTEGER,
  artifact_id     TEXT,
  detail          TEXT NOT NULL CHECK (json_valid(detail)),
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

-- How far the notify job has read the event log. It starts at the newest event when this runs, so nothing that
-- happened before is notified.
CREATE TABLE notification_cursor (
  id       INTEGER PRIMARY KEY CHECK (id = 1),
  event_id INTEGER NOT NULL
);
INSERT INTO notification_cursor (id, event_id) SELECT 1, COALESCE(MAX(id), 0) FROM events;
