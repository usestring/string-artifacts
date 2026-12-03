-- Subscriptions: the artifacts and projects each person or agent follows in the events feed (list_events).
-- Code from before 0015 runs unchanged on this schema: the table is new and nothing before it reads it. The
-- code that uses it checks for the table first, so it deploys first and this runs after; until then
-- subscribe_resource, unsubscribe_resource and list_subscriptions answer not enabled yet, publishing subscribes
-- nobody, the pages offer no Watch button, and list_events reads what the caller can see, as scope visible.

-- A subscription to a project covers what happens in it and in every project inside it. One stays when its
-- holder can no longer open what it names; the feed then leaves those events out, until they can again.
CREATE TABLE subscriptions (
  principal_id  TEXT NOT NULL REFERENCES principals (id),
  resource_type TEXT NOT NULL CHECK (resource_type IN ('artifact', 'project')),
  resource_id   TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (principal_id, resource_type, resource_id)
);
