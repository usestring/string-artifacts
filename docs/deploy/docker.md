# String Artifacts with Docker

The image runs the server on its own with one command: SQLite and the files on a volume, two hosts on this
machine, migrations applied at start, and sign-in with an email address and a password.
[`deploy/compose/docker-compose.yml`](../../deploy/compose/docker-compose.yml) runs it with Postgres 17 and RustFS,
an S3-compatible store, or with the database and file store `.env` names. Either way you need only Docker.

## Run

```bash
docker run -d --name string-artifacts -p 8787:8787 -v string-artifacts:/data \
  -e AUTH_BOOTSTRAP_ADMINS=you@example.com \
  ghcr.io/usestring/string-artifacts
docker exec string-artifacts bun src/cli.ts set-password --email you@example.com
```

The second command prints your password, once. Open `http://app.artifacts.localhost:8787` and sign in with that
address and password, then add your team on `/admin` ([docs/auth/password.md](../auth/password.md)). Artifact pages
are served from the second host, `http://content.artifacts.localhost:8787`. Browsers send every `*.localhost` name
to this machine, so the two hosts need no DNS; if yours does not, set `APP_ORIGIN=http://localhost:8787` and
`CONTENT_ORIGIN=http://127.0.0.1:8787` instead.

### With a login provider

To sign in through GitHub instead, or another provider in [docs/auth](../auth/README.md), make an OAuth app there
and put its client ID and secret in your shell. `-e` with a name and no value passes that variable through:

```bash
export AUTH_CLIENT_ID='your client ID' AUTH_CLIENT_SECRET='your client secret'
docker run -d --name string-artifacts -p 8787:8787 -v string-artifacts:/data \
  -e AUTH_PROVIDER=github -e AUTH_CLIENT_ID -e AUTH_CLIENT_SECRET \
  -e AUTH_BOOTSTRAP_ADMINS=you@example.com \
  ghcr.io/usestring/string-artifacts
```

Register `http://app.artifacts.localhost:8787/auth/callback`, or the callback on the origins you set, as the OAuth
app's callback URL, open the app and sign in as the address `AUTH_BOOTSTRAP_ADMINS` names.

Make an agent and its key on `/agents`. A script that acts as you takes a personal key instead:

```bash
docker exec string-artifacts bun src/cli.ts mint-key --email you@example.com --scope write
```

`docker logs string-artifacts` shows the first start: it makes a signing key, applies the migrations, and
listens. Started without `AUTH_BOOTSTRAP_ADMINS` or `AUTH_ADMIN_RULE`, or with a login provider and without its
client, the container stops and names each setting it needs.

### Defaults

The environment wins, then the file `ARTIFACTS_CONFIG` names, then the image's defaults
([`deploy/docker/defaults.toml`](../../deploy/docker/defaults.toml)). [The settings table](README.md#settings)
lists the rest.

| Setting | In the image |
| --- | --- |
| `APP_ORIGIN` | `http://app.artifacts.localhost:8787` |
| `CONTENT_ORIGIN` | `http://content.artifacts.localhost:8787` |
| `STORE_URL` | `sqlite:///data/artifacts.db` |
| `BLOBS_URL` | `file:///data/blobs` |
| `MIGRATE_ON_START` | `true` |
| `SIGNING_KEY` | made at the first start and kept in `/data/signing-key`, beside the SQLite database |

The two origins are a pair, and so are the two stores: set both or neither. A default never fills in the other
half, so `APP_ORIGIN` without `CONTENT_ORIGIN`, or `STORE_URL` without `BLOBS_URL`, stops the server with the
missing one named instead of pairing your setting with this machine's.

Everything lives in the volume at `/data`: the database, the files and the signing key. Another port on this
machine (`-p 9000:8787`) needs both origins set with it, such as `APP_ORIGIN=http://app.artifacts.localhost:9000`
and `CONTENT_ORIGIN=http://content.artifacts.localhost:9000`. A directory on the host instead of a named volume
must be writable by the container's user, uid 1000, and on a case-sensitive filesystem: a Docker Desktop bind
mount from macOS or Windows is not, and the server refuses to start on one.

## Compose

Use Docker Compose 2.20.0 or newer: [`depends_on.required`](https://docs.docker.com/reference/compose-file/services/#depends_on)
lets the server start when a bundled store's profile is disabled. Check with `docker compose version`.

In `deploy/compose/`:

```bash
install -m 600 .env.example .env
```

Fill in `.env`: `SIGNING_KEY`, `POSTGRES_PASSWORD` and `S3_SECRET_ACCESS_KEY` (each `openssl rand -hex 32`),
and `AUTH_BOOTSTRAP_ADMINS`, or a login provider's `AUTH_` settings. Then start it, and with password sign-in give
yourself a password:

```bash
docker compose up -d --wait
docker compose exec artifacts bun src/cli.ts set-password --email you@example.com
```

Compose builds the image from this checkout as `string-artifacts:local`, starts Postgres and RustFS, then the
server, which waits for both, applies the migrations, creates the bucket, checks both stores and answers on port
8787 with the same two hosts. To run a release instead, set `ARTIFACTS_IMAGE=ghcr.io/usestring/string-artifacts:<version>` in
`.env` and run `docker compose pull` before `up`. Agents get their keys on `/agents`. A personal key, which acts
as you, comes from:

```bash
docker compose exec artifacts bun src/cli.ts mint-key --email you@example.com --scope write
```

### Switch the database or file store

Only `.env` changes. `STORE_URL` and `BLOBS_URL` name the records and the files, and each defaults to the bundled
store. `COMPOSE_PROFILES` lists the bundled stores that run, `postgres` and `s3`: drop one when its URL points
elsewhere and its container no longer starts. With SQLite and a directory, `COMPOSE_PROFILES=` runs the server
alone. `.env.example` has each of these as a commented preset.

| Store | In `.env` | `COMPOSE_PROFILES` |
| --- | --- | --- |
| Postgres, bundled | `POSTGRES_PASSWORD` | `postgres` |
| SQLite in the data volume | `STORE_URL=sqlite:///data/artifacts.db` | no `postgres` |
| Neon | `STORE_URL=postgres://<user>:<password>@<endpoint>.<region>.aws.neon.tech/<database>?sslmode=require` | no `postgres` |
| Supabase, session pooler ([supabase.md](supabase.md)) | `STORE_URL=postgres://postgres.<project ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres?sslmode=require&schema=artifacts` | no `postgres` |
| Amazon RDS, Cloud SQL, any Postgres 14+ | `STORE_URL=postgres://<user>:<password>@<host>:5432/<database>?sslmode=require` | no `postgres` |
| RustFS, bundled | `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | `s3` |
| A directory in the data volume | `BLOBS_URL=file:///data/blobs` | no `s3` |
| Cloudflare R2 | `BLOBS_URL=s3://<bucket>?endpoint=https://<account id>.r2.cloudflarestorage.com&region=auto` | no `s3` |
| AWS S3 | `BLOBS_URL=s3://<bucket>?region=<region>` | no `s3` |
| Google Cloud Storage, HMAC keys | `BLOBS_URL=s3://<bucket>?endpoint=https://storage.googleapis.com&region=auto` | no `s3` |
| Backblaze B2 | `BLOBS_URL=s3://<bucket>?endpoint=https://s3.<region>.backblazeb2.com&region=<region>` | no `s3` |
| Supabase Storage, S3 access keys | `BLOBS_URL=s3://artifacts?endpoint=https://<project ref>.storage.supabase.co/storage/v1/s3&region=<project region>` | no `s3` |

The Supabase preset keeps the tables in a schema of their own. Supabase's Data API serves the `public` schema to
anyone holding the project's publishable key, and these tables have no row-level security.

A bucket's keys go in `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`. A database or bucket on this machine is
`host.docker.internal`. SQLite and a directory hold one server's data, in the `data` volume.
[Where records live](README.md#where-records-live) and [where files live](README.md#where-files-live) have the
URL options.

`docker compose up -d --wait` applies the change. The server migrates the new store and creates its bucket, then
checks both stores, and stops naming the setting to fix if one fails. Run the same check at any time with:

```bash
docker compose run --rm artifacts check
```

It names the records and files in use, connects to the database, writes, reads and deletes a test file, and
exits 1 naming the setting to fix. A bucket only migrate creates fails it until the first `up`. Switching an
install that already holds artifacts starts the new store empty: move them with an export and an import
([Changing databases](README.md#changing-databases)).

## Your own domains

Put a proxy that terminates TLS in front, such as Caddy or Traefik, and route both hostnames to port 8787.
Both pass the `Host` header through, which is how the server tells the two hosts apart. Set `APP_ORIGIN` and
`CONTENT_ORIGIN` to the two https origins and `TRUST_PROXY=true`, so the per-address rate limits see each
client rather than the proxy, and with a login provider register the new callback with it. Then publish port 8787 to the
proxy only ([settings](README.md#settings)). Compose publishes it on 127.0.0.1 only; for a proxy on another
host, set `ARTIFACTS_BIND` in `.env` to this machine's address on the proxy's network.

## Upgrade

Alone, run the new version on the same volume, with the settings you started it with; a login provider's come from
[With a login provider](#with-a-login-provider):

```bash
VERSION=1.0.0  # the release tag to run
docker pull "ghcr.io/usestring/string-artifacts:$VERSION"
docker rm -f string-artifacts
docker run -d --name string-artifacts -p 8787:8787 -v string-artifacts:/data \
  -e AUTH_BOOTSTRAP_ADMINS=you@example.com \
  "ghcr.io/usestring/string-artifacts:$VERSION"
```

With compose, set `ARTIFACTS_IMAGE` to the new version and run `docker compose pull && docker compose up -d
--wait`, or from a checkout, `git pull && docker compose up -d --build --wait`. An `.env` from before
`COMPOSE_PROFILES` needs `COMPOSE_PROFILES=postgres,s3` added, for the bundled stores; compose stops and asks for it.

Either way the new server applies the migrations the database lacks before it takes requests.

## Back up and restore

Alone, everything is on the volume: the database, the files and the signing key. Stop the container and copy
the volume, then start it again; the copy holds the signing key, so keep it private:

```bash
docker stop string-artifacts
(umask 077; docker run --rm -v string-artifacts:/data alpine:3.20 tar czf - -C /data . > string-artifacts.tgz)
docker start string-artifacts
```

To restore, unpack the copy into a new volume and run the image on it:

```bash
docker rm -f string-artifacts
docker volume create string-artifacts-restored
docker run --rm -i -v string-artifacts-restored:/data alpine:3.20 tar xzf - -C /data < string-artifacts.tgz
docker run -d --name string-artifacts -p 8787:8787 -v string-artifacts-restored:/data … ghcr.io/usestring/string-artifacts
```

From then on, `string-artifacts-restored` is the volume the other commands on this page name `string-artifacts`.

### With compose

With SQLite and a directory (`COMPOSE_PROFILES=` empty), everything is in the `data` volume, which compose names
`string-artifacts_data`: stop the server and copy that volume as above, with `-v string-artifacts_data:/data`. With a
database or bucket somewhere else, back it up with its own tools, such as `pg_dump` against `STORE_URL` and `rclone`
or `aws s3 sync` for the bucket.

With the bundled stores (`COMPOSE_PROFILES=postgres,s3`), the records are in Postgres and the files in RustFS. Dump
the database, then copy the bucket over its S3 API with [rclone](https://rclone.org), from a container on compose's
network, in the directory that holds `.env`:

```bash
set -a; . ./.env; set +a
(umask 077; docker compose exec -T postgres pg_dump -U artifacts --format=custom artifacts > artifacts.dump)
(umask 077; mkdir -p artifacts-files)
docker run --rm --network string-artifacts_default --user "$(id -u):$(id -g)" -v "$PWD/artifacts-files:/files" \
  -e RCLONE_CONFIG_STORE_TYPE=s3 -e RCLONE_CONFIG_STORE_PROVIDER=Other -e RCLONE_CONFIG_STORE_ENDPOINT=http://s3:9000 \
  -e RCLONE_CONFIG_STORE_ACCESS_KEY_ID="$S3_ACCESS_KEY_ID" -e RCLONE_CONFIG_STORE_SECRET_ACCESS_KEY="$S3_SECRET_ACCESS_KEY" \
  rclone/rclone:1.71.1 sync store:artifacts /files
```

`aws s3 sync s3://artifacts ./artifacts-files --endpoint-url <the store's URL>`, or `mc mirror`, copies the
bucket as well. Keep `.env` with the copy: it holds `SIGNING_KEY`. To restore into empty stores, start only
Postgres and RustFS, load both, then start the server:

```bash
set -a; . ./.env; set +a
docker compose down --volumes
docker compose up -d --wait postgres s3
docker compose exec -T postgres pg_restore -U artifacts -d artifacts --no-owner < artifacts.dump
docker run --rm --network string-artifacts_default --user "$(id -u):$(id -g)" -v "$PWD/artifacts-files:/files" \
  -e RCLONE_CONFIG_STORE_TYPE=s3 -e RCLONE_CONFIG_STORE_PROVIDER=Other -e RCLONE_CONFIG_STORE_ENDPOINT=http://s3:9000 \
  -e RCLONE_CONFIG_STORE_ACCESS_KEY_ID="$S3_ACCESS_KEY_ID" -e RCLONE_CONFIG_STORE_SECRET_ACCESS_KEY="$S3_SECRET_ACCESS_KEY" \
  rclone/rclone:1.71.1 sync /files store:artifacts
docker compose up -d --wait artifacts
```

`scripts/backup_smoke.sh` does each of these, alone and with compose, against a built image: it backs up an instance
with pages, versions, folders and grants, wipes it, restores it and reads every page back. No CI job runs it;
[development.md](../development.md#develop) shows how to run it by hand. To move the team to another instance
instead, see [Moving the team](README.md#moving-the-team).

## Build the image

In the package directory:

```bash
docker build -t string-artifacts .
```

The build typechecks the sources first. `docker buildx build --platform linux/amd64,linux/arm64 .` builds
both platforms the releases ship; the arm64 image needs no emulation, since only the build stages run
commands and they run on the builder's own platform.

## Releases

Each release is pushed to `ghcr.io/usestring/string-artifacts` for linux/amd64 and linux/arm64, tagged with its
version (`1.0.0`), its minor line (`1.0`), and `latest` for the newest. Every platform's image carries an SBOM
and SLSA provenance:

```bash
docker buildx imagetools inspect ghcr.io/usestring/string-artifacts:1.0.0 --format '{{ json .Provenance }}'
docker buildx imagetools inspect ghcr.io/usestring/string-artifacts:1.0.0 --format '{{ json .SBOM }}'
```
