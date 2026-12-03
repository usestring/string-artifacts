-- Webhooks: the events feed's events POSTed, signed, to an https endpoint of an organization's or a project's
-- admins. Code from before 0016 runs unchanged on this schema: the tables are new and nothing before it reads
-- them. The code that uses them checks for the webhooks table first, so it deploys first and this runs after;
-- until then the webhook tools answer 503, not enabled yet, and so do the webhook pages, which nothing links to,
-- and the scheduled job skips them.

-- One endpoint. Without project_id it takes the organization's events; with one, the events of that project and
-- the projects inside it. event_types is a JSON array of the feed's types, NULL for every type, ones added later
-- included. The signing secret is never stored: it is made from SIGNING_KEY and secret_salt, and secret_hint is
-- its last four characters. cursor is the last event id the scheduled job looked at for it. A paused one has
-- active 0, and a deleted one deleted_at.
CREATE TABLE webhooks (
  id              TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  project_id      TEXT REFERENCES projects (id),
  url             TEXT NOT NULL,
  secret_salt     TEXT NOT NULL,
  secret_hint     TEXT NOT NULL,
  event_types     TEXT CHECK (event_types IS NULL OR json_valid(event_types)),
  active          INTEGER NOT NULL DEFAULT 1,
  cursor          INTEGER NOT NULL,
  created_by      TEXT NOT NULL REFERENCES principals (id),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  deleted_at      TEXT
);
CREATE INDEX webhooks_by_organization ON webhooks (organization_id) WHERE deleted_at IS NULL;
CREATE INDEX webhooks_by_project ON webhooks (project_id) WHERE deleted_at IS NULL;

-- One event to send to one webhook, and how sending it went: pending until its first attempt, failed while it
-- waits for a retry at next_attempt_at, then delivered, or dead after its last. attempt counts the attempts made.
-- A replay is a new row naming the delivery it repeats in replay_of; the unique index keeps the scheduled job
-- from queuing an event twice for one webhook. Rows are deleted 30 days after they were made.
CREATE TABLE webhook_deliveries (
  id              TEXT PRIMARY KEY,
  webhook_id      TEXT NOT NULL REFERENCES webhooks (id),
  event_id        INTEGER NOT NULL,
  replay_of       TEXT,
  attempt         INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed', 'dead')),
  response_status INTEGER,
  error           TEXT,
  next_attempt_at TEXT,
  delivered_at    TEXT,
  created_at      TEXT NOT NULL
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (status, next_attempt_at);
CREATE INDEX webhook_deliveries_by_webhook ON webhook_deliveries (webhook_id, created_at);
CREATE INDEX webhook_deliveries_by_age ON webhook_deliveries (created_at);
CREATE UNIQUE INDEX webhook_deliveries_once ON webhook_deliveries (webhook_id, event_id) WHERE replay_of IS NULL;
