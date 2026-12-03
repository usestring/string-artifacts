-- Favorites: the artifacts and projects each person or agent starred, for them alone. Code from before
-- 0012 runs unchanged on this schema: the table is new and nothing before it reads it. The code that
-- uses it checks for the table first, so it deploys first and this runs after; until then the Favorites
-- tab, the favorite filters and starring answer not enabled yet, every favorite field is false, and
-- everything else works.
CREATE TABLE favorites (
  principal_id  TEXT NOT NULL REFERENCES principals (id),
  resource_type TEXT NOT NULL CHECK (resource_type IN ('artifact', 'project')),
  resource_id   TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (principal_id, resource_type, resource_id)
);
