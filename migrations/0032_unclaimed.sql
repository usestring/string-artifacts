-- Unclaimed pages: what an agent publishes with no key, while KEYLESS_PUBLISH is on. Only its preview link opens
-- one, and only its claim link makes it a signed-in person's artifact; the purge job removes it 24 hours after it
-- was published unless someone claimed it. It is never an artifact until then, so nothing that lists, searches
-- or counts artifacts sees it.
-- Code from before 0032 runs unchanged on this schema: the tables are new, and it reads neither. The code that
-- uses them checks for unclaimed_pages first, so it deploys first and this runs after; until then publishing with
-- no key answers 401 as before, whatever KEYLESS_PUBLISH says.

-- id is the artifact id the page keeps once claimed, and its files sit under blob_prefix inside artifacts/<id>/.
-- Only digests of the preview and claim tokens are kept; ip_hash is the keyed hash of the publisher's address that
-- abuse reports keep. state is unclaimed, claimed, or removed by an admin. purge_claim is when the purge job began
-- removing the files, and purged_at when it finished; the job deletes a row 30 days after its page was claimed or purged.
CREATE TABLE unclaimed_pages (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  blob_prefix  TEXT NOT NULL,
  files        TEXT NOT NULL CHECK (json_valid(files)),
  bytes        INTEGER NOT NULL,
  provenance   TEXT CHECK (provenance IS NULL OR json_valid(provenance)),
  preview_hash TEXT NOT NULL UNIQUE,
  claim_hash   TEXT NOT NULL UNIQUE,
  ip_hash      TEXT NOT NULL,
  state        TEXT NOT NULL DEFAULT 'unclaimed' CHECK (state IN ('unclaimed', 'claimed', 'removed')),
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  claimed_by   TEXT REFERENCES principals (id),
  claimed_at   TEXT,
  removed_by   TEXT REFERENCES principals (id),
  purge_claim  TEXT,
  purged_at    TEXT
);
CREATE INDEX unclaimed_pages_by_address ON unclaimed_pages (ip_hash, state, expires_at);
CREATE INDEX unclaimed_pages_due ON unclaimed_pages (purged_at, state, expires_at);

-- Reports from an unclaimed page's preview, as abuse_reports holds them for artifacts. Claiming the page moves its
-- open ones into abuse_reports.
CREATE TABLE unclaimed_reports (
  id             TEXT PRIMARY KEY,
  page_id        TEXT NOT NULL REFERENCES unclaimed_pages (id),
  reason         TEXT NOT NULL,
  reporter_email TEXT,
  ip_hash        TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  handled_at     TEXT,
  handled_by     TEXT REFERENCES principals (id),
  outcome        TEXT CHECK (outcome IN ('removed', 'dismissed', 'claimed', 'expired'))
);
CREATE INDEX unclaimed_reports_open ON unclaimed_reports (handled_at, created_at DESC);
CREATE INDEX unclaimed_reports_by_page ON unclaimed_reports (page_id);
