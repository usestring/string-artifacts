#!/usr/bin/env bash
# Exports a D1 database to one SQL file that `wrangler d1 execute <database> --file <file>` restores into an empty
# database. D1 cannot export a database that holds a virtual table, such as the full-text index migration 0017 makes,
# so this exports every other table, then adds the database's indexes, which an export of chosen tables leaves out,
# and the statements that make each virtual table again, empty: the scheduled index job fills the full-text index
# back, 50 artifacts a run. Every table comes before any row, since an export of chosen tables gives each table's
# rows right after it, and a row cannot name a table that is yet to come, as principals, which 0009 made again, is.
#
#   scripts/d1_backup.sh <database> <file.sql> [--local | --remote] [--config <file>] [--env <name>]
#
# Each option goes to both `wrangler d1 execute` and `wrangler d1 export`, so the script takes only options both
# commands accept; --local is the default. export has no --persist-to, so a local backup reads only the default
# local state, .wrangler/state beside the Wrangler configuration, never a custom persist directory.
#
# Run it from the package directory, with its dependencies installed.
set -euo pipefail

database="${1:?usage: scripts/d1_backup.sh <database> <file.sql> [wrangler options]}"
file="${2:?usage: scripts/d1_backup.sh <database> <file.sql> [wrangler options]}"
shift 2

# A virtual table's shadow tables are named after it and hold its contents; they go with it.
virtual="sql LIKE 'CREATE VIRTUAL TABLE%'"
shadow="SELECT v.name || s.suffix FROM sqlite_master v, (SELECT '_data' AS suffix UNION ALL SELECT '_idx' UNION ALL SELECT '_content' UNION ALL SELECT '_docsize' UNION ALL SELECT '_config') s WHERE v.$virtual"
internal="name LIKE 'sqlite\\_%' ESCAPE '\\' OR name LIKE '\\_cf\\_%' ESCAPE '\\'"

# One column of a query's rows, a line each.
column() {
  bunx wrangler d1 execute "$database" --json --command "$1" "${@:2}" |
    bun -e 'for (const row of JSON.parse(await Bun.stdin.text())[0].results) console.log(Object.values(row)[0])'
}

tables="$(column "SELECT name FROM sqlite_master WHERE type = 'table' AND NOT ($internal) AND NOT $virtual AND name NOT IN ($shadow) ORDER BY name" "$@")"
indexes="$(column "SELECT sql || ';' FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND NOT ($internal) AND tbl_name NOT IN ($shadow) ORDER BY name" "$@")"
remade="$(column "SELECT sql || ';' FROM sqlite_master WHERE type = 'table' AND $virtual ORDER BY name" "$@")"

table_args=()
for table in $tables; do table_args+=(--table "$table"); done
bunx wrangler d1 export "$database" --output "$file.tables" --no-data "${table_args[@]}" "$@"
bunx wrangler d1 export "$database" --output "$file.rows" --no-schema "${table_args[@]}" "$@"
{
  cat "$file.tables"
  grep -v '^PRAGMA defer_foreign_keys' "$file.rows" || true
  if [ -n "$indexes" ]; then printf '%s\n' "$indexes"; fi
  if [ -n "$remade" ]; then printf '%s\n' "$remade"; fi
} >"$file"
rm -f "$file.tables" "$file.rows"
# D1 runs no statement over 100 KB, and the export writes each row as one, so a longer one cannot be loaded back.
too_long="$(LC_ALL=C awk 'length($0) > 100000 { match($0, /^INSERT INTO "?[A-Za-z0-9_]+"?/); print "line " NR ": " substr($0, RSTART, RLENGTH); if (++n == 5) exit }' "$file")"
if [ -n "$too_long" ]; then
  echo "$file holds rows over D1's 100 KB statement limit, which wrangler d1 execute cannot load back:" >&2
  printf '%s\n' "$too_long" >&2
  echo "restore this database with Time Travel, or move its team with the command line's export and import" >&2
  exit 1
fi
echo "exported $(wc -w <<<"$tables") tables, $(grep -c '^CREATE' <<<"$indexes" || true) indexes and $(grep -c '^CREATE' <<<"$remade" || true) virtual tables to $file" >&2
