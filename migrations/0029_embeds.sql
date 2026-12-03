-- Embeds: the sites an artifact's admins let show it in an iframe. NULL is off, which every artifact starts at;
-- otherwise a JSON list of origins, or ["*"] for any site. Code from before 0029 runs unchanged on this schema:
-- the column is new and nullable, and it reads nothing of it. The code that uses it checks for it first, so it
-- deploys first and this runs after; until then embedding answers that it is not enabled yet and the embed
-- addresses answer 404.
ALTER TABLE artifacts ADD COLUMN embed_sites TEXT;
