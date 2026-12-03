-- The Postgres twin of ../0017_artifact_text.sql: one row per artifact holding its title and the text
-- of its current version, searched with Postgres's own full-text search where SQLite uses FTS5. Code
-- from before it runs unchanged on this schema, and the code that uses it checks for it first. tsv
-- weights the title above the body, as the column weights SQLite ranks with do; 'simple' folds case
-- and stems nothing, as FTS5's unicode61 tokenizer does. Postgres's parser keeps a host, an email
-- address, a path or a number such as 2.5 as one word, which FTS5 splits at its punctuation; the
-- translate() splits them alike, so the same words find the same pages in both.
CREATE TABLE artifact_text (
  artifact_id TEXT PRIMARY KEY REFERENCES artifacts (id),
  version     INTEGER NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  tsv         TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', translate(title, '.@/:_+-\~?=&#%', '              ')), 'A')
    || setweight(to_tsvector('simple', translate(body, '.@/:_+-\~?=&#%', '              ')), 'D')
  ) STORED
);
CREATE INDEX artifact_text_search ON artifact_text USING GIN (tsv);
