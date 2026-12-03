-- The Postgres twin of ../0003_string_organization.sql. Artifacts published before Clerk sign-in carry no
-- organization; a Postgres database never held such rows, so it changes nothing. It stays so that every Postgres
-- database records the same migrations.
SELECT 1;
