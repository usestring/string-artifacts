# Postgres migrations

Every file in `../` (the D1 and SQLite set, which wrangler reads as `migrations_dir`) has a twin here
with the same name, producing the same tables, columns and indexes in Postgres's syntax. A migration
ships both files in the same change. `src/migrations.test.ts` fails when one is missing, and when the
two schemas differ in tables, column types, defaults, required columns, foreign keys or indexes; it
does not compare CHECK constraints.

`bun src/cli.ts migrate` (`src/migrate.ts`) applies the files a SQLite or Postgres database has not
recorded in `_migrations`, each in its own transaction. D1 never runs it: `wrangler d1 migrations apply` applies `../` there
([docs/deploy/cloudflare.md](../../docs/deploy/cloudflare.md)).
