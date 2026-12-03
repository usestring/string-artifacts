#!/usr/bin/env bash
# Backs up and restores String Artifacts on each target the way docs/deploy describes, and moves a team
# between them with the command line's export and import: the image alone on its volume, the image under compose
# with Postgres and RustFS, and the Worker under wrangler dev with local D1. Each time it fills an instance with
# pages, versions, folders and a grant, backs it up or exports it, wipes it, brings it back and reads every page back
# with scripts/transfer_check.ts. No CI job runs it, so run it by hand against an image built from the tree:
#
#   docker build -t string-artifacts . && scripts/backup_smoke.sh string-artifacts
#
# It needs Docker with Compose, curl, openssl, and Bun with this package's dependencies installed. It listens on
# ports 8787 and 8788, or SMOKE_PORT and SMOKE_WRANGLER_PORT.
set -euo pipefail

image="${1:?usage: scripts/backup_smoke.sh <image>}"
cd "$(dirname "$0")/.."
run="artifacts-backup-$$"
work="$(mktemp -d)"
port="${SMOKE_PORT:-8787}"
app="http://app.artifacts.localhost:$port"
wport="${SMOKE_WRANGLER_PORT:-8788}"
wapp="http://localhost:$wport"
cf="$work/cloudflare"

compose() { docker compose --project-name "$run" --project-directory "$work" -f "$work/docker-compose.yml" "$@"; }
wrangler() { (cd "$cf" && bunx wrangler "$@" --config wrangler.dev.json); }

stop_wrangler() {
  if [ -f "$work/wrangler.pid" ]; then
    kill -- "-$(cat "$work/wrangler.pid")" 2>/dev/null || true
    rm -f "$work/wrangler.pid"
    for _ in $(seq 1 30); do
      if ! curl -fs -o /dev/null "$wapp/health"; then return 0; fi
      sleep 1
    done
    echo "wrangler dev still answers on $wapp" >&2
    return 1
  fi
}

cleanup() {
  stop_wrangler
  docker rm -f "$run" >/dev/null 2>&1 || true
  for volume in "$run" "$run-restored" "$run-fresh" "$run-move"; do docker volume rm "$volume" >/dev/null 2>&1 || true; done
  if [ -f "$work/docker-compose.yml" ]; then compose down --volumes >/dev/null 2>&1 || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

cat >"$work/sign-in.env" <<EOF
AUTH_PROVIDER=github
AUTH_CLIENT_ID=smoke-client
AUTH_CLIENT_SECRET=smoke-secret
AUTH_BOOTSTRAP_ADMINS=smoke@example.com
APP_ORIGIN=$app
CONTENT_ORIGIN=http://content.artifacts.localhost:$port
EOF

wait_for() {
  for _ in $(seq 1 90); do
    if curl -fs -o /dev/null "$1/health"; then return 0; fi
    sleep 1
  done
  echo "no answer from $1/health" >&2
  return 1
}

start_alone() {
  docker run -d --name "$run" -p "$port:8787" -v "$1:/data" --env-file "$work/sign-in.env" "$image" >/dev/null
  wait_for "$app" || { docker logs "$run"; return 1; }
}

# A write key of owner@example.com, made an admin of the one team: a key minted for someone who never signed in acts
# in none, so the person is put in it as their sign-in would put them. "$@" runs bun in the server's container.
make_admin() {
  local key
  key="$("$@" bun src/cli.ts mint-key --email owner@example.com --scope write)"
  "$@" bun -e '
    const { Settings } = await import("./src/settings.ts");
    const { openStore } = await import("./src/store/open.ts");
    const store = openStore(Settings.load().require("STORE_URL"));
    const person = await store.first("SELECT id FROM principals WHERE email = ?", ["owner@example.com"]);
    await store.run("UPDATE principals SET organization_id = ? WHERE id = ?", ["team", person.id]);
    await store.run(
      "INSERT INTO grants (id, principal_id, resource_type, resource_id, role, granted_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ["grt_smoke_admin", person.id, "org", "team", "admin", person.id, new Date().toISOString()]
    );
    await store.close();' >&2
  printf '%s' "$key"
}

# The same person on a fresh local D1, an admin of the team as make_admin makes them, with a write key,
# printed on stdout.
make_cloudflare_admin() {
  local key now
  key="sk_art_owner$(openssl rand -hex 16)"
  now="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  wrangler d1 migrations apply DB --local >/dev/null
  wrangler d1 execute DB --local --command "
    INSERT INTO principals (id, kind, email, name, organization_id, created_at) VALUES ('usr_owner', 'user', 'owner@example.com', 'owner', 'team', '$now');
    INSERT INTO api_keys (id, principal_id, name, key_hash, prefix, scope, can_act_as, created_by, created_at)
      VALUES ('key_owner', 'usr_owner', 'smoke', '$(printf '%s' "$key" | sha256sum | cut -d' ' -f1)', '${key:0:13}', 'write', 0, 'usr_owner', '$now');
    INSERT INTO grants (id, principal_id, resource_type, resource_id, role, granted_by, created_at)
      VALUES ('grt_owner', 'usr_owner', 'org', 'team', 'admin', 'usr_owner', '$now');" >/dev/null
  printf '%s' "$key"
}

# wrangler dev rewrites every request to a route's host, so it runs a copy of wrangler.jsonc without routes, from a
# directory of its own that keeps its local D1 and R2 apart from the package's. setsid is the background job itself, so
# the pid recorded leads the process group stop_wrangler ends, workerd included, and no earlier server answers a check.
start_wrangler() {
  if curl -fs -o /dev/null "$wapp/health"; then
    echo "something already answers on $wapp" >&2
    return 1
  fi
  (cd "$cf"
    setsid bunx wrangler dev --config wrangler.dev.json --ip 127.0.0.1 --port "$wport" --inspector-port "$((wport + 1000))" \
      --compatibility-date 2026-07-21 --var "APP_ORIGIN:$wapp" --var "CONTENT_ORIGIN:http://127.0.0.1:$wport" --var SIGNING_KEY:smoke-signing-key \
      >>"$work/wrangler.log" 2>&1 &
    echo $! >"$work/wrangler.pid")
  wait_for "$wapp" || { cat "$work/wrangler.log" >&2; return 1; }
}

check() { SMOKE_KEY="$2" bun scripts/transfer_check.ts "$3" --app "$1" "${@:4}"; }
move() { ARTIFACTS_KEY="$2" bun src/cli.ts "$3" --url "$1" "${@:4}" >/dev/null; }

echo "== alone: copy the volume, wipe it, unpack the copy into a new one, read every page back"
start_alone "$run"
key="$(make_admin docker exec "$run")"
check "$app" "$key" seed --out "$work/alone.json"
docker stop "$run" >/dev/null
docker run --rm -v "$run:/data" -v "$work:/backup" alpine:3.20 tar czf /backup/volume.tgz -C /data .
docker rm "$run" >/dev/null
docker volume rm "$run" >/dev/null
docker volume create "$run-restored" >/dev/null
docker run --rm -v "$run-restored:/data" -v "$work:/backup" alpine:3.20 tar xzf /backup/volume.tgz -C /data
start_alone "$run-restored"
check "$app" "$key" verify --snapshot "$work/alone.json"

echo "== export the team, wipe the instance, import it into a fresh one, read every page back"
move "$app" "$key" export --out "$work/export"
docker rm -f "$run" >/dev/null
docker volume rm "$run-restored" >/dev/null
start_alone "$run-fresh"
fresh="$(make_admin docker exec "$run")"
move "$app" "$fresh" import --dir "$work/export"
check "$app" "$fresh" verify --snapshot "$work/alone.json"
docker rm -f "$run" >/dev/null

echo "== under compose: dump Postgres and copy the bucket, wipe both, restore them, read every page back"
cp deploy/compose/docker-compose.yml "$work/"
s3_secret="$(openssl rand -hex 16)"
{
  echo "ARTIFACTS_IMAGE=$image"
  echo "ARTIFACTS_PORT=$port"
  echo "COMPOSE_PROFILES=postgres,s3"
  echo "SIGNING_KEY=$(openssl rand -hex 32)"
  echo "POSTGRES_PASSWORD=$(openssl rand -hex 16)"
  echo "S3_ACCESS_KEY_ID=artifacts"
  echo "S3_SECRET_ACCESS_KEY=$s3_secret"
  cat "$work/sign-in.env"
} >"$work/.env"
rclone() {
  docker run --rm --network "${run}_default" --user "$(id -u):$(id -g)" -v "$work/files:/files" \
    -e RCLONE_CONFIG_STORE_TYPE=s3 -e RCLONE_CONFIG_STORE_PROVIDER=Other -e RCLONE_CONFIG_STORE_ENDPOINT=http://s3:9000 \
    -e RCLONE_CONFIG_STORE_ACCESS_KEY_ID=artifacts -e RCLONE_CONFIG_STORE_SECRET_ACCESS_KEY="$s3_secret" \
    rclone/rclone:1.71.1 "$@"
}
mkdir -p "$work/files"
compose up -d --no-build --wait --wait-timeout 180 || { compose logs; exit 1; }
key="$(make_admin compose exec -T artifacts)"
check "$app" "$key" seed --out "$work/compose.json"
compose exec -T postgres pg_dump -U artifacts --format=custom artifacts >"$work/artifacts.dump"
rclone sync store:artifacts /files
compose down --volumes >/dev/null 2>&1
compose up -d --wait postgres s3
compose exec -T postgres pg_restore -U artifacts -d artifacts --no-owner <"$work/artifacts.dump"
rclone sync /files store:artifacts
compose up -d --no-build --wait --wait-timeout 180 artifacts || { compose logs; exit 1; }
check "$app" "$key" verify --snapshot "$work/compose.json"
compose down --volumes >/dev/null 2>&1

echo "== under wrangler dev: back D1 up to SQL, wipe it, load the SQL into an empty one, read every page back"
mkdir -p "$cf"
for entry in src public migrations scripts node_modules package.json; do ln -s "$PWD/$entry" "$cf/$entry"; done
DEV_CONFIG="$cf/wrangler.dev.json" bun -e '
  import ts from "typescript";
  const { config, error } = ts.parseConfigFileTextToJson("wrangler.jsonc", await Bun.file("wrangler.jsonc").text());
  if (error) throw new Error(String(error.messageText));
  delete config.routes;
  await Bun.write(process.env.DEV_CONFIG, JSON.stringify(config));'
key="$(make_cloudflare_admin)"
start_wrangler
check "$wapp" "$key" seed --out "$work/cloudflare.json"
stop_wrangler
(cd "$cf" && scripts/d1_backup.sh DB "$work/d1.sql" --local --config wrangler.dev.json)
rm -rf "$cf/.wrangler/state/v3/d1"
wrangler d1 execute DB --local --file "$work/d1.sql" >/dev/null
start_wrangler
check "$wapp" "$key" verify --snapshot "$work/cloudflare.json"

echo "== from Cloudflare to Docker and back: export from wrangler dev, import into a fresh container, and the other way"
move "$wapp" "$key" export --out "$work/from-cloudflare"
start_alone "$run-move"
docker_key="$(make_admin docker exec "$run")"
move "$app" "$docker_key" import --dir "$work/from-cloudflare"
check "$app" "$docker_key" verify --snapshot "$work/cloudflare.json"
move "$app" "$docker_key" export --out "$work/from-docker"
stop_wrangler
rm -rf "$cf/.wrangler"
key="$(make_cloudflare_admin)"
start_wrangler
move "$wapp" "$key" import --dir "$work/from-docker"
check "$wapp" "$key" verify --snapshot "$work/cloudflare.json"
