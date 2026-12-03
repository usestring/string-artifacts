# String Artifacts on Railway

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/string-artifacts?utm_medium=integration&utm_source=button&utm_campaign=string-artifacts)

The template, [`deploy/railway/template.json`](../../deploy/railway/template.json), is community-maintained:
changes to it are welcome as pull requests, and String does not support it the way it supports the Docker image.

## What it creates

| Resource | Type | Does |
| --- | --- | --- |
| String Artifacts | service, the image `ghcr.io/usestring/string-artifacts:latest` | the app host: the gallery, sign-in, the API and MCP |
| String Artifacts Content | service, the same image | the content host: artifact pages, and nothing else |
| Postgres | Railway's Postgres 18, on a volume | the records |
| Files | a Railway bucket | the files |

Each service has a Railway domain of its own, and the two are the app's two hosts
([Two hosts](README.md#two-hosts)), so a deploy needs no DNS. `up.railway.app` is on the Public Suffix List, so
the two domains are two sites to a browser. Both run the same server with the same settings: String Artifacts
Content takes them from String Artifacts, and each applies the migrations the database lacks when it starts.

## Deploy

Make an OAuth app at your sign-in provider first ([docs/auth](../auth/README.md)); a GitHub OAuth app is the
quickest, and its callback URL can wait until you know the app's domain. Click the button. Railway asks for
these, on String Artifacts:

| Variable | Value |
| --- | --- |
| `AUTH_PROVIDER` | `github` unless you change it to `oidc` or `clerk` |
| `AUTH_ISSUER` | empty for `github`; the issuer URL for `oidc` and `clerk` |
| `AUTH_CLIENT_ID`, `AUTH_CLIENT_SECRET` | your OAuth app's client |
| `AUTH_BOOTSTRAP_ADMINS` | your email address, which signs in as the first admin |

The database, the bucket and `SIGNING_KEY` are made for you. Then register
`https://<String Artifacts' domain>/auth/callback` as your OAuth app's callback, open that domain and sign in. Make
a key for an agent on `/agents`.

## Changing a setting

Set settings on String Artifacts: String Artifacts Content reads each of its own from there. Deploy the
changes Railway stages to both services. To keep the files in another S3-compatible bucket, set `BLOBS_URL`,
`S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` to it ([Where files live](README.md#where-files-live)) and remove the Files bucket.

To use your own domains, add one to each service, set `APP_ORIGIN` and `CONTENT_ORIGIN` on String Artifacts to the
two https origins, and register the new callback.

## Upgrade

The services run the newest release; redeploying a service pulls it, and the server applies the migrations the
database lacks before it takes requests. To hold one release, set the image to a version tag such as
`ghcr.io/usestring/string-artifacts:1.0.0` on both services.

## Back up

Railway backs up the Postgres volume on the schedule you set on it
([Railway's docs](https://docs.railway.com/volumes/backups)). Copy the bucket over its S3 API with `rclone` or
`aws s3 sync`, and keep `SIGNING_KEY` with the copies ([Back up and restore](README.md#back-up-and-restore)).

## Publishing the template

The file is the template as Railway stores it. Once the image's first release is public, build it in Railway's
template composer from the file and publish it with [`overview.md`](../../deploy/railway/overview.md) as its
overview. The button above opens the template with the code `string-artifacts`; if Railway gives it another code,
change the button's link to match. Then check the published template matches:

```bash
bun scripts/paas_templates.ts check --railway <template code>
```
