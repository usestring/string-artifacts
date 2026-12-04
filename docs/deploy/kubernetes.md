# String Artifacts on Kubernetes

The Helm chart in [`deploy/helm/string-artifacts`](../../deploy/helm/string-artifacts) runs the server
behind a Service and, if you ask, an Ingress for both hosts. It can also start one Postgres pod and one RustFS
pod to try it out; for anything that matters, point it at a managed Postgres and bucket. You need Helm 3, a
cluster, and the image: a release of `ghcr.io/usestring/string-artifacts`, which the chart runs by default at the
version its `appVersion` names ([docker.md](docker.md#releases)), or your own build
(`docker build -t <registry>/string-artifacts .` in the package directory) pushed where the cluster can pull it. The
chart sets every setting itself, so the image's Docker defaults do not apply.

## Install, to try it out

Make the secrets once and keep them. The chart's Postgres and RustFS store their data on volumes that outlast the
release, and Postgres accepts only the password it started with; a new signing key signs everyone out. The first
command writes the secrets to `~/artifacts-secrets.yaml`, which only you can read and which sits outside the
checkout, so it is never committed. It leaves the file alone once it exists:

```bash
test -e ~/artifacts-secrets.yaml || (umask 077 && cat > ~/artifacts-secrets.yaml <<EOF
secrets:
  signingKey: "$(openssl rand -hex 32)"
postgres:
  password: "$(openssl rand -hex 16)"
objectStore:
  secretKey: "$(openssl rand -hex 16)"
EOF
)
helm install artifacts deploy/helm/string-artifacts --namespace artifacts --create-namespace \
  -f ~/artifacts-secrets.yaml \
  --set image.repository=<registry>/string-artifacts --set image.tag=<tag> \
  --set appOrigin=https://artifacts.example.com --set contentOrigin=https://artifacts-content.example.com \
  --set ingress.enabled=true --set ingress.className=<your ingress class> \
  --set postgres.enabled=true --set objectStore.enabled=true \
  --set 'config.auth.bootstrap_admins={you@example.com}'
```

Each pod first runs `bun src/cli.ts migrate` in an init container, which waits for Postgres and the bucket,
applies what the database lacks and creates the bucket. Then the server starts and `/ready` admits traffic.
The chart keeps `SIGNING_KEY` and the other secrets in a Secret it makes, and upgrades keep them. People sign in with
an email address and a password kept in the database ([docs/auth/password.md](../auth/password.md)): give yourself
yours, which it prints once, and sign in. To make a first API key, too:

```bash
kubectl -n artifacts exec deploy/artifacts-string-artifacts -c artifacts -- \
  bun src/cli.ts set-password --email you@example.com
kubectl -n artifacts exec deploy/artifacts-string-artifacts -c artifacts -- \
  bun src/cli.ts mint-key --email you@example.com --scope write
```

To sign in through a login provider instead ([docs/auth](../auth/README.md)), add its settings to the install:

```bash
  --set config.auth.provider=oidc --set config.auth.issuer=https://login.example.com \
  --set config.auth.client_id=<client id> --set secrets.authClientSecret=<client secret>
```

Without an Ingress, `kubectl -n artifacts port-forward svc/artifacts-string-artifacts 8787:80` reaches it;
set `appOrigin=http://localhost:8787` and `contentOrigin=http://127.0.0.1:8787` for that.

`helm uninstall` leaves the Postgres and RustFS volume claims behind, with the data in them, so the same
`helm install` with the same `~/artifacts-secrets.yaml` starts on that data again. To start empty instead, delete
the claims after uninstalling, then install again. Check their names with `kubectl get pvc`; for the release
`artifacts`:

```bash
helm uninstall artifacts --namespace artifacts
kubectl -n artifacts get pvc
kubectl -n artifacts delete pvc data-artifacts-string-artifacts-postgres-0 data-artifacts-string-artifacts-objectstore-0
```

## Production values

```yaml
image:
  repository: <registry>/string-artifacts
  tag: <tag>
appOrigin: https://artifacts.example.com
contentOrigin: https://artifacts-content.example.com
replicas: 2
config:
  auth:
    provider: oidc
    issuer: https://login.example.com
    client_id: string-artifacts
    admin_rule: "domain:example.com"
storage:
  files: s3://my-bucket?region=eu-west-1
secrets:
  # A Secret you manage, with SIGNING_KEY, STORE_URL (postgres://…), AUTH_CLIENT_SECRET,
  # S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY.
  existingSecret: string-artifacts
ingress:
  enabled: true
  className: nginx
  tls:
    - secretName: artifacts-tls
      hosts: [artifacts.example.com, artifacts-content.example.com]
```

`storage.records` and `storage.files` become `STORE_URL` and `BLOBS_URL`. With `existingSecret` they are set on
the pods as plain environment variables and take the place of the Secret's, so a `STORE_URL` with a password
belongs in the Secret, or its password in the Secret's `PGPASSWORD`. Everything under `config` lands in the
pods' `artifacts.toml`, by the section and key [the settings table](README.md#settings) lists, so it holds no
secret. More than one replica needs Postgres and a bucket: the chart refuses SQLite or a directory with
`replicas` above 1, as far as the values show; it cannot see what a Secret of yours names. With SQLite and a
directory on one replica, turn on `persistence` or the data goes with the pod. Each replica caches pages in its own
memory; to share one cache and the rate limits between them, run Redis or Valkey and set `config.cache.driver:
redis` with `secrets.redisURL` (or `REDIS_URL` in `secrets.existingSecret`) ([the settings](README.md#settings)).

The Ingress sends both hosts to the same pods with their own `Host` header, which is how the server tells them
apart. `trustProxy`, on by default, takes each client's address from the controller's `X-Forwarded-For` for the
per-address rate limits; turn it off if clients can reach the pods directly.

## Upgrade

```bash
helm upgrade artifacts deploy/helm/string-artifacts --namespace artifacts --reset-then-reuse-values --set image.tag=<new tag>
```

`--reset-then-reuse-values` (Helm 3.14 or newer) keeps the values you set and takes the new chart's defaults for
the rest; `--reuse-values` would keep the old chart's defaults as well.

New pods migrate before they start, and the old ones serve until the new ones are ready. An old pod waits
five seconds for the Service to stop sending it requests, then finishes the ones in flight. A pod that cannot
start, say on a bad setting, logs `cannot start` with the setting's name and leaves the old ones serving.
`migrateOnStart: false` stops the init container, for when you would rather run `migrate` yourself.

## Back up and restore

A managed Postgres and bucket have backups of their own, point-in-time recovery and object versioning, which are
the first thing to turn on. For a copy of your own, dump the database with `pg_dump` from anywhere that reaches it,
then copy the bucket with any S3 client, such as `rclone sync` or `aws s3 sync`:

```bash
pg_dump --format=custom "postgres://artifacts:…@db.example.com:5432/artifacts" > artifacts.dump
aws s3 sync s3://my-bucket ./artifacts-files
```

With the chart's own Postgres and RustFS pods (`postgres.enabled`, `objectStore.enabled`), run both through
the cluster:

```bash
kubectl -n artifacts exec artifacts-string-artifacts-postgres-0 -- pg_dump -U artifacts --format=custom artifacts > artifacts.dump
kubectl -n artifacts port-forward svc/artifacts-string-artifacts-objectstore 9000:9000 &
AWS_ACCESS_KEY_ID=artifacts AWS_SECRET_ACCESS_KEY=<objectStore.secretKey> \
  aws s3 sync s3://artifacts ./artifacts-files --endpoint-url http://127.0.0.1:9000
```

To restore, scale the server to zero (`kubectl -n artifacts scale deploy/artifacts-string-artifacts --replicas 0`),
load the dump into an empty database with `pg_restore --no-owner -d <database>` and the files with the same
sync in the other direction, then scale it back up; the init container migrates whatever the dump lacks. Keep the
chart's Secret, or yours, with the copy: it holds `SIGNING_KEY`. The procedure is the one
[docker.md](docker.md#with-compose) runs, which `scripts/backup_smoke.sh` checks against Postgres and RustFS.
