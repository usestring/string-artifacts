# String Artifacts on a VM

The server under systemd, with SQLite and a directory on the machine's disk, or Postgres and a bucket
elsewhere, behind Caddy for TLS. This was written against Debian and Ubuntu; any Linux with systemd works the
same way.

## Install

As root. The service runs a copy of the repository in `/opt/string-artifacts`, and the clone it comes from stays
in `/opt/string-artifacts-source` for upgrades:

```bash
curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s bun-v1.4.4
useradd --system --home-dir /var/lib/string-artifacts --shell /usr/sbin/nologin string-artifacts
git clone https://github.com/usestring/string-artifacts.git /opt/string-artifacts-source
cp -r /opt/string-artifacts-source /opt/string-artifacts
cd /opt/string-artifacts && bun install --frozen-lockfile --production
mkdir -p /etc/string-artifacts
cp deploy/artifacts.example.toml /etc/string-artifacts/artifacts.toml
cp deploy/vm/string-artifacts.service /etc/systemd/system/
```

Edit `/etc/string-artifacts/artifacts.toml`: the two hosts, who the admins are in `[auth]`, and storage. People sign
in with an email address and a password by default; for a login provider, set it and its client there too. The example
keeps the database and files under `/var/lib/string-artifacts`, which systemd creates for the service and keeps
readable by it alone. Put the secrets in `/etc/string-artifacts/secrets.env`, readable only by root (systemd
reads it before dropping to the service's user):

```bash
cat > /etc/string-artifacts/secrets.env <<EOF
SIGNING_KEY=$(openssl rand -hex 32)
EOF
chmod 600 /etc/string-artifacts/secrets.env
systemctl daemon-reload
systemctl enable --now string-artifacts
```

The unit runs `bun src/cli.ts migrate` before each start, then the server on `127.0.0.1:8787`.
`journalctl -u string-artifacts` shows it listening, or the setting it lacks. With a login provider, add its
`AUTH_CLIENT_SECRET=` line to `secrets.env`.

## TLS

Point both hostnames at the machine, install Caddy, and use
[`deploy/vm/Caddyfile`](../../deploy/vm/Caddyfile) with your names. Caddy gets the certificates and passes
each request on with its `Host` header, which is how the server tells the two hosts apart, and the client's
address in `X-Forwarded-For`, which the example's `trust_proxy = true` believes for the per-address rate limits.
The server listens on `127.0.0.1` only, so nothing reaches it around Caddy.

## First admin and first key

Run a command as the service does, as its user with its settings and umask, so the files it touches stay the
service's alone. With password sign-in, the first one gives the first admin, whom `admin_rule` or `bootstrap_admins`
names, a password it prints once; the second makes a key:

```bash
as_service() {
  systemd-run --pty --wait --collect --uid=string-artifacts --working-directory=/opt/string-artifacts \
    -p UMask=0077 -p EnvironmentFile=/etc/string-artifacts/secrets.env \
    -E ARTIFACTS_CONFIG=/etc/string-artifacts/artifacts.toml /usr/local/bin/bun src/cli.ts "$@"
}
as_service set-password --email you@example.com
as_service mint-key --email you@example.com --scope write
```

## Upgrade

```bash
cd /opt/string-artifacts-source && git pull
rsync -a --delete --exclude node_modules /opt/string-artifacts-source/ /opt/string-artifacts/
cd /opt/string-artifacts && bun install --frozen-lockfile --production
cp deploy/vm/string-artifacts.service /etc/systemd/system/
systemctl daemon-reload
systemctl restart string-artifacts
```

The restart migrates first. Copying the unit again picks up the changes a release makes to it; keep your own in a
drop-in (`systemctl edit string-artifacts`), which the copy leaves alone. [Back up](#back-up-and-restore) before an
upgrade you might want to undo.

## Back up and restore

With SQLite and a directory, SQLite's `VACUUM INTO`, run by the Bun the install put in `/usr/local/bin`, copies
the database while the service runs, into a new file that replaces the last copy once it is whole. `rsync` copies
the files after it, so the copy of the files holds everything the copy of the database names. The parentheses run
it all under `umask 077`, so the copies are readable by root alone, and end the umask with them; left on in your
shell, it would make the code an upgrade puts in `/opt/string-artifacts` unreadable to the service:

```bash
(
  umask 077
  install -d -m 700 /var/backups/string-artifacts
  rm -f /var/backups/string-artifacts/artifacts.db.new
  bun -e 'new (require("bun:sqlite").Database)(process.argv[1], { readwrite: true }).run("VACUUM INTO ?", [process.argv[2]])' \
    /var/lib/string-artifacts/artifacts.db /var/backups/string-artifacts/artifacts.db.new
  mv /var/backups/string-artifacts/artifacts.db.new /var/backups/string-artifacts/artifacts.db
  rsync -a /var/lib/string-artifacts/blobs/ /var/backups/string-artifacts/blobs/
  if [ -f /var/lib/string-artifacts/signing-key ]; then cp -p /var/lib/string-artifacts/signing-key /var/backups/string-artifacts/; fi
)
```

To restore, stop the service, put both back, and start it:

```bash
systemctl stop string-artifacts
cp /var/backups/string-artifacts/artifacts.db /var/lib/string-artifacts/artifacts.db
rm -f /var/lib/string-artifacts/artifacts.db-wal /var/lib/string-artifacts/artifacts.db-shm
rsync -a --delete /var/backups/string-artifacts/blobs/ /var/lib/string-artifacts/blobs/
if [ -f /var/backups/string-artifacts/signing-key ]; then cp -p /var/backups/string-artifacts/signing-key /var/lib/string-artifacts/; fi
chown -R string-artifacts: /var/lib/string-artifacts
systemctl start string-artifacts
```

Keep `/etc/string-artifacts/secrets.env` with the copy: it holds `SIGNING_KEY`, from which every share link's
address is made. With no `SIGNING_KEY` there, the server keeps the one it made in `signing-key` beside the database,
which the commands above copy. With Postgres and a bucket, back up as [kubernetes.md](kubernetes.md#back-up-and-restore) does,
with `pg_dump` and an S3 sync.
