# Supabase

Supabase is one of the engines a server can run on, and Supabase Auth one of the sign-in providers: its Postgres
keeps the records, its Storage keeps the files, and the same project can sign people in. Each is a choice of its own,
beside the others ([what each gives and costs](README.md#choosing-an-engine-and-sign-in)). On Cloudflare, Supabase
Auth can sign people in while the Worker keeps D1 and R2.

| | Cloudflare | A server: Docker, a VM, Kubernetes, Render, Railway |
| --- | --- | --- |
| Sign-in | Supabase Auth ([docs/auth/supabase.md](../auth/supabase.md)) | Supabase Auth |
| Records | D1 | Supabase Postgres |
| Files | R2 | Supabase Storage |

## One command

With a Supabase access token (supabase.com/dashboard/account/tokens) and `APP_ORIGIN` set, from a checkout of this repository:

```
SUPABASE_ACCESS_TOKEN=sbp_… SUPABASE_DB_PASSWORD=… bun src/cli.ts setup-supabase --project-ref <project ref> --methods google,email
```

To make the project instead, give `--organization <slug> --name artifacts --region eu-west-1` in place of
`--project-ref`. The command makes the database password and prints it in `STORE_URL`, the one place it shows.

It reads the project first and changes only what is missing:

| Part | What it does |
| --- | --- |
| Sign-in | adds `<APP_ORIGIN>/auth/callback` to Redirect URLs. On a project it made, it also turns on Confirm email and signs tokens with a new ES256 key. On an existing project it puts the ES256 key on standby and rotates to it only with `--rotate-signing-key`, since a service that checks tokens with the legacy JWT secret needs the project's JWKS after |
| Providers | `--oidc-identifier`, `--oidc-issuer` and `--oidc-client-id`, with the secret in `SUPABASE_OIDC_CLIENT_SECRET`, add a `custom:` OpenID Connect provider. `--saml-metadata-url` or `--saml-metadata-file`, with a `--saml-domain` for each domain, add SAML single sign-on (Pro plan and above) |
| Files | turns on Storage's S3 protocol and makes a private bucket, `artifacts` or `--bucket` |
| Records | migrates the `artifacts` schema, or `--schema`, through the session pooler, with `SUPABASE_DB_PASSWORD` or the password it made. A schema the Data API serves stops it |

It prints the server's settings as environment lines, or with `--json` a report: the project, the settings, what it
changed, the steps left for a person, and the problems, each with its fix. It exits 1 while a problem stands.
`--dry-run` reads and reports without changing anything, and a second run changes nothing. The Management API cannot
make Storage's S3 access keys, so the report always lists that step: **Storage → Settings → S3 Access Keys**.

Then `bun src/cli.ts check` asks the project whether sign-in can work: the key and `AUTH_ISSUER` reach it, Confirm
email is on, each method is on, and it publishes an ES256 or RS256 key.

### Ask your agent

```
Set up String Artifacts on my Supabase project <project ref>, following docs/deploy/supabase.md in
this repository. SUPABASE_ACCESS_TOKEN and SUPABASE_DB_PASSWORD are in the environment, and APP_ORIGIN is
https://artifacts.example.com. First run `bun src/cli.ts setup-supabase --project-ref <project ref>
--methods google,email --dry-run --json` and show me what it would change. Once I say go, run it without
--dry-run, put the settings it prints in the server's environment, and do each step it lists, telling me which
need me. Fix each problem the way it says, asking me before changing anything it says is mine to decide, run it
again until it reports none, and finish with `bun src/cli.ts check`.
```

## By hand

### Records

In the project's **Connect** dialog, copy the **Session pooler** string and add the schema:

```
STORE_URL=postgres://postgres.<project ref>:<database password>@aws-0-<region>.pooler.supabase.com:5432/postgres?schema=artifacts&sslmode=require
```

- **`?schema=artifacts`**: Supabase's Data API serves the `public` schema to anyone holding the project's publishable
  key, and these tables have no row-level security, so the server refuses a Supabase database without a schema or with
  `schema=public`. Leave `artifacts` out of **Project Settings → Data API → Exposed schemas**. `migrate`, or a start
  with `MIGRATE_ON_START=true`, makes the schema.
- **The session pooler, port 5432**: the direct connection, `db.<project ref>.supabase.co`, works too where the server
  has IPv6 or the project has the IPv4 add-on. The transaction pooler, port 6543, is refused: it does not keep a
  connection's schema for this server.
- The password makes the URL a secret: put it in the environment or in a file `STORE_URL_FILE` names.

An instance that already keeps its tables in Supabase's `public` schema stops at start once upgraded, naming this page.
Move the tables before adding `?schema=artifacts`, or the server starts empty in the new schema: with the server
stopped, run `create schema artifacts;` in the SQL editor, then `alter table public.<table> set schema artifacts;` for
each table its migrations made, `_migrations` among them. Or export the instance before upgrading and import it after
([Changing databases](README.md#changing-databases)).

### Files

In **Storage → Settings**, under **S3 Connection**, keep the S3 protocol on, note the endpoint and region, and make an
access key under **S3 Access Keys**. The key reaches every bucket and passes Storage's row-level security, so it belongs
on the server only.

```
BLOBS_URL=s3://artifacts?endpoint=https://<project ref>.storage.supabase.co/storage/v1/s3&region=<project region>
S3_ACCESS_KEY_ID=…
S3_SECRET_ACCESS_KEY=…
```

`migrate` makes the bucket, private, when it is missing; one you make yourself keeps **Public bucket** off. Storage
refuses `~` in a file's name, so the server stores it as `!`, which no name here holds, and turns it back when listing:
a file shows under its `!` name in the dashboard. Storage's upload limit (**Storage → Settings**, at most 50 MB on
the Free plan) caps each file before `MAX_MEGABYTES` does.

### All together

```
APP_ORIGIN=https://artifacts.example.com
CONTENT_ORIGIN=https://artifacts-content.example.com
SIGNING_KEY=…
STORE_URL=postgres://postgres.<project ref>:…@aws-0-<region>.pooler.supabase.com:5432/postgres?schema=artifacts&sslmode=require
BLOBS_URL=s3://artifacts?endpoint=https://<project ref>.storage.supabase.co/storage/v1/s3&region=<project region>
S3_ACCESS_KEY_ID=…
S3_SECRET_ACCESS_KEY=…
AUTH_PROVIDER=supabase
AUTH_ISSUER=https://<project ref>.supabase.co/auth/v1
AUTH_SUPABASE_PUBLISHABLE_KEY=sb_publishable_…
AUTH_SUPABASE_METHODS=google,email
AUTH_BOOTSTRAP_ADMINS=you@example.com
```

Then `bun src/cli.ts migrate` makes the schema, its tables and the bucket, and `check` tries the database, the bucket and
the project's sign-in, naming the setting to fix. The server checks its other settings when it starts.
The Render and Railway templates ask for an OAuth client: for Supabase sign-in there, delete `AUTH_CLIENT_ID` and
`AUTH_CLIENT_SECRET` after deploying and add the `AUTH_SUPABASE_` settings.
