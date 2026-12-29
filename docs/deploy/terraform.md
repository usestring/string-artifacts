# String Artifacts with OpenTofu or Terraform

[`deploy/terraform`](../../deploy/terraform) holds building blocks for the records, the files and the runtime on
each vendor, and four examples that put them together. Each works with OpenTofu or Terraform 1.9 or newer.

| Building block | Module |
| --- | --- |
| Records | [`records/d1`](../../deploy/terraform/modules/records/d1), [`records/rds`](../../deploy/terraform/modules/records/rds), [`records/cloud-sql`](../../deploy/terraform/modules/records/cloud-sql), [`records/neon`](../../deploy/terraform/modules/records/neon) |
| Files | [`files/r2`](../../deploy/terraform/modules/files/r2), [`files/s3`](../../deploy/terraform/modules/files/s3), [`files/gcs`](../../deploy/terraform/modules/files/gcs) |
| Runtime | [`runtime/cloudflare-worker`](../../deploy/terraform/modules/runtime/cloudflare-worker), [`runtime/ecs-fargate`](../../deploy/terraform/modules/runtime/ecs-fargate), [`runtime/cloud-run`](../../deploy/terraform/modules/runtime/cloud-run) |

| Example | Runtime | Records | Files | Hosts |
| --- | --- | --- | --- | --- |
| [`cloudflare`](../../deploy/terraform/examples/cloudflare) | Worker, with a Cron Trigger | D1 | R2 | two custom domains in your zone |
| [`aws`](../../deploy/terraform/examples/aws) | ECS Fargate behind an Application Load Balancer | RDS Postgres | S3 | a Route 53 zone, with an ACM certificate |
| [`gcp`](../../deploy/terraform/examples/gcp) | Cloud Run behind a global Application Load Balancer | Cloud SQL Postgres, on a private address | Cloud Storage | a Cloud DNS zone, or records you add |
| [`mixed`](../../deploy/terraform/examples/mixed) | Cloud Run behind a global Application Load Balancer | Neon | R2 | a Cloudflare zone, or records you add |

## Before you start

- **State.** It holds the database password, the bucket's keys, `SIGNING_KEY` and any client secret. Keep it
  in an encrypted remote backend, such as S3 with encryption or Cloud Storage, or turn on OpenTofu's state
  encryption; add the backend block to the example's `main.tf`.
- **Sign-in.** People sign in with an email address and a password by default
  ([The first admin's password](#the-first-admins-password)). For a login provider instead, an OAuth client there
  ([docs/auth](../auth/README.md)) whose redirect URI is `https://<app host>/auth/callback`.
- **The image**, for AWS and Google Cloud: a release of `ghcr.io/usestring/string-artifacts`
  ([docker.md](docker.md#releases)) or your own build, pushed where the runtime can pull it.

Each example takes the same settings: `app_host` and `content_host`, two different hosts; `settings`, every setting
that is not secret by its variable name in [the settings table](README.md#settings), such as `AUTH_BOOTSTRAP_ADMINS`;
and with a login provider, its client secret in `TF_VAR_auth_client_secret`. Copy `terraform.tfvars.example` to
`terraform.tfvars` and fill it in. The modules set the rest.

## How the outputs reach the server

Each records module outputs `secrets` and each files module `settings` and `secrets`, maps keyed by the setting
they hold, which the examples merge with yours and hand to the runtime. Secrets go to the vendor's secret store and
reach the server as environment variables; on Cloudflare they are Worker secrets.

| Setting | From | Secret |
| --- | --- | --- |
| `APP_ORIGIN`, `CONTENT_ORIGIN` | `https://` and `app_host` or `content_host` | no |
| `STORE_URL` | the records module | yes |
| `BLOBS_URL` | the files module | no |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | the files module: an IAM user's access key on AWS, a service account's HMAC key on Google Cloud, an account API token's keys on R2 | yes |
| `SIGNING_KEY` | 32 random bytes the runtime module makes | yes |
| `AUTH_CLIENT_SECRET` | `auth_client_secret`, when set | yes |
| `TRUST_PROXY` | `true` from the ECS module; `2` from the Cloud Run module, since Google's load balancer appends its own address after the client's | no |
| `MIGRATE_ON_START` | `true`, set by the ECS and Cloud Run modules | no |
| everything else | `settings` | no |

The URLs take the forms [Where records live](README.md#where-records-live) and
[Where files live](README.md#where-files-live) describe, with `?sslmode=require` on every `STORE_URL`. On
Cloudflare the Worker binds D1 as `DB` and R2 as `BLOBS` instead. ECS reads secrets from Secrets Manager under
`string-artifacts/<setting>`, and Cloud Run from Secret Manager as `string-artifacts-<setting>`; each names the
version just written, so a changed value starts new tasks or a new revision. Changing `SIGNING_KEY` signs everyone
out: replace it with `tofu apply -replace=module.runtime.module.settings.random_bytes.signing_key`.

## Cloudflare

Needs `CLOUDFLARE_API_TOKEN` with Workers Scripts, D1 and Workers R2 Storage write and Account Settings read on
the account, and Workers Routes and DNS write and Zone read on the zone. Terraform uploads a bundle that Wrangler
builds, so from the package directory:

```bash
bun install
bunx wrangler deploy --dry-run --outdir dist
cd deploy/terraform/examples/cloudflare
tofu init && tofu apply
```

Then apply the migrations from the package directory with the command the `migrate` output prints, give the first
admin a password as [Cloudflare's first admin](cloudflare.md#the-first-admin) does, open `app_origin` and sign in.
The database and the bucket are both `string-artifacts`, the names `wrangler.jsonc` binds, so Wrangler finds them.
Use Wrangler only to bundle, to migrate and to run that SQL: `wrangler deploy` or `bun run deploy` would replace the
Worker Terraform manages. The bundle's WebAssembly module, which hashes passwords, goes up beside `worker.js`.

To upgrade, pull, bundle again, apply, and migrate. The Worker runs the new code before the migrations, which it
allows for.

## AWS

Needs AWS credentials in the usual places and a Route 53 hosted zone holding both hosts. The example makes a VPC
of its own: the load balancer and the tasks in two public subnets, and the database in two private ones. Tasks get
public addresses rather than a NAT gateway; their security group admits only the load balancer, and S3 traffic
goes through a gateway endpoint.

```bash
cd deploy/terraform/examples/aws
tofu init && tofu apply
```

Tasks run on ARM64, which the release images carry; an image of your own needs `linux/arm64`, or set the ECS
module's `cpu_architecture` to `X86_64`. ACM validates the certificate through the zone, which takes a few minutes. Each task migrates the database and
checks the bucket before it takes requests, and the load balancer waits for `/ready`. The server signs its S3
requests with an IAM user's access key, since it does not read a task role's credentials.

To upgrade, set `image` to the new version and apply.

## Google Cloud

Needs Application Default Credentials (`gcloud auth application-default login`) and a project with billing; the
example turns on the APIs it uses. It makes a VPC network with private services access, so Cloud SQL has only a
private address, which Cloud Run reaches by Direct VPC egress.

```bash
cd deploy/terraform/examples/gcp
tofu init && tofu apply
```

Point both hosts' A records at the `ip_address` output, or set `dns_zone` to a Cloud DNS zone in the project and
the example adds them. Google issues the certificate once they resolve, which can take an hour; until then HTTPS
fails.

Cloud Run pulls only from Artifact Registry and Docker Hub, so the module pulls an image from anywhere else, such as
`ghcr.io`, through an Artifact Registry remote repository. It keeps one instance running with CPU always on, since
the scheduled jobs run inside it, and sets `MAX_MEGABYTES` to 22, since Cloud Run refuses a request over 32 MiB and
files arrive base64-encoded.

Google's load balancer adds its own address after the client's in `X-Forwarded-For`, so the module sets
`TRUST_PROXY` to 2 and the server takes the second value from the end, counting each client separately for the
per-address limits on sign-ins and abuse reports. An image built before `TRUST_PROXY` took a number refuses to
start with 2, so this module needs an image at least as new as itself.

To upgrade, set `image` to the new version and apply. Never set `image` to an older version than the module's.

## Mixed

Cloud Run as on Google Cloud, Neon for the records and R2 for the files. Needs Application Default Credentials,
`CLOUDFLARE_API_TOKEN` with Workers R2 Storage write and Account API Tokens write on the account (and DNS
write on the zone, with `cloudflare_zone_id`), and `NEON_API_KEY`. Set `cloudflare_zone_id` and the example
points both hosts at the load balancer, unproxied so Google can issue the certificate.

```bash
cd deploy/terraform/examples/mixed
tofu init && tofu apply
```

The R2 module makes an account API token that reaches this bucket's objects and nothing else; R2 takes the token's
ID as the access key ID and the SHA-256 of its value as the secret access key. Neon's provider is
[kislerdm/neon](https://github.com/kislerdm/terraform-provider-neon), which its author archived in September 2026
for an official `neondatabase/neon` that has no release yet. Once it does, change the `source` in
`modules/records/neon` and the example, then run `tofu state replace-provider kislerdm/neon neondatabase/neon`.

## The first admin's password

On AWS and Google Cloud, with password sign-in, the first admin, whom `AUTH_BOOTSTRAP_ADMINS` names, gets a password
from the command line in a clone, run against the database the example made. It needs only `STORE_URL`, which the
`store_url` output holds, and prints the password once:

```bash
bun install
STORE_URL="$(tofu -chdir=deploy/terraform/examples/mixed output -raw store_url)" \
  bun src/cli.ts set-password --email you@example.com
```

Neon, in `mixed`, takes connections from anywhere, so this runs from your machine. RDS in `aws` and Cloud SQL in `gcp`
have only private addresses, and their tasks no shell: run it from a machine in the example's VPC, such as a
short-lived VM, or sign in through a login provider instead. After that, admins add everyone else on `/admin`.

## Lock files and versions

Each example pins its providers' versions and commits OpenTofu's `.terraform.lock.hcl`, with hashes for Linux,
macOS and Windows. `terraform init` replaces its `registry.opentofu.org` entries with `registry.terraform.io`
ones for the same versions; commit that in your copy if you use Terraform. The modules accept any version in the
providers' current major release, so a root of your own can use them with its own pins, by path or as
`git::<repository>//deploy/terraform/modules/<module>?ref=<tag>`.

## Destroy

The `aws` and `gcp` examples keep the database and a bucket that holds files from being deleted. To remove
everything, set `deletion_protection = false`, apply, then destroy. RDS still takes a final snapshot, which you
delete yourself. An R2 bucket must be empty before Cloudflare deletes it.
