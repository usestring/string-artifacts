-- Saved state for interactive artifacts. Code from before 0025 runs unchanged on this schema: the table is new,
-- the columns are nullable, and that code never reads them. The code that uses them checks for the
-- artifact_state table first, so until a person applies this the state tools and the page's bridge answer 503,
-- not enabled yet, no page gets the state script, every summary's state is null, and no rules can be set.

-- One document of an artifact's saved state: in a shared collection when owner_id is '', or else in that
-- principal's own area. data is the document as JSON and bytes its length in UTF-8, which the limits add up;
-- version counts its writes from 1, so a write can refuse to overwrite one made meanwhile.
CREATE TABLE artifact_state (
  artifact_id TEXT NOT NULL REFERENCES artifacts (id),
  owner_id    TEXT NOT NULL DEFAULT '',
  collection  TEXT NOT NULL,
  doc_id      TEXT NOT NULL,
  data        TEXT NOT NULL CHECK (json_valid(data)),
  bytes       INTEGER NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  created_by  TEXT NOT NULL REFERENCES principals (id),
  created_at  TEXT NOT NULL,
  updated_by  TEXT NOT NULL REFERENCES principals (id),
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (artifact_id, owner_id, collection, doc_id)
);

-- Who besides its editors reads and writes an artifact's shared collections: editors (nobody else), org (members
-- of its organization who can open it) or viewers (everyone signed in who can open it). Both NULL is saved state
-- off, which leaves it to the editors.
ALTER TABLE artifacts ADD COLUMN state_read TEXT CHECK (state_read IN ('editors', 'org', 'viewers'));
ALTER TABLE artifacts ADD COLUMN state_write TEXT CHECK (state_write IN ('editors', 'org', 'viewers'));
