-- The Postgres twin of ../0018_views.sql: one row per view of an artifact, for its analytics. Code from
-- before it runs unchanged on this schema, and the code that records and reads views checks for the table
-- first.
CREATE TABLE views (
  id            TEXT PRIMARY KEY,
  artifact_id   TEXT NOT NULL REFERENCES artifacts (id),
  version       INTEGER NOT NULL,
  viewer_id     TEXT REFERENCES principals (id),
  anon_hash     TEXT,
  at            TEXT NOT NULL,
  referrer_host TEXT,
  ua_family     TEXT,
  duration_ms   INTEGER,
  clicks        INTEGER NOT NULL DEFAULT 0,
  link_clicks   TEXT CHECK (link_clicks IS NULL OR link_clicks::json IS NOT NULL)
);
CREATE INDEX views_by_artifact ON views (artifact_id, at DESC);
CREATE INDEX views_by_viewer ON views (viewer_id, at DESC);
