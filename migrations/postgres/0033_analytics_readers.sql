-- The Postgres twin of ../0033_analytics_readers.sql: whom an artifact's or a project's owner lets read its
-- analytics. Code from before 0033 runs unchanged on this schema, and the code that uses it checks for
-- analytics_readers first.
CREATE TABLE analytics_readers (
  resource_type TEXT NOT NULL CHECK (resource_type IN ('project', 'artifact')),
  resource_id   TEXT NOT NULL,
  principal_id  TEXT NOT NULL REFERENCES principals (id),
  granted_by    TEXT NOT NULL REFERENCES principals (id),
  created_at    TEXT NOT NULL,
  PRIMARY KEY (resource_type, resource_id, principal_id)
);
CREATE INDEX analytics_readers_by_principal ON analytics_readers (principal_id);
