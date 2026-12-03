-- Views: one row each time the viewer page or a share link's page opens an artifact, which its analytics
-- read. Code from before this migration runs unchanged on it: the table is new and nothing before it reads
-- it. The code that records and reads views checks for the table first, so it deploys first and this runs
-- after; until then nothing is recorded, the content host injects no beacon, get_artifact_analytics and
-- get_project_analytics answer not enabled yet, and the pages show no analytics.

-- viewer_id is a signed-in viewer. Anyone else is anon_hash, an HMAC of their address and user agent under
-- a salt that changes every day, so a day's visitors count once each and no address is stored. The beacon
-- the content host injects adds duration_ms (time the page was visible), clicks and link_clicks (a JSON
-- array of the links clicked to other hosts, { href, text, count }, at most 50) as the visit goes on. The
-- scheduled jobs delete rows older than the organization's analytics_days, and a purged artifact's rows.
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
  link_clicks   TEXT CHECK (json_valid(link_clicks))
);
CREATE INDEX views_by_artifact ON views (artifact_id, at DESC);
CREATE INDEX views_by_viewer ON views (viewer_id, at DESC);
