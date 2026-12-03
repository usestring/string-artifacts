-- The Postgres twin of ../0016_webhooks.sql: webhooks and their deliveries. Code from before 0016 runs unchanged
-- on this schema, and the code that uses webhooks checks for the webhooks table first. A cast to jsonb checks
-- event_types where SQLite has json_valid, and event ids are bigint, as events.id is.
CREATE TABLE webhooks (
  id              TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  project_id      TEXT REFERENCES projects (id),
  url             TEXT NOT NULL,
  secret_salt     TEXT NOT NULL,
  secret_hint     TEXT NOT NULL,
  event_types     TEXT CHECK (event_types IS NULL OR (event_types::jsonb) IS NOT NULL),
  active          INTEGER NOT NULL DEFAULT 1,
  cursor          BIGINT NOT NULL,
  created_by      TEXT NOT NULL REFERENCES principals (id),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  deleted_at      TEXT
);
CREATE INDEX webhooks_by_organization ON webhooks (organization_id) WHERE deleted_at IS NULL;
CREATE INDEX webhooks_by_project ON webhooks (project_id) WHERE deleted_at IS NULL;

CREATE TABLE webhook_deliveries (
  id              TEXT PRIMARY KEY,
  webhook_id      TEXT NOT NULL REFERENCES webhooks (id),
  event_id        BIGINT NOT NULL,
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
