-- Full-text search over what artifacts say. Code from before this migration runs unchanged on it:
-- nothing it runs touches the new table. The code that uses it checks for it first, so until a person
-- applies this, publishing indexes nothing and search_artifacts answers 503, not enabled yet; once
-- it is applied, the scheduled job indexes what was published before, a few dozen artifacts a run.

-- One row per artifact, replaced in the batch that publishes or restores a version: its title, and
-- the text of that version's index.html and other .html, .md, .txt and .csv files up to 1 MB each,
-- without scripts, styles and tags, at most 200 KB. version is the version the text came from, so
-- the job finds rows that fell behind. FTS5 keeps no foreign keys: purging an artifact deletes its row.
CREATE VIRTUAL TABLE artifact_text USING fts5(
  artifact_id UNINDEXED,
  version UNINDEXED,
  title,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);
