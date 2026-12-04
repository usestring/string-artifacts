#!/usr/bin/env bash
# Runs the services the Render Blueprint and the Railway template declare, one template at a time, under compose
# on this machine, and checks each end to end with scripts/smoke.ts: the app and the content host as two servers
# from the image, with their environments resolved from the template by scripts/paas_templates.ts, over Postgres
# and RustFS standing in for the platform's database and bucket. CI runs it on pull requests that touch the
# templates or the server, and before each release.
#
#   scripts/paas_smoke.sh <image>
#
# It needs Docker with Compose, curl and Bun. APP_PORT and CONTENT_PORT pick the two ports it publishes, 8787 and
# 8788 unless set.
set -euo pipefail

image="${1:?usage: scripts/paas_smoke.sh <image>}"
cd "$(dirname "$0")/.."
app_port="${APP_PORT:-8787}"
content_port="${CONTENT_PORT:-8788}"
work="$(mktemp -d)"
project=""

compose() { docker compose --project-name "$project" --project-directory "$work/$project" -f "$work/$project/docker-compose.yml" "$@"; }

cleanup() {
  if [ -n "$project" ]; then compose down --volumes >/dev/null 2>&1 || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

for platform in render railway; do
  echo "== $platform: the app and the content host as two servers, over one Postgres and one bucket"
  project="artifacts-paas-$platform-$$"
  bun scripts/paas_templates.ts mirror "$platform" "$work/$project" --image "$image" --app-port "$app_port" --content-port "$content_port"
  compose up -d --no-build --wait --wait-timeout 180 || { compose logs; exit 1; }
  key="$(compose exec -T app bun src/cli.ts mint-key --email smoke@example.com --scope write)"
  # The first admin's password, as docs/deploy/render.md and railway.md give it, from the app service's shell.
  password="$(compose exec -T app bun src/cli.ts set-password --email smoke@example.com </dev/null)"
  SMOKE_KEY="$key" SMOKE_PASSWORD="$password" bun scripts/smoke.ts --app "http://app.artifacts.localhost:$app_port" \
    --content "http://content.artifacts.localhost:$content_port" --email smoke@example.com || { compose logs; exit 1; }
  # The content host serves artifact pages and nothing of the app's.
  status="$(curl -s -o /dev/null -w '%{http_code}' "http://content.artifacts.localhost:$content_port/")"
  [ "$status" = 404 ] || { echo "the content host answered / with $status, not 404" >&2; exit 1; }
  compose down --volumes >/dev/null 2>&1 || { echo "compose down failed for $project" >&2; exit 1; }
  project=""
done
