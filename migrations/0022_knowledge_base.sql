-- The knowledge base: Markdown and JSON entries beside the HTML pages, each one an artifact whose versions hold its
-- source (entry.md or entry.json) and the page made from it. Code from before 0022 runs unchanged on this schema: the
-- tables and the index are new and nothing before them reads them. The code that uses them checks for
-- knowledge_entries first, so until a person applies this the entry tools answer 503, not enabled yet, no artifact is
-- an entry, list_artifacts and search_artifacts with kind entry answer 503 too, and every page works as before.

-- Which artifacts are entries and in which format; when someone last recorded that one still holds, who, and at
-- which version; and the artifact that replaced it, of which a reader who cannot open it is told nothing.
CREATE TABLE knowledge_entries (
  artifact_id      TEXT PRIMARY KEY REFERENCES artifacts (id),
  format           TEXT NOT NULL CHECK (format IN ('markdown', 'json')),
  verified_at      TEXT,
  verified_by      TEXT REFERENCES principals (id),
  verified_version INTEGER,
  superseded_by    TEXT REFERENCES artifacts (id),
  superseded_at    TEXT
);

-- An advisory claim on an entry, for a long rewrite: one holder at a time until expires_at, which claiming again
-- moves on. The holder is a principal, the key it used (none from a browser) and the session it named. Writes never
-- read it; a claim whose holder is disabled, or whose key is revoked or expired, counts as gone.
CREATE TABLE knowledge_leases (
  artifact_id TEXT PRIMARY KEY REFERENCES artifacts (id),
  holder_id   TEXT NOT NULL REFERENCES principals (id),
  key_id      TEXT REFERENCES api_keys (id),
  session_id  TEXT NOT NULL DEFAULT '',
  note        TEXT,
  claimed_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);

-- An import can commit an entry before what replaced it. Until that is committed too, the entry's import item names
-- the replacement as its parent, and committing the replacement finds the entries waiting on it here.
CREATE INDEX import_items_waiting ON import_items (import_id, parent) WHERE kind = 'artifact';
