-- The Postgres twin of ../0029_embeds.sql: the sites allowed to embed each artifact, NULL for off. Code from
-- before 0029 runs unchanged on this schema, and the code that uses embeds checks for the column first.
ALTER TABLE artifacts ADD COLUMN embed_sites TEXT;
