# Developing and releasing

How to build and test String Artifacts, change its schema, and release its image.

## Develop

```bash
bun install
bun run test        # Worker tests over bun:sqlite built from migrations/, an in-memory R2 and fake login providers
bun run typecheck
bun run preview     # the real Worker on sample data at http://localhost:8787
sdks/check.sh       # the SDKs: types against openapi.yaml, their tests, and the contract suite (needs Go and Rust)
```

After changing a route, a tool's arguments or a result's fields, update `openapi.yaml` and run
`bun sdks/codegen.ts` ([SDKs](../sdks/README.md)).

The tests run over the D1 and R2 adapters by default, with bun:sqlite standing in for D1. `STORE`
(`d1`, `sqlite` or `postgres`) and `BLOBS` (`r2`, `fs` for a temporary directory, or `s3`) pick other
stores, and the whole suite passes on each pair. Each test gets its own Postgres schema or bucket
prefix, and the run removes them at the end. The schemas sit in a database the run makes beside
`POSTGRES_URL`'s and drops whole, so that user needs `CREATEDB`:

```bash
docker run -d --rm --name artifacts-postgres -p 5432:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=artifacts_test postgres:17
docker run -d --rm --name artifacts-s3 -p 9000:9000 -e RUSTFS_ACCESS_KEY=minioadmin -e RUSTFS_SECRET_KEY=minioadmin rustfs/rustfs:1.0.3
STORE=postgres BLOBS=s3 bun run test
```

Those containers match the defaults: `POSTGRES_URL` is
`postgres://postgres:postgres@127.0.0.1:5432/artifacts_test`, and `S3_ENDPOINT`, `S3_BUCKET`,
`S3_REGION`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` are `http://127.0.0.1:9000`,
`artifacts-test` (created if missing), `us-east-1`, `minioadmin` and `minioadmin`. The Redis tests run where
`REDIS_URL` names a Redis or Valkey server
(`docker run -d --rm --name artifacts-valkey -p 6379:6379 valkey/valkey:8.1`, then
`REDIS_URL=redis://127.0.0.1:6379 bun run test`), and skip elsewhere.

`scripts/page_bench.ts` times a page load on any instance, given its two origins and a write key: it publishes a
page of 30 files, loads it as a browser does (the viewer page, its `index.html`, then the rest six at a time),
cold and then warm, and prints the medians and 95th percentiles before deleting it.

Pull requests run `.github/workflows/`: the typecheck and the suite over every store pair, `wrangler dev`,
the image end to end, a secret scan of the whole history and CodeQL (`ci.yml`, `codeql.yml`), a check that
the title is a conventional commit (`pr-title.yml`), and a check that every commit is signed off by its author
(`dco.yml`). Run every store pair locally against the
services above before changing a store. `scripts/smoke.ts` checks any instance end to end, given its two
origins and a write key: publish over MCP, read back, find it with `search_artifacts` (skipped before
migration 0017), open signed out on both hosts, delete, purge.
`scripts/docker_smoke.sh` checks a built image, signing in with a password: the image alone with only the first admin
set, again on the same volume,
then under compose with four `.env` files (the bundled Postgres and RustFS, SQLite and a directory, and each
bundled store beside one in another project), each checked with `scripts/smoke.ts` and with only the
containers it needs running. It also checks that `check` names the setting for a wrong password or key, a
missing bucket and an unreachable host. It runs locally the same way, given an image:
`docker build -t string-artifacts . && scripts/docker_smoke.sh string-artifacts`. Then
`scripts/backup_smoke.sh string-artifacts`, which no CI job runs, backs up, wipes and restores the image alone and
under compose and D1 under `wrangler dev`, and moves the team to a fresh instance and between `wrangler dev` and
Docker, reading every page back with `scripts/transfer_check.ts` each time. `scripts/paas_smoke.sh` runs the
services the Render Blueprint and the Railway template declare under compose, their environments resolved from the
two files, and checks each with `scripts/smoke.ts`; `bun scripts/paas_templates.ts check` validates the files
against Render's schema and the Railway SDK's types.

`ci.yml` also runs the SDK checks (`sdks/check.sh`) and the `artifacts` command end to end
([SDKs](../sdks/README.md#the-contract-suite)).

The preview needs no Cloudflare account, database or login provider. Signed out, every page sends you to a
stand-in for the provider that signs you in as an admin or as a second sample person, and returns you where
you were; there are sample `org`, `private` and `public` pages, and sample folders. The admin's "Partner
pricing preview" opens only through its share links:
its public link, whose password is `preview-password`, and three recipients' links, one of them used
up. The admin has an agent with two folder roles and a key
limited to a few tools and org pages on `/agents`, a key of his own limited to the Reports folder,
a teammate's folder and page shared with him, and a page and a folder starred. The teammate's "Team
lunch poll" keeps its votes in saved state, so a vote stays after a reload.
Thirty days of sample views fill the analytics of his feed report, the public checklist and the partner
preview. The Knowledge tab holds a runbook he verified, which his agent edited and holds a claim on for
the preview's first fifteen minutes, a decision log both appended to, and a stale JSON entry. With
`PREVIEW_KEYS` set to a path, the preview writes its sample keys there, which the SDK contract suite
calls with; `KEY_WRITES_PER_MINUTE` and `KEY_READS_PER_MINUTE` raise its per-key limits.
Slack and email are stand-ins that keep what they are sent, and `/__preview/outbox` shows it: the
notifications, the unfurls of a few links pasted in Slack, and what a link preview fetcher reads from a
public and an org page. Pictures need a browser: start Chrome with `--headless --remote-debugging-port=9222`
and set `PREVIEW_BROWSER_URL=http://127.0.0.1:9222`.

## Migrations

Ship a migration first with code that works on both schemas, apply it ([Upgrades](deploy/README.md#upgrades)
says how on each target), then ship the code that needs it. A data migration that fixes rows the previous code wrote
ships with the code instead and
runs after its deploy. Code can also check for what a migration adds, as publishing does for
`0004_provenance.sql`'s columns, the trash for `0005_trash.sql`'s, restoring for
`0006_restored_from.sql`'s, every project feature for `0007_projects.sql`'s, sharing and agents for
`0009_principals_grants.sql`'s, key restrictions for `0010_key_restrictions.sql`'s, favorites for `0012_favorites.sql`'s, share links for `0013_share_links.sql`'s, comments for `0014_comments.sql`'s, webhooks for `0016_webhooks.sql`'s, search for `0017_artifact_text.sql`'s, analytics for `0018_views.sql`'s, OAuth for `0020_oauth.sql`'s, exports and imports for `0021_exports.sql`'s, the knowledge base for `0022_knowledge_base.sql`'s, reviews for `0023_review_requests.sql`'s, thumbnails and notifications for `0024_notifications.sql`'s, saved state for `0025_artifact_state.sql`'s, recipients' links and use limits for `0027_link_limits.sql`'s, device login for `0031_device_login.sql`'s, page errors for `0037_page_errors.sql`'s and password sign-in for `0039_passwords.sql`'s (the store's `hasColumn` and `hasTable`, `src/store/store.ts`), and then ship in one deploy with it: until the migration runs it
stores nothing new and fails nothing.

Every new migration ships with its Postgres twin of the same name in `migrations/postgres/`, which
self-hosted installs on Postgres run; `src/migrations.test.ts` fails when a twin is missing or the
two schemas differ (CHECK constraints aside). D1 never reads that directory: wrangler takes only the `.sql` files at the top of
`migrations/`.

## Releasing the image

A push to `main` runs release-please (`.github/workflows/release.yml`, `release-please-config.json`), which keeps one
release pull request open from the conventional pull request titles since the last release. Merging it tags
`v<major>.<minor>.<patch>`, and the image job builds that tag, runs `scripts/docker_smoke.sh` against it as pull
requests do, then pushes it for linux/amd64 and linux/arm64 to `ghcr.io/<repository owner>/string-artifacts` with an
SBOM and SLSA provenance for each platform. The tags are the version, `<major>.<minor>` for the newest release of
that line, and `latest` for the newest release on `main`; a pre-release such as `1.2.0-rc.1` gets only its version
tag. A `v*` tag pushed by hand releases through the image job alone. The release pull request also moves
`openapi.yaml`'s version, which `src/openapi.test.ts` holds to `package.json`'s, and the Helm chart's `appVersion`,
the release the chart runs by default.

The workflow opens that pull request as a GitHub App, so the usual checks run on it. The app's client ID is the
`RELEASE_APP_CLIENT_ID` Actions variable, and the app trusts `release.yml` on `main` through OIDC, so no key is stored.

GHCR makes a new package private, so after the first release, make `string-artifacts` public in its settings on
GitHub: the quickstart, the Render Blueprint and the Railway template pull it without signing in. The Railway button
also needs the template published ([Publishing the template](deploy/railway.md#publishing-the-template)). The SDKs
and the `artifacts` command are released by hand: [Versions and releases](../sdks/README.md#versions-and-releases)
and [Releasing](../sdks/go/cmd/artifacts/README.md#releasing).
