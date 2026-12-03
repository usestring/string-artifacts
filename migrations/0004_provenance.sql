-- How each version was made. surface is how it reached the service, which the service records;
-- provenance is what the publisher declared (agent, channel, links, session, model), as JSON, shown
-- as reported and never used to decide access. Code from before 0004 runs unchanged on this schema,
-- and the code that writes these columns checks for them first, so either can deploy first.
ALTER TABLE versions ADD COLUMN surface TEXT CHECK (surface IN ('browser', 'rest', 'mcp'));
ALTER TABLE versions ADD COLUMN provenance TEXT CHECK (json_valid(provenance));
