# String Artifacts on Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/usestring/string-artifacts&path=deploy/render/render.yaml)

The Blueprint, [`deploy/render/render.yaml`](../../deploy/render/render.yaml), is community-maintained: changes
to it are welcome as pull requests, and String does not support it the way it supports the Docker image.

## What it creates

| Resource | Type | Plan | Does |
| --- | --- | --- | --- |
| `string-artifacts` | web service, the image `ghcr.io/usestring/string-artifacts:latest` | `0.5c-512mb` | the app host: the gallery, sign-in, the API and MCP |
| `string-artifacts-content` | web service, the same image | `0.5c-512mb` | the content host: artifact pages, and nothing else |
| `string-artifacts-db` | Render Postgres 18 | `0.1c-256mb` | the records |

Each web service has an `onrender.com` address of its own, and the two are the app's two hosts
([Two hosts](README.md#two-hosts)), so a deploy needs no DNS. `onrender.com` is on the Public Suffix List, so
the two addresses are two sites to a browser. Both run the same server with the same settings: the content
service takes them from `string-artifacts`, and each applies the migrations the database lacks when it starts.

Files go to an S3-compatible bucket you bring, since Render has no object storage and a Render disk attaches to
one service. [Where files live](README.md#where-files-live) has the forms of `BLOBS_URL`.

## Before you deploy

You need a bucket and keys that can get, put, delete and list its objects, such as a Cloudflare R2 bucket and an R2
API token. People sign in with an email address and a password kept in the database, so sign-in needs nothing more
([docs/auth/password.md](../auth/password.md)).

## Deploy

Click the button, or in the Render Dashboard choose **New > Blueprint**, connect the repository and set the
Blueprint Path to `deploy/render/render.yaml`. Render asks for these, on `string-artifacts`:

| Prompt | Value |
| --- | --- |
| `BLOBS_URL` | your bucket, such as `s3://<bucket>?endpoint=https://<account id>.r2.cloudflarestorage.com&region=auto` |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | the bucket's keys |
| `AUTH_BOOTSTRAP_ADMINS` | your email address, which signs in as the first admin |

`SIGNING_KEY` is generated. Once it is live, give yourself a password in `string-artifacts`' Shell. It prints the
password once:

```bash
bun src/cli.ts set-password --email you@example.com
```

Open the app's address, sign in with that address and password, and add your team on `/admin`. Make a key for an
agent on `/agents`, or in the same Shell:

```bash
bun src/cli.ts mint-key --email you@example.com --scope write
```

To sign in through a login provider instead ([docs/auth](../auth/README.md)), add `AUTH_PROVIDER` and its OAuth
app's `AUTH_CLIENT_ID` and `AUTH_CLIENT_SECRET`, and `AUTH_ISSUER` for `oidc` or `clerk`, to both services'
environment, and register `https://<string-artifacts' address>/auth/callback` as the app's callback.

## Changing a setting

Set the shared settings on `string-artifacts`. Render copies them to `string-artifacts-content` on the
Blueprint's next sync, so after changing one, run **Manual Sync** on the Blueprint, or set the same value on both.
`SIGNING_KEY` must match on both: a content host with another one refuses every view link.

To use your own domains, add one to each service, set `APP_ORIGIN` and `CONTENT_ORIGIN` on both to the two https
origins, and with a login provider register the new callback. Turn **Auto Sync** off on the Blueprint first, since a sync sets the two
origins back to the `onrender.com` addresses.

## Upgrade

The services run the newest release, which a manual deploy of each service pulls, and the server applies the
migrations the database lacks before it takes requests. To hold one release, set the image to a version tag such as `ghcr.io/usestring/string-artifacts:1.0.0` on both services.

## Back up

Render keeps backups of paid Postgres instances ([Render's docs](https://render.com/docs/postgresql-backups)).
Copy the bucket with its provider's tools or `rclone`, and keep `SIGNING_KEY` with the copies
([Back up and restore](README.md#back-up-and-restore)).

## Validate the Blueprint

CI validates against the committed `deploy/render/render.schema.json` so a Render outage or schema change does
not break unrelated pull requests. From the package root, run:

```bash
bun scripts/paas_templates.ts check --render-schema deploy/render/render.schema.json
```

To refresh the snapshot deliberately, download `https://render.com/schema/render.yaml.json` to
`deploy/render/render.schema.json`, run the check above, and review the schema diff before committing it.
Running `bun scripts/paas_templates.ts check` without `--render-schema` checks against Render's live schema.
