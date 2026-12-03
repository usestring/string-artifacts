-- Analytics readers: the people and agents an artifact's or a project's owner lets read its analytics, which only
-- the owner reads otherwise. A reader still needs to see the resource; this adds no role on it.
-- Code from before 0033 runs unchanged on this schema: the table is new, and it reads none of it. The code that
-- uses it checks for analytics_readers first, so it deploys first and this runs after; until then only the owner
-- reads analytics and share_analytics answers that sharing them is not enabled yet.
CREATE TABLE analytics_readers (
  resource_type TEXT NOT NULL CHECK (resource_type IN ('project', 'artifact')),
  resource_id   TEXT NOT NULL,
  principal_id  TEXT NOT NULL REFERENCES principals (id),
  granted_by    TEXT NOT NULL REFERENCES principals (id),
  created_at    TEXT NOT NULL,
  PRIMARY KEY (resource_type, resource_id, principal_id)
);
CREATE INDEX analytics_readers_by_principal ON analytics_readers (principal_id);
