# String Artifacts on Cloudflare

A Worker with a D1 database and an R2 bucket, on two custom domains in a zone on your account, with a Cron Trigger
for the scheduled jobs.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/usestring/string-artifacts)

You need:

- a zone on your Cloudflare account with two hostnames for it, one for the app and one for artifact pages, such as
  `artifacts.example.com` and `artifacts-content.example.com`. The pages are untrusted, so they never share a host
  with sign-in. Pick names with no DNS records yet: a deploy from a build replaces one it finds.
- an OAuth client at your sign-in provider ([docs/auth](../auth/README.md)) whose redirect URI is
  `https://<your app host>/auth/callback`.

## Deploy with the button

The button copies this repository into your GitHub or GitLab account, creates the D1 database and the R2 bucket,
and asks for:

| Setting | Value |
| --- | --- |
| `APP_ORIGIN`, `CONTENT_ORIGIN` | your two hostnames, such as `https://artifacts.example.com` and `https://artifacts-content.example.com` |
| `AUTH_PROVIDER`, `AUTH_ISSUER`, `AUTH_ADMIN_RULE` | your sign-in provider and who the admins are ([docs/auth](../auth/README.md)) |
| `SIGNING_KEY` | the output of `openssl rand -hex 32` |
| `AUTH_CLIENT_ID`, `AUTH_CLIENT_SECRET` | your OAuth client's |

Its build runs `bun run deploy` ([`scripts/cloudflare_deploy.ts`](../../scripts/cloudflare_deploy.ts)), which
refuses fewer than two hostnames and says what to set, applies the migrations, then deploys with both hostnames as
custom domains; Cloudflare creates their DNS records and certificates. Open the app host, sign in, and check that
`/admin` names the admins you meant.

Each push to your copy deploys again and applies only the migrations the database lacks, so to upgrade, merge a
newer release into your copy and push it. The settings live in your copy's `wrangler.jsonc`; change them there,
since a deploy replaces what the dashboard sets.

## Deploy from a clone

```bash
bun install
bunx wrangler login
```

Set `APP_ORIGIN`, `CONTENT_ORIGIN` and the `AUTH_` settings in `wrangler.jsonc`'s `vars`. Then create the
database, set the secrets and deploy:

```bash
bunx wrangler d1 create string-artifacts
openssl rand -hex 32 | bunx wrangler secret put SIGNING_KEY
bunx wrangler secret put AUTH_CLIENT_ID
bunx wrangler secret put AUTH_CLIENT_SECRET
bun run deploy
```

The deploy creates the R2 bucket, the two custom domains and the Cron Trigger. To upgrade, `git pull && bun install
&& bun run deploy`. The Worker would run the new code before the migrations too, as it checks for what a new
migration adds before using it.

Both ways, the rate limits' `namespace_id`s must be unique in the account: bindings that share one share their
counters, even across Workers. Change them in `wrangler.jsonc` if yours already uses 40871 to 40877.

## Read replication

Viewers far from the database get pages sooner with D1 read replication on: in the dashboard, the database's
Settings, Enable Read Replication, or `read_replication.mode = "auto"` through the D1 API. Each request's first
query still goes to the primary, so an access check sees every revoke made before it; the rest of the request may
read a replica near the viewer that has caught up that far ([Caching](../operations.md#caching)).

## Back up and restore

D1 keeps its own history: Time Travel restores the database in place to any minute of the last 30 days (7 on the
Free plan), which is the quickest way back from a bad change.

```bash
bunx wrangler d1 time-travel info DB
bunx wrangler d1 time-travel restore DB --timestamp 2026-10-19T09:00:00Z
```

For a copy of your own, take the records as SQL, then the files over R2's S3 API with [rclone](https://rclone.org).
Make an R2 API token (R2, Manage API tokens) with Object Read for a backup and Object Read & Write for a restore,
and give rclone a remote:

```ini
# ~/.config/rclone/rclone.conf
[r2]
type = s3
provider = Cloudflare
access_key_id = <the token's access key ID>
secret_access_key = <its secret access key>
endpoint = https://<account ID>.r2.cloudflarestorage.com
```

```bash
scripts/d1_backup.sh DB artifacts.sql --remote
rclone sync r2:string-artifacts ./artifacts-files
```

D1 cannot export a database that holds a virtual table, and the full-text index is one, so `scripts/d1_backup.sh`
runs `wrangler d1 export` for every other table, `d1_migrations` included, then adds the indexes and the statements
that make the full-text index again, empty. A large export holds up the database's other queries while it runs, so
take it when the instance is quiet. D1 runs no statement over 100 KB, and the export writes each row as one, so a
row that large, such as a version listing about a thousand files, cannot be loaded back: the script stops with an
error naming the rows, and such a database is restored with Time Travel or moved with the command line's export and
import.

While an export or import is running, its `exports.progress` or staged `import_items.data` can also exceed
that limit; let the transfer finish or expire before taking the SQL backup.

To restore, stop the traffic (take the custom domains off, or deploy a Worker that answers 503), and load the copy into
an empty database and bucket: a new one named in `d1_databases` and `r2_buckets`, or the same ones emptied first.

```bash
bunx wrangler d1 create string-artifacts-restored
# put database_name = "string-artifacts-restored" in d1_databases, then:
bunx wrangler d1 execute DB --remote --file artifacts.sql
rclone sync ./artifacts-files r2:string-artifacts
bun run deploy
```

The restored database records the migrations it had, so `wrangler d1 migrations apply` adds only newer ones, and
the scheduled index job fills the full-text index back, 50 artifacts a minute. Deploy with the same
`SIGNING_KEY`, or every share link loses its address. `scripts/backup_smoke.sh` checks the D1 half of this under
`wrangler dev`, with `--local` in place of `--remote`, and the files half is the rclone sync it runs against RustFS
for [compose](docker.md#with-compose).

## Try it locally first

`wrangler dev` runs the Worker with a local D1 and R2. Apply the migrations, and add a service account with a write
key for testing, as CI does. Like every key, it is stored only as its SHA-256:

```bash
bunx wrangler d1 migrations apply DB --local
key="sk_art_local$(openssl rand -hex 16)"
now="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
bunx wrangler d1 execute DB --local --command "
  INSERT INTO principals (id, kind, email, name, created_at) VALUES ('svc_local', 'service', NULL, 'local', '${now}');
  INSERT INTO api_keys (id, principal_id, name, key_hash, prefix, scope, can_act_as, created_by, created_at)
    VALUES ('key_local', 'svc_local', 'local', '$(printf '%s' "$key" | openssl dgst -sha256 -r | cut -d' ' -f1)',
      '${key:0:13}', 'write', 0, 'svc_local', '${now}');"
```

In a second terminal, start it with two local origins:

```bash
bunx wrangler dev --port 8787 \
  --var APP_ORIGIN:http://localhost:8787 --var CONTENT_ORIGIN:http://127.0.0.1:8787 --var SIGNING_KEY:local-only
```

Back in the first, publish a page with the key, read it back and delete it:

```bash
SMOKE_KEY="$key" bun scripts/smoke.ts --app http://localhost:8787 --content http://127.0.0.1:8787
```

An agent connects to `http://localhost:8787/mcp` with the same key, set up as [docs/agents.md](../agents.md#mcp)
shows. The insert runs once; delete `.wrangler/state` to start over. The key is for local testing only: a deployed
Worker gets its keys from `/agents`, after sign-in.
