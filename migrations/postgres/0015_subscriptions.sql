-- The Postgres twin of ../0015_subscriptions.sql: the artifacts and projects each person or agent follows in
-- the events feed. Code from before 0015 runs unchanged on this schema, and the code that uses it checks for
-- the table first.
CREATE TABLE subscriptions (
  principal_id  TEXT NOT NULL REFERENCES principals (id),
  resource_type TEXT NOT NULL CHECK (resource_type IN ('artifact', 'project')),
  resource_id   TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (principal_id, resource_type, resource_id)
);
