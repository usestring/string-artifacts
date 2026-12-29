# Deploying String Artifacts

String Artifacts is one program with two ways to run. On Cloudflare it is a Worker over D1 and R2. Anywhere
else it is the same Worker under Bun (`src/server.ts`), over a database and a file store you choose:

| Target | Records | Files | Guide |
| --- | --- | --- | --- |
| Cloudflare | D1 | R2 | [cloudflare.md](cloudflare.md), or the Deploy to Cloudflare button there |
| Docker, on one machine | Postgres, or SQLite on a volume | RustFS or any S3-compatible bucket, or a directory on a volume | [docker.md](docker.md) |
| Kubernetes | Postgres | an S3-compatible bucket | [kubernetes.md](kubernetes.md) |
| A VM with systemd | SQLite or Postgres | a directory or an S3-compatible bucket | [vm.md](vm.md) |
| OpenTofu or Terraform, on Cloudflare, AWS, Google Cloud or a mix | D1, RDS, Cloud SQL or Neon | R2, S3 or Cloud Storage | [terraform.md](terraform.md) |
| Render, from a community-maintained Blueprint | Render Postgres | an S3-compatible bucket you bring | [render.md](render.md) |
| Railway, from a community-maintained template | Railway Postgres | a Railway bucket | [railway.md](railway.md) |
| Any server above, with Supabase as its engine | Supabase Postgres | Supabase Storage | [supabase.md](supabase.md) |

## Choosing an engine and sign-in

The engine, where records and files live, and the sign-in provider are separate settings, so any engine takes any
provider. Changing sign-in later is a setting; changing engines is an export and an import, which carries every
file ([Changing databases](#changing-databases)).

| Choice | What you get | What it costs |
| --- | --- | --- |
| Engine: Cloudflare, D1 and R2 | no server to run; the Deploy to Cloudflare button; the scheduled jobs on a Cron Trigger | a zone on your Cloudflare account |
| Engine: one server, SQLite and a directory | one container and nothing else to run; the signing key made for you | one server's data only, on its disk or volume |
| Engine: Postgres and an S3-compatible bucket | several servers over one database; any managed Postgres (RDS, Cloud SQL, Neon) and bucket | two more services to run or pay for |
| Engine: Supabase, Postgres and Storage | managed Postgres and Storage in one project, beside Supabase Auth; `setup-supabase` sets them up in one command | a hosted service to depend on; S3 access keys made by hand in the dashboard; Storage's upload limit, at most 50 MB a file on the Free plan; Free projects pause after a week without activity |
| Sign-in: password, the default | accounts in the instance's own database, with nothing to register or run; admins add people and reset passwords on `/admin` ([docs/auth/password.md](../auth/password.md)) | no sign-up, emailed resets or email verification: an admin sends each person a link; on Cloudflare about 35 ms of CPU a sign-in, past the Free plan's 10 ms ([cloudflare.md](cloudflare.md#password-sign-in-and-the-cpu-limit)) |
| Sign-in: Clerk | Clerk's hosted users and sign-in | a Clerk account and its OAuth client |
| Sign-in: OpenID Connect | any provider with discovery: WorkOS, Auth0, Okta, Keycloak, Google | an OAuth client; one provider per instance |
| Sign-in: GitHub | GitHub accounts, nothing else to run | no claims, so admins come only from `domain:` or `emails:` terms |
| Sign-in: Supabase Auth | sign-in links it emails, sending the mail itself; its OAuth providers and custom OpenID Connect ones; SAML single sign-on; the users listed in its dashboard; several ways on one sign-in page | a hosted service to depend on; your own SMTP server to mail anyone beyond your team; SAML on the Pro plan and above; an asymmetric signing key ([docs/auth/supabase.md](../auth/supabase.md)) |

## Two hosts

Every target serves two hostnames, and they must differ. The app host (`APP_ORIGIN`) serves the gallery,
sign-in, the API and MCP. The content host (`CONTENT_ORIGIN`) serves artifact files and nothing else,
under `Content-Security-Policy: sandbox` without `allow-same-origin`, so a page's scripts never run where
sign-in cookies live. Give each its own DNS name, such as `artifacts.example.com` and
`artifacts-content.example.com`, both pointing at the same server; it tells them apart by host. To try it on
one machine, `http://localhost:8787` and `http://127.0.0.1:8787` are two hosts as well.

## Settings

A server reads each setting from its environment variable, then from a file that `<NAME>_FILE` names (for a
secret mounted as a file), then from the TOML file `ARTIFACTS_CONFIG` names
([`deploy/artifacts.example.toml`](../../deploy/artifacts.example.toml)), then from a defaults file of the same
form that `ARTIFACTS_DEFAULTS` names. The Docker image sets that one to its own defaults
([docker.md](docker.md#defaults)); nothing else does. A default never fills in one of the two origins, or one of
the two stores, when the other is set. A secret never goes in either TOML file, which refuses one, and a URL with
a password. On Cloudflare the same settings are Worker vars and secrets.

| Variable | TOML | Default | Meaning |
| --- | --- | --- | --- |
| `APP_ORIGIN` | `[domains] app` | required; `http://app.artifacts.localhost:8787` in the [Docker image](docker.md#defaults) | the app host's origin, with its scheme |
| `CONTENT_ORIGIN` | `[domains] content` | required; `http://content.artifacts.localhost:8787` in the [Docker image](docker.md#defaults) | the content host's origin |
| `UI_FRAME_ANCESTORS` | `[domains] ui_frame_ancestors` | none | origins, such as `https://*.example.com`, and schemes, such as `vscode-webview:`, that may frame the content host besides the app host, separated by spaces: the chat hosts that show pages inline ([MCP Apps](../agents.md#mcp-apps)) |
| `SIGNING_KEY` | secret | required, except on SQLite | signs view tokens and sign-in state: `openssl rand -hex 32`. Changing it signs everyone out. With a SQLite `STORE_URL` and none set, the server makes one at the first start and keeps it beside the database, in `signing-key`; servers sharing Postgres need the same one, so set it there |
| `STORE_URL` | `[storage] records` | required; `sqlite:///data/artifacts.db` in the [Docker image](docker.md#defaults) | where records live; see below |
| `BLOBS_URL` | `[storage] files` | required; `file:///data/blobs` in the [Docker image](docker.md#defaults) | where files live; see below |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_SESSION_TOKEN` | secret | none | the bucket's keys; `AWS_ACCESS_KEY_ID` and the like work too |
| `AUTH_PROVIDER` and the other `AUTH_` settings, `MEMBERS_PUBLISH` | `[auth]` | see [docs/auth](../auth/README.md) | how people sign in and who is an admin; `AUTH_CLIENT_SECRET` is a secret |
| `MAX_FILES` | `[limits] files` | 500 | files one version may hold, up to 10,000 |
| `MAX_MEGABYTES` | `[limits] megabytes` | 25 | megabytes one version may hold, up to 1,024. On Cloudflare the plan's request size caps it first (100 MB on Free and Pro), and files arrive base64-encoded, a third larger |
| `STATE_MAX_BYTES`, `STATE_MAX_DOCUMENTS` | `[limits] state_bytes`, `state_documents` | 1 MB, 1,000 | what one artifact's shared saved state may hold, and its viewers' own areas as much again ([Saved state](../state.md#saved-state)) |
| `TRASH_DAYS` | `[trash] days` | 30 | days a deleted artifact stays restorable in its owner's trash before the purge job removes its files, from 0 to 3,650 |
| `ANALYTICS_DAYS` | `[analytics] days` | 90 | days each view of an artifact is kept for its analytics, from 1 to 3,650, unless the team's admins set their own under Admin > Analytics ([Analytics](../operations.md#analytics)) |
| `KNOWLEDGE_STALE_DAYS` | `[knowledge] stale_days` | 90 | days a knowledge entry goes unverified, counting from when it was made, before it is flagged stale, from 1 to 3,650 ([Knowledge base](../pages.md#knowledge-base)) |
| `PORT` | `[server] port` | 8787 | the port the server listens on |
| `HOST` | `[server] host` | `0.0.0.0` | the address it listens on |
| `TRUST_PROXY` | `[server] trust_proxy` | `false` | believe the proxy in front: the client's address from the last `X-Forwarded-For` value (with a number from 1 to 9 instead of `true`, that many values from the end, for that many proxies that each append one), which the per-address rate limits key on, and the scheme and host from the last `X-Forwarded-Proto` and `X-Forwarded-Host`, the host only when it is the app's or the content's. Turn it on behind a proxy; leave it off when clients reach the server directly, since a client could then name any address |
| `MIGRATE_ON_START` | `[server] migrate_on_start` | `false`; `true` in the Docker image | apply the migrations the database lacks, and create the bucket, before taking requests, waiting up to a minute for each store, as `migrate` does |
| `QUOTA_BYTES`, `QUOTA_ARTIFACTS`, `QUOTA_PUBLISHES_PER_DAY` | `[quotas] bytes`, `artifacts`, `publishes_per_day` | 5 GB, 5,000, 500 | the defaults for the team's storage and artifacts and for publishes a day per key, which admins override on `/admin` ([Abuse controls](../operations.md#abuse-controls)) |
| `KEY_WRITES_PER_MINUTE`, `KEY_READS_PER_MINUTE`, `SIGN_INS_PER_MINUTE`, `ABUSE_REPORTS_PER_MINUTE`, `OAUTH_REGISTRATIONS_PER_MINUTE`, `STATE_WRITES_PER_MINUTE`, `STATE_READS_PER_MINUTE`, `DEVICE_LOGINS_PER_MINUTE`, `KEYLESS_PUBLISHES_PER_MINUTE`, `PASSWORD_ATTEMPTS_PER_MINUTE` | `[rate_limits] key_writes_per_minute` and so on | 60, 600, 30, 5, 10, 60, 600, 10, 5, 10 | calls a minute per API key, per client address, for a page's saved state per artifact and, for password tries, per email address, kept in the database, or in Redis with `CACHE_DRIVER=redis` ([Abuse controls](../operations.md#abuse-controls)) |
| `KEYLESS_PUBLISH`, `KEYLESS_MAX_MEGABYTES`, `KEYLESS_LIVE_PER_ADDRESS`, `KEYLESS_LIVE_MAX`, `KEYLESS_GLOBAL_PER_MINUTE` | `[keyless] publish`, `megabytes`, `live_per_address`, `live_max`, `global_per_minute` | `false`, 5, 20, 1,000, 60 | whether an agent with no key may publish a page a person claims within 24 hours, what one page may hold, how many may wait from one network and in all, and how many everyone together may publish a minute ([Publishing with no key](../agents.md#publishing-with-no-key)) |
| `CACHE_DRIVER` | `[cache] driver` | `memory` | `none`, `memory` or `redis`: where each server keeps what never changes, a version's list of files and their bytes, so loading a page reads them from storage once ([Caching](../operations.md#caching)). `redis` keeps them in Redis or Valkey too, shared by every server, with the per-minute rate limits |
| `CACHE_MEGABYTES` | `[cache] megabytes` | 32; 8 on Cloudflare | the memory each server's cache may use; it keeps no file over 4 MB, or over an eighth of this |
| `REDIS_URL` | `[cache] redis_url` | none | with `CACHE_DRIVER=redis`, the server: `redis://host:6379`, `rediss://` for TLS, or `valkey://`, with `maxmemory` and `maxmemory-policy allkeys-lru` set. A password makes the URL a secret, as for `STORE_URL`. The server stops at start when it does not answer, and falls back to storage and the database while it is down later |
| `MAX_CONNECTION_DAYS` | `[oauth] max_connection_days` | none | the longest an OAuth connection may last, in days, where the team sets nothing on `/admin` ([OAuth connections](../agents.md#oauth-connections)) |
| `BROWSER_URL` | `[thumbnails] browser` | none | a browser that renders each version's thumbnail over the Chrome DevTools Protocol: `ws://` or `wss://` to connect as given, `http://` or `https://` to ask `/json/version` under its path and query, as headless Chrome started with `--remote-debugging-port` serves it; a name on plain `http://`, such as a compose service's, is reached by the address it resolves to. It must reach `CONTENT_ORIGIN`; none renders no thumbnails. On Cloudflare the `BROWSER` binding renders them ([Thumbnails and link previews](../pages.md#thumbnails-and-link-previews)) |
| `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` | secret | none | the Slack app's bot token, for notifications and unfurls, and its signing secret, which unfurls need too ([Slack](../collaboration.md#slack)) |
| `MAIL_FROM`, `RESEND_API_KEY` | `[mail] from`, secret | none | who notification emails come from, and the Resend key that sends them ([Notifications](../collaboration.md#notifications)) |
| `DEVICE_CODE_MINUTES` | `[oauth] device_code_minutes` | 10 | how long a device login's codes work, 1 to 60 minutes ([Device login](../agents.md#device-login)) |

TOML lists become the comma (or, for `admin_rule`, `scopes` and `ui_frame_ancestors`, space) separated values the
variables take.
An unknown key, a missing required setting or a value out of range stops the server at start with a message
naming it. So does sign-in that is not set up: the server needs an admin in `AUTH_BOOTSTRAP_ADMINS` or
`AUTH_ADMIN_RULE`, and with a login provider in `AUTH_PROVIDER`, its client (`AUTH_CLIENT_ID` and
`AUTH_CLIENT_SECRET`, and `AUTH_ISSUER` for `clerk` and `oidc`; for `supabase`, `AUTH_ISSUER` and
`AUTH_SUPABASE_PUBLISHABLE_KEY` instead), and names every one that is missing. With `AUTH_PROVIDER` unset, people
sign in with a password ([docs/auth/password.md](../auth/password.md)).

### Where records live

`STORE_URL` is one of:

- `sqlite:///var/lib/string-artifacts/artifacts.db`: a SQLite file (`sqlite:artifacts.db` is relative to the
  working directory). One server process at a time; it suits one machine.
- `postgres://user:password@host:5432/database`: Postgres 14 or newer (CI tests 17). Add
  `?schema=artifacts` to keep the tables in a schema of their own, and `?sslmode=require` for TLS. A password
  makes the whole URL a secret: put it in the environment or `STORE_URL_FILE`, or leave it out of the URL and
  set `PGPASSWORD`. A Supabase database needs `?schema=` and its session pooler ([supabase.md](supabase.md)).

### Where files live

`BLOBS_URL` is one of:

- `file:///var/lib/string-artifacts/blobs`: a directory. The filesystem must be case-sensitive, so that
  `Logo.png` and `logo.png` stay two files; the server refuses to start on one that is not, such as a default
  macOS volume or a Docker Desktop bind mount from one. Each file is stored with a trailing `%` on its name.
- `s3://bucket[/prefix]?endpoint=<url>&region=<region>&path_style=true|false`: any S3-compatible bucket. With no
  `endpoint` it is AWS S3 in `region` (default `us-east-1`), addressed as `bucket.s3.<region>.amazonaws.com`;
  any other endpoint is addressed by path unless `path_style=false`. The keys need to get, put, delete and list
  objects; without list permission AWS answers a missing file with 403, which reads as an error. They go in
  `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`, never in the URL: the server logs `BLOBS_URL` at start, so it
  refuses one that holds a key, in its `endpoint` too, and an `endpoint` that is not `http://` or `https://`.

| Store | `BLOBS_URL` |
| --- | --- |
| AWS S3 | `s3://my-bucket?region=eu-west-1` |
| Cloudflare R2 over S3 | `s3://my-bucket?endpoint=https://<account id>.r2.cloudflarestorage.com&region=auto` |
| Google Cloud Storage (HMAC keys) | `s3://my-bucket?endpoint=https://storage.googleapis.com&region=auto` |
| RustFS, SeaweedFS, Ceph, a self-hosted MinIO | `s3://artifacts?endpoint=http://s3.internal:9000` |
| Supabase Storage ([supabase.md](supabase.md)) | `s3://artifacts?endpoint=https://<project ref>.storage.supabase.co/storage/v1/s3&region=<project region>` |

GCS has no bulk delete, so deleting an artifact there sends one request per file. MinIO cannot hold a file
beside a folder of the same name (`docs` and `docs/index.html`), which a publish may contain; it keeps one of
them.

## The command line

`bun src/cli.ts` reads the same settings as the server:

| Command | Does |
| --- | --- |
| `check` | names the records and files in use, connects to the database, writes, reads and deletes a test file, and exits 1 naming the setting to fix: `STORE_URL`, `BLOBS_URL`, `S3_ACCESS_KEY_ID` or `S3_SECRET_ACCESS_KEY`. Each request gives up after 30 seconds. The server runs the same check before it listens, after `MIGRATE_ON_START` migrates. With `AUTH_PROVIDER=supabase` it also asks the project whether sign-in can work |
| `setup-supabase --project-ref <ref> \| --organization <slug> --name <name> --region <region>` | makes a Supabase project, or an existing one, the server's sign-in, records and files through Supabase's Management API, migrates, and prints the settings; run again, it changes nothing ([supabase.md](supabase.md#one-command)) |
| `migrate` | applies the migrations the database has not recorded, each in its own transaction, then creates the bucket or the directory `BLOBS_URL` names if it is missing. It waits up to a minute for either to come up. Two at once never apply a migration twice |
| `mint-key --email <address> [--scope write] [--name <name>] [--expires-days <days>]` | creates an API key that acts as that person, read-only unless `--scope write`, creating the person if need be. It prints the key, and only the key, to stdout once. Minting puts no one in the team; signing in once or an admin's invite does (below) |
| `set-password --email <address> [--sql]` | for password sign-in, sets that person's password, creating the person if need be: one piped in on stdin, or with nothing piped, a new one it prints to stdout once. Their other password, any set-password link and their sessions end. `--sql` prints the SQL that does it instead, for a Worker's D1 database ([cloudflare.md](cloudflare.md#the-first-admin)) |
| `create-service --name <name> [--key <key name> --scope write] [--can-act-as]` | creates a service account such as `helpdesk`, and with `--key` a key for it; `--can-act-as` lets the key send `X-Act-As` |
| `reindex [--all]` | indexes for search every artifact not yet purged that the index lacks or holds an older version of, reading its files from `BLOBS_URL`, and with `--all` every one again. The scheduled jobs do the same 50 artifacts a run, so it is only needed to finish at once |
| `export --url <app origin> --out <directory> [--include-events] [--since <time>]` | exports the team of the key's holder, one of its admins, from any instance, over its API: `manifest.json` and every file, each checked |
| `import --url <app origin> --dir <directory>` | imports an export's directory into the team of the key's holder, one of its admins who may publish |

The first admin needs no key: name them in `AUTH_BOOTSTRAP_ADMINS`, give them a password with `set-password` when
people sign in with one, and sign in. A key from `mint-key` is how
an agent or a script starts without a browser, but until its person signs in once or an admin invites them
(`invite_member`), it publishes private and public pages only and sees no `org` ones. An admin an
[email term](../auth/README.md#admins) names, `AUTH_BOOTSTRAP_ADMINS` included, acts in the team from the start,
but their key holds the admin role that `invite_member`, `export` and `import` need only after their first sign-in.
So sign the first admin in once before relying on the team's roles or `org` pages through keys. `export` and
`import` take the key in `ARTIFACTS_KEY` and need no stores, so they run from any machine
([Moving the team](#moving-the-team)).

## Back up and restore

An instance is its database, its file store and its secrets, and a backup needs all three. Keep `SIGNING_KEY`
with it: a share link's address is made from that key, so a restore with another one leaves every share link
without an address, and signs everyone out. Take the database first and the files right after, so the copy of
the files holds every file the copy of the database names; a file written in between is one more file, which
nothing names. Restore into an empty database and file store with the server stopped, then start it: it
migrates what the backup lacks, as an upgrade does.

| Target | Records | Files | Guide |
| --- | --- | --- | --- |
| Cloudflare | `scripts/d1_backup.sh` to SQL, back with `wrangler d1 execute`; D1 Time Travel for the last 30 days | `rclone sync` over R2's S3 API | [cloudflare.md](cloudflare.md#back-up-and-restore) |
| Docker alone | SQLite, the files and the signing key, all on the `/data` volume, copied while the container is stopped | on the same volume | [docker.md](docker.md#back-up-and-restore) |
| Docker with compose | `pg_dump --format=custom`, back with `pg_restore` | `aws s3 sync` or `mc mirror` | [docker.md](docker.md#with-compose) |
| Kubernetes | `pg_dump --format=custom`, back with `pg_restore` | `aws s3 sync` or `mc mirror` | [kubernetes.md](kubernetes.md#back-up-and-restore) |
| A VM | `sqlite3 artifacts.db ".backup …"` while it runs, or `pg_dump` | `rsync` of the directory, or `aws s3 sync` | [vm.md](vm.md#back-up-and-restore) |

`scripts/backup_smoke.sh` runs the Docker procedures, alone and under compose, and the D1 one under `wrangler dev`:
each backs up an instance holding pages, versions, folders and a grant, wipes it, restores it, and reads every page
back. No CI job runs it; run it by hand against a built image, as [development.md](../development.md#develop) shows.

## Moving the team

A backup restores a whole instance. To move the team, or to change targets, such as from Cloudflare to
Docker or back, export it from one instance and import it into the other ([Export, backup and restore](../operations.md#export-backup-and-restore)
says what an export holds and how an import maps it):

```bash
export ARTIFACTS_KEY=sk_art_…   # a write key of one of the team's admins on the old instance
bun src/cli.ts export --url https://artifacts.example.com --out ./move
export ARTIFACTS_KEY=sk_art_…   # a write key of one of its admins on the new one
bun src/cli.ts import --url https://artifacts.new.example.com --dir ./move
```

Pages keep their ids where the new instance has them free, so `/a/<id>` links work there once the app host's
name moves too. Share links are made anew and agents come back without keys; people sign in as before, by email,
except that passwords stay behind: with password sign-in, an admin gives each person a link again.
Events stay in `manifest.json`, and the new instance's log starts with the import. `scripts/backup_smoke.sh`
also moves the team from a Docker instance to a fresh one, and from `wrangler dev` to Docker and back.

## Changing databases

D1, SQLite and Postgres hold the same tables, and each backup above restores into the engine it was taken
from. A move from one to another is an export and an import. To or from D1, that is a move between a Cloudflare
instance and another one, as above. On one server, from SQLite to Postgres or back:

1. Export the team with a write key of one of its admins, as above.
2. Stop the server, set `STORE_URL` to the new database and `BLOBS_URL` to an empty file store, and start it: it
   migrates the new database, as an upgrade does. Postgres also needs `SIGNING_KEY`, which SQLite makes for itself
   when it is not set. Under compose, only `.env` changes
   ([Switch the database or file store](docker.md#switch-the-database-or-file-store)).
3. Sign in as someone the admin rule names, which makes you the team's admin there, and make yourself a
   write key on `/agents`. With password sign-in, give yourself a password with `set-password` first.
4. Import the export with that key.

Keys, sessions and passwords do not move, so
people sign in again and make new keys. The old database and files stay as they were, so setting the two URLs
back returns to them; keep them until every page reads back.


## Upgrades

Each target upgrades the same way: deploy the new code, then migrate. A migration only adds, and the code
checks for what a migration adds before using it, so the new code runs on the old schema until `migrate` runs.
The Docker, Kubernetes and systemd setups here migrate on every start; on Cloudflare you run it. Migrations live in
`migrations/` for SQLite and D1 and in `migrations/postgres/` for Postgres, one twin per file.

## Health

Under Bun, `/health` answers `ok` while the process runs, on any host. `/ready` also checks the database and
answers 503 when it cannot reach it or the server is shutting down. On SIGTERM the server stops taking requests,
lets those in flight and their background work finish for up to 20 seconds, and closes the database. On
Cloudflare, the Worker answers `/health` on the app host only, and has no `/ready`.

The Worker's scheduled jobs (`src/jobs.ts`), such as purging the trash, indexing pages for search and sending
webhooks, run every minute, from a Cron Trigger on Cloudflare and on the server's own timer, one run at a time.
With several servers each runs them, which they all allow: the purge claims each artifact before removing its
files, indexing only ever writes a row for the version that is still current, and a webhook delivery is claimed
before it is sent. A server sends webhooks to public internet addresses only, looking names up with the system's
resolver and connecting to the address it checked; block its egress to internal addresses as well
([docs/webhooks.md](../webhooks.md#safety)). A server that sends through `HTTPS_PROXY` asks the proxy for that
address rather than the name, so a proxy that allows hosts by name refuses webhooks, imports and app
sign-in lookups.

`scripts/smoke.ts` checks any running instance end to end with a write key: it publishes a page over MCP,
reads it back, finds it with `search_artifacts`, opens it signed out on both hosts, checks the content host's
sandbox, and deletes it.

```bash
SMOKE_KEY=sk_art_… bun scripts/smoke.ts --app https://artifacts.example.com --content https://artifacts-content.example.com
```
