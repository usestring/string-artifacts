#!/usr/bin/env bash
# Runs the String Artifacts image the two ways docs/deploy/docker.md does, and checks each end to end with
# scripts/smoke.ts, signing in with the password set-password gives the first admin: alone on SQLite and a volume
# with only that admin set, and under compose with four .env files
# and the same docker-compose.yml: the bundled Postgres and RustFS, SQLite and a directory, and each bundled
# store beside an outside one, with only the bundled stores in use running. `check` must fail naming the setting
# for a wrong password or key, a missing bucket and an unreachable host. CI runs it on pull requests that touch
# the server and before each release.
#
#   scripts/docker_smoke.sh <image>
#
# It needs Docker with Compose, curl, openssl and Bun, and port 8787 free.
set -euo pipefail

image="${1:?usage: scripts/docker_smoke.sh <image>}"
cd "$(dirname "$0")/.."
run="artifacts-smoke-$$"
work="$(mktemp -d)"
app=http://app.artifacts.localhost:8787
content=http://content.artifacts.localhost:8787

compose() { docker compose --project-name "$run" --project-directory "$work" -f "$work/docker-compose.yml" "$@"; }
outside() { docker compose --project-name "$run-outside" -f "$work/outside/docker-compose.yml" "$@"; }

cleanup() {
  docker rm -f "$run" >/dev/null 2>&1 || true
  docker volume rm "$run" >/dev/null 2>&1 || true
  if [ -f "$work/docker-compose.yml" ]; then compose down --volumes >/dev/null 2>&1 || true; fi
  if [ -f "$work/outside/docker-compose.yml" ]; then outside down --volumes >/dev/null 2>&1 || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

# Password sign-in, the default, as the quickstart runs it: only the first admin named.
cat >"$work/sign-in.env" <<'EOF'
AUTH_BOOTSTRAP_ADMINS=smoke@example.com
EOF

wait_for_health() {
  for _ in $(seq 1 90); do
    if curl -fs -o /dev/null "$app/health"; then return 0; fi
    sleep 1
  done
  echo "no answer from $app/health" >&2
  return 1
}

# A write key, then the first admin's password, which signs in.
smoke() {
  SMOKE_KEY="$1" SMOKE_PASSWORD="$2" bun scripts/smoke.ts --app "$app" --content "$content" --email smoke@example.com
}

start_alone() {
  docker run -d --name "$run" -p 8787:8787 -v "$run:/data" --env-file "$work/sign-in.env" "$image" >/dev/null
  wait_for_health || { docker logs "$run"; return 1; }
}

echo "== alone, with nothing set: it stops and names the first admin it needs"
status=0
refusal="$(timeout 60 docker run --rm --name "$run" -v "$run:/data" "$image" 2>&1)" || status=$?
if [ "$status" -eq 0 ] || [ "$status" -eq 124 ]; then
  echo "it ran without sign-in settings instead of stopping" >&2
  exit 1
fi
grep -F "sign-in is not set up: set AUTH_BOOTSTRAP_ADMINS" <<<"$refusal" || { echo "$refusal" >&2; exit 1; }

echo "== alone, on SQLite and files on a volume, with only the first admin set"
start_alone
key="$(docker exec "$run" bun src/cli.ts mint-key --email smoke@example.com --scope write)"
password="$(docker exec "$run" bun src/cli.ts set-password --email smoke@example.com </dev/null)"
smoke "$key" "$password"
signing_key="$(docker exec "$run" sha256sum /data/signing-key)"

echo "== alone, in a new container on the same volume: the records, the password and the signing key are kept"
docker rm -f "$run" >/dev/null
start_alone
smoke "$key" "$password"
[ "$(docker exec "$run" sha256sum /data/signing-key)" = "$signing_key" ] || { echo "the signing key changed" >&2; exit 1; }
docker rm -f "$run" >/dev/null
docker volume rm "$run" >/dev/null

cp deploy/compose/docker-compose.yml "$work/"
postgres_password="$(openssl rand -hex 16)"
s3_secret="$(openssl rand -hex 16)"

# Replaces the last setup with one whose .env differs only in its storage lines, confirms only the services named
# run, checks the stores and runs the smoke test.
under_compose() {
  local expected="$1"
  shift
  # WHY: before .env changes, so that down sees the profiles the last setup ran.
  if [ -f "$work/.env" ]; then compose down --volumes >/dev/null; fi
  {
    echo "ARTIFACTS_IMAGE=$image"
    echo "SIGNING_KEY=$(openssl rand -hex 32)"
    cat "$work/sign-in.env"
    printf '%s\n' "$@"
  } >"$work/.env"
  compose up -d --no-build --wait --wait-timeout 180 || { compose logs; return 1; }
  local running
  running="$(compose ps --all --format '{{.Service}}' | sort | xargs)"
  [ "$running" = "$expected" ] || { echo "compose runs \"$running\", not \"$expected\"" >&2; return 1; }
  compose run --rm -T --no-deps artifacts check
  smoke "$(compose exec -T artifacts bun src/cli.ts mint-key --email smoke@example.com --scope write)" \
    "$(compose exec -T artifacts bun src/cli.ts set-password --email smoke@example.com </dev/null)"
}

# Fails unless `check`, in the running server's container with these settings in place of the .env's, exits
# non-zero and says `expected`.
check_fails() {
  local expected="$1"
  shift
  local settings=() output
  for setting in "$@"; do settings+=(-e "$setting"); done
  if output="$(compose exec -T "${settings[@]}" artifacts bun src/cli.ts check 2>&1)"; then
    echo "check passed with $*" >&2
    return 1
  fi
  grep -F "$expected" <<<"$output" || { echo "$output" >&2; return 1; }
}

echo "== under compose, with the bundled Postgres and RustFS"
under_compose "artifacts postgres s3" COMPOSE_PROFILES=postgres,s3 "POSTGRES_PASSWORD=$postgres_password" \
  S3_ACCESS_KEY_ID=artifacts "S3_SECRET_ACCESS_KEY=$s3_secret"

echo "== check names the setting that fails"
check_fails "STORE_URL postgres://artifacts@postgres:5432/artifacts cannot be reached" \
  STORE_URL=postgres://artifacts:wrong@postgres:5432/artifacts
check_fails "STORE_URL postgres://artifacts@nowhere.invalid:5432/artifacts cannot be reached" \
  STORE_URL=postgres://artifacts:wrong@nowhere.invalid:5432/artifacts
check_fails "BLOBS_URL s3://missing?endpoint=http://s3:9000&region=us-east-1 names a bucket that does not exist" \
  "BLOBS_URL=s3://missing?endpoint=http://s3:9000&region=us-east-1"
check_fails "BLOBS_URL s3://artifacts?endpoint=http://nowhere.invalid:9000&region=us-east-1 cannot be used" \
  "BLOBS_URL=s3://artifacts?endpoint=http://nowhere.invalid:9000&region=us-east-1"
check_fails "S3_SECRET_ACCESS_KEY is not the secret for S3_ACCESS_KEY_ID" S3_SECRET_ACCESS_KEY=wrong

echo "== the server runs the same check at start, and stops naming the setting"
# WHY: without migrating first, which would retry the refused bucket for a minute before the check runs.
if output="$(compose exec -T -e S3_SECRET_ACCESS_KEY=wrong -e MIGRATE_ON_START=false artifacts bun src/server.ts 2>&1)"; then
  echo "the server started with a wrong S3_SECRET_ACCESS_KEY" >&2
  exit 1
fi
grep -F "S3_SECRET_ACCESS_KEY is not the secret for S3_ACCESS_KEY_ID" <<<"$output" || { echo "$output" >&2; exit 1; }

echo "== under compose, alone on SQLite and a directory in its volume"
under_compose "artifacts" COMPOSE_PROFILES= STORE_URL=sqlite:///data/artifacts.db BLOBS_URL=file:///data/blobs

# A Postgres and a bucket in a project of their own, which the server reaches as host.docker.internal.
outside_password="$(openssl rand -hex 16)"
outside_secret="$(openssl rand -hex 16)"
mkdir "$work/outside"
cat >"$work/outside/docker-compose.yml" <<EOF
services:
  postgres:
    image: postgres:17
    environment: { POSTGRES_USER: outside, POSTGRES_PASSWORD: $outside_password, POSTGRES_DB: records }
    ports: ["5432"]
    healthcheck: { test: ["CMD", "pg_isready", "-U", "outside", "-d", "records"], interval: 2s, retries: 30 }
  s3:
    image: rustfs/rustfs:1.0.3
    environment: { RUSTFS_ACCESS_KEY: outside, RUSTFS_SECRET_KEY: $outside_secret }
    ports: ["9000"]
    healthcheck: { test: ["CMD", "curl", "-fs", "-o", "/dev/null", "http://127.0.0.1:9000/health"], interval: 2s, retries: 30 }
EOF
outside up -d --wait --wait-timeout 120 || { outside logs; exit 1; }
outside_postgres="host.docker.internal:$(outside port postgres 5432 | sed 's/.*://')"
outside_s3="http://host.docker.internal:$(outside port s3 9000 | sed 's/.*://')"

echo "== under compose, with the bundled Postgres and an outside bucket"
under_compose "artifacts postgres" COMPOSE_PROFILES=postgres "POSTGRES_PASSWORD=$postgres_password" \
  "BLOBS_URL=s3://files?endpoint=$outside_s3&region=us-east-1" S3_ACCESS_KEY_ID=outside "S3_SECRET_ACCESS_KEY=$outside_secret"

echo "== under compose, with an outside Postgres and the bundled RustFS"
under_compose "artifacts s3" COMPOSE_PROFILES=s3 "STORE_URL=postgres://outside:$outside_password@$outside_postgres/records" \
  S3_ACCESS_KEY_ID=artifacts "S3_SECRET_ACCESS_KEY=$s3_secret"
