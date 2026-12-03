-- The Postgres twin of ../0012_favorites.sql: what each person or agent starred. Code from before 0012
-- runs unchanged on this schema, and the code that uses it checks for the table first.
CREATE TABLE favorites (
  principal_id  TEXT NOT NULL REFERENCES principals (id),
  resource_type TEXT NOT NULL CHECK (resource_type IN ('artifact', 'project')),
  resource_id   TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (principal_id, resource_type, resource_id)
);
