# Operations

How the service runs and what its operator manages: the two hosts and the stores, caching, abuse controls,
analytics, page errors, the signing key, and export, backup and restore.

## Runtime

One Cloudflare Worker (`src/worker.ts`) serving two hosts:

- The app host (`APP_ORIGIN`, such as `https://artifacts.example.com`): the gallery, viewer, agents and admin
  pages, sign-in,
  the REST API (`/api/v1/...`), the MCP endpoint (`/mcp`) and its OAuth authorization server
  (`/oauth/...`, [OAuth connections](agents.md#oauth-connections)).
- The content host (`CONTENT_ORIGIN`, such as `https://artifacts-content.example.com`): artifact files only. Every response carries
  `Content-Security-Policy: sandbox …` without `allow-same-origin`, so artifact scripts run in an
  opaque origin and cannot read cookies, the browser's storage or the app's session; each HTML page gets a
  `localStorage` and `sessionStorage` of its own instead ([localStorage](state.md#localstorage)). Files are reached through
  `/t/<view token>/<path>`; the token is minted by the viewer page, or a share link's page, for one
  version and one viewer, lasts 24 hours, and access is re-checked on every request, so narrowing
  visibility or deleting revokes links already handed out, whatever is cached ([Caching](#caching)). Over MCP, `read_artifact` and `publish_artifact`
  mint one for the key that called them, for an hour ([MCP Apps](agents.md#mcp-apps)). A page published with no key is
  previewed through `/u/<token>/<path>` until someone claims it ([Publishing with no key](agents.md#publishing-with-no-key)).
  `/shot/<token>` is the page the thumbnail renderer opens ([Thumbnails and link previews](pages.md#thumbnails-and-link-previews)).

Records live in D1 (`migrations/`), file bytes in R2 under `artifacts/<id>/<upload>/<path>`.
`CONTENT_ORIGIN` is configurable, and the CSP's `frame-src` and `frame-ancestors` and every view-token
URL follow it.

### Two registrable domains when you host it yourself

Give the content host its own registrable domain (the `githubusercontent.com` pattern), not a
subdomain of the app's. Cookies set for a parent domain (`Domain=example.com`) reach every subdomain,
the content host included; browsers treat two subdomains of one site as same-site, so SameSite
cookies ride along on requests between them; and a phishing page on a subdomain borrows the parent
domain's reputation with users, mail filters and blocklists. The sandbox CSP keeps artifact scripts
out of the app's cookies either way, so a subdomain is safe to run, just weaker.
`public/` holds the String logo and brand fonts, served as static assets; [`NOTICE`](../NOTICE) names
the fonts' licenses.

No module touches D1 or R2 directly. Records go through `Store` (`src/store/store.ts`: `query`,
`first`, `run`, a transactional `batch`, and `hasTable` and `hasColumn` for code that must run
before a migration), and files through `Blobs` (`src/store/blobs.ts`: `put`, `get`, `delete`,
`list`). The Worker wraps its `DB` and `BLOBS` bindings in `D1Store` and `R2Blobs`. Another runtime
opens its own and passes them in the environment as `STORE` and `FILES`:

| Records | Files |
| --- | --- |
| `D1Store`, Cloudflare D1 | `R2Blobs`, Cloudflare R2 |
| `SQLiteStore`, a file through bun:sqlite | `FSBlobs`, a directory |
| `PostgresStore`, Postgres 14 or newer (CI runs 17) | `S3Blobs`, any S3-compatible bucket: AWS S3, R2's S3 API, Google Cloud Storage, RustFS, SeaweedFS, MinIO, Ceph, Backblaze B2 |

SQL is written once, in what SQLite and Postgres share, with `?` placeholders that the Postgres store
numbers. The few statements that differ are `Store` methods (`jsonValue`, `isUniqueViolation`,
`containsText`, and `searchArtifacts`, the [search](pages.md#search) each dialect does its own way). Title filters
use `containsText` rather than LIKE, whose pattern D1 refuses past 50 bytes.
Every migration in `migrations/` has a Postgres twin of the same name in `migrations/postgres/`, and
`src/migrate.ts` applies pending ones to SQLite or Postgres, recording each in `_migrations`; D1 is
migrated by wrangler instead. `S3Blobs` signs requests with Signature Version 4 over `fetch`, so it
runs on Workers as well as Bun, and falls back to one delete per key on a store without bulk delete.
Its credentials need to get, put, delete and list objects (`s3:ListBucket` included): without list,
AWS answers a request for a missing key with 403, which reads as an error rather than a missing file.

Two stores cannot hold everything R2 can. `FSBlobs` needs a case-sensitive filesystem: on macOS
APFS, Windows, or a Docker Desktop bind mount backed by either, `assets/Logo.png` and
`assets/logo.png` would overwrite each other, so the server refuses to start on one. MinIO hides a
file beside a folder of the same name, such as `docs` beside `docs/index.html`, which publishing
allows.

Anywhere but Cloudflare, `src/server.ts` runs the same Worker under Bun.serve over the stores
`STORE_URL` and `BLOBS_URL` name, and `src/cli.ts` checks the stores, migrates the database and mints keys.
[docs/deploy](deploy/README.md) has the settings and a guide each for Docker, Kubernetes, a VM,
a Cloudflare account of your own, and OpenTofu or Terraform on Cloudflare, AWS, Google Cloud or a mix of
vendors, and community-maintained templates deploy it on [Render](deploy/render.md) and
[Railway](deploy/railway.md) from a button. The Docker image needs only sign-in settings: by default it keeps
SQLite and the files on its `/data` volume, migrates at start and serves two `*.localhost` hosts.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/usestring/string-artifacts)
puts it on your own Cloudflare account ([docs/deploy/cloudflare.md](deploy/cloudflare.md)).

## Caching

A page's files are its version's, which never change once published, so the content host keeps them: each
version's list of files in memory, and the bytes of each file up to 4 MB in memory (`CACHE_MEGABYTES`, 32 on a
server and 8 on Cloudflare, keeping no file over an eighth of it) and, on Cloudflare, in the Cache API, which every
Worker in a data center shares.
Nothing else is cached. Who may open a page is decided again for every file: one query reads the artifact, the
person the view token was minted for with their grants on it, its projects and its team, and the version,
and `authorize()` decides from that as for every other read. So narrowing visibility, revoking a share link or a
grant, a takedown, deleting the page or disabling the viewer refuses the very next request, however warm the cache.
A file over 4 MB streams from storage each time. Every cache lets an entry go within a day, so the copy of a purged
file, which nothing serves, does not outlive it longer. Browsers still keep each file for an hour under its view
token's address.

`CACHE_DRIVER` is `memory` (the default), `none`, or on the server runtime `redis`, which also keeps the files in
Redis or Valkey (`REDIS_URL`), so every replica shares one cache, and keeps the per-minute rate limits there; without
Redis, or while it does not answer, those stay in the database, which replicas share already. It also decides how
page views are written ([Analytics](#analytics)): batched in memory, one by one with `none`, or through one Redis
list every replica drains in order, so a beacon one replica takes still finds the view another wrote. Give that server a
memory limit with an eviction policy (`maxmemory 512mb`, `maxmemory-policy allkeys-lru`), since every file stays a
day. A Worker refuses `redis`: on Cloudflare the rate limits are its rate-limiting bindings.

Each request reads D1 through a session (the Sessions API) whose first query goes to the primary, so it sees every
write made before it, a revoke included. With read replication turned on for the database, D1 may answer the rest
of the request's queries from a replica near the viewer that has caught up that far: the viewer page makes several,
a file of the page one.

## Abuse controls

Public links are what turns hosting into a phishing or malware host or a secret leak, so:

- **Secret scan** (`src/secret_scan.ts`). Every publish, whatever project it is filed in, reads the
  first 2 MB of every file that is not an image, font, audio, video, PDF or WebAssembly file, so a
  `.env` with no known type is read too.
  Pattern rules find AWS (`AKIA`, `ASIA`), Google (`AIza`), GitHub (`ghp_` and the other `gh?_`,
  `github_pat_`), Slack (`xoxa-`, `xoxb-`, `xoxp-`), Stripe live (`sk_live_`, `rk_live_`), OpenAI (`sk-`,
  mixed case with digits), Anthropic (`sk-ant-`) and String Artifacts (`sk_art_`) keys, PEM private-key
  blocks and JWTs. The entropy rule flags a base64 run of 32 to 128 characters above 4.0 bits per
  character, or a hex run above 3.0 (hex cannot exceed 4.0), within 40 characters of a word such as
  key, secret, token, password, credential, auth or bearer; a base64 run must mix upper case, lower
  case and digits, and data URIs and `sha384-` integrity digests are skipped. A finding is
  `{ path, line, kind, masked }`, with only the first four characters kept. A publish whose
  artifact ends up `public` with any finding is a 400 naming each one; there is no override. Every
  version opens once an artifact is public, so a settings change to `public`, or a publish that makes
  an existing artifact public, also scans every earlier version and refuses on any finding: the way
  out is a new artifact without the secret. A `private` or `org` publish succeeds,
  returns the findings as `warnings` (always present on a publish result, empty when clean) and
  records an `artifact.secret_warning` event.
- **No indexing.** Every app response and every content response carries
  `X-Robots-Tag: noindex, nofollow`, every page carries `<meta name="robots" content="noindex,nofollow">`,
  and `/robots.txt` disallows everything on both hosts, but for the fetchers that make link cards, which may read
  pages, links, pictures and oEmbed on the app host ([Thumbnails and link previews](pages.md#thumbnails-and-link-previews)),
  and for `/llms.txt` there, which any agent may read ([MCP](agents.md#mcp)).
- **Rate limits** (`src/rate_limit.ts`). A call over a limit is a 429 (REST adds `retry-after: 60`;
  MCP returns an `isError` result). Per key, write tools (publish, settings, delete) and read tools
  count separately, on MCP and REST together; a delegated key's calls share its bucket whoever they
  act for. Sign-ins (each `/auth/callback`, the step that calls the login provider, and each post of a password
  or set-password form) and abuse reports count per client address, which is `CF-Connecting-IP` and is stored only as an HMAC under `SIGNING_KEY`; a self-hosted
  server sets that header from the connection, or with `TRUST_PROXY` from the last `X-Forwarded-For` value (or the one that many values from the end, when it is a number). A
  page's saved-state calls count per artifact, all its viewers together ([Saved state](state.md#saved-state)). On
  Cloudflare each limit is a Rate Limiting binding (`ratelimits` in `wrangler.jsonc`, whose
  `simple.limit` is the number); a runtime without the binding keeps a leaky bucket in the database
  (`rate_limits`) sized by the var.

  | Limit | Default a minute | Binding | Var without the binding |
  | --- | --- | --- | --- |
  | Writes per key | 60 | `KEY_WRITES_LIMITER` | `KEY_WRITES_PER_MINUTE` |
  | Reads per key | 600 | `KEY_READS_LIMITER` | `KEY_READS_PER_MINUTE` |
  | Sign-ins per address | 30 | `SIGN_INS_LIMITER` | `SIGN_INS_PER_MINUTE` |
  | Abuse reports per address | 5 | `ABUSE_REPORTS_LIMITER` | `ABUSE_REPORTS_PER_MINUTE` |
  | Saved-state writes per artifact | 60 | `STATE_WRITES_LIMITER` | `STATE_WRITES_PER_MINUTE` |
  | Saved-state reads per artifact | 600 | `STATE_READS_LIMITER` | `STATE_READS_PER_MINUTE` |
  | OAuth client registrations per address | 10 | `OAUTH_REGISTRATIONS_LIMITER` | `OAUTH_REGISTRATIONS_PER_MINUTE` |
  | Device logins started per address, and codes tried per person and per address | 10 | `DEVICE_LOGINS_LIMITER`, bound in neither Wrangler file | `DEVICE_LOGINS_PER_MINUTE` |
  | Publishes with no key per network | 5 | `KEYLESS_PUBLISHES_LIMITER`, bound in neither Wrangler file | `KEYLESS_PUBLISHES_PER_MINUTE` |
  | Password tries per email address, signing in and changing one ([password sign-in](auth/password.md#limits)) | 10 | `PASSWORD_ATTEMPTS_LIMITER`, bound in neither Wrangler file | `PASSWORD_ATTEMPTS_PER_MINUTE` |

- **Quotas** (`src/quotas.ts`). A publish past a quota is a 413 naming it. The team's usage
  is counted at each publish, across all of its projects, from every artifact whose files are still
  stored, the trash included until the purge job removes them (Delete now frees an artifact on the
  next run), and each upload once, since a restored version shares its files; an artifact with no
  team counts against its owner. Admins override the first two for the team and the last
  per key in the Quotas section of `/admin`, and the event log records each change
  (`organization.quota`, `key.quota`). The daily quota is a leaky bucket in the database on every
  runtime, so 500 a day frees one publish every 173 seconds; it is spent in the publish's own batch,
  so a publish that fails spends nothing, and a changed quota applies to what was already used.

  | Quota | Default | Var |
  | --- | --- | --- |
  | `quota_bytes`, storage per team | 5 GB | `QUOTA_BYTES` (bytes) |
  | `quota_artifacts`, artifacts per team | 5,000 | `QUOTA_ARTIFACTS` |
  | `quota_publishes_per_day`, publishes per key | 500 | `QUOTA_PUBLISHES_PER_DAY` |

- **Report and takedown.** A public artifact's page links to `/report/<id>`, and a share link's page
  to `/s/<token>/report`, so a page that opens only through its link can still be reported by whoever
  holds the link. Anyone who can open the artifact can send one without signing in: a reason (up to 2,000 characters) and an optional
  email, stored in `abuse_reports` with a hash of the address. `/admin` lists open reports, which an
  admin dismisses or answers with a takedown, and has a form to take down any artifact by id or link.
  A takedown sets `artifacts.taken_down_at` and `takedown_reason`: the page, every content URL,
  `read_artifact` and `list_versions` answer 451, publishing and settings changes are refused, and
  the owner still sees it listed with the reason (`taken_down: { at, reason }` in summaries, the
  reason only for the owner) and can delete it. Reinstating clears both. `artifact.takedown` and
  `artifact.reinstate` events land in the log.

The scan, noindex and the Cloudflare bindings work from the deploy. Takedowns, reports, quotas and
the database buckets start once `0008_abuse.sql` is applied: until then there is no report
link, `/report/<id>` is a 404, quotas are not enforced and the database buckets allow every call.

## Analytics

An artifact's admins, its owner included, see how it is used: views, unique viewers, views per
version, median time on page, clicks and the links clicked most, views a day, the sites people came
from, browsers, and who in its team opened it. Views are their own table (`views`), never
events.

**What is recorded.** Each time the viewer page (`/a/<id>`) or a share link's page (`/s/<token>`)
mints a view token, it adds one row: the artifact and version, when, the referring site's host (none
for a click within String Artifacts itself), the browser family (Chrome, Safari, Firefox, Edge and so on, from the user agent), and either the
signed-in viewer or, for anyone else, `anon_hash`: an HMAC of their address and user agent under a
salt made from `SIGNING_KEY` and the day. The same visitor hashes alike all day and differently the
next, so unique anonymous visitors are counted once a day, and no address, user agent or cookie is
stored. A request whose user agent is a bot, a link preview, a script or a headless browser, or that
sends none, is not a view; the artifact's owner opening it is one, like anyone else's. The page never waits for
the row: its id goes in the token at once, and the row is written after the response (with
`CACHE_DRIVER`: together with the views and beacons that came within a second on a server, through Redis
for every replica, or one at a time with `none`). A write that fails is logged and skipped. The token gains a sixth segment, the view's id; five-segment tokens
minted before stay valid until they expire.

**The beacon.** When the content host serves an artifact's entry `index.html` of up to 2 MB to a token
with a view id, it adds one script before `</body>` (at the end of a page with none), every other byte as
published. Running in the sandbox, it counts clicks, records clicks on links to other hosts (address
and text, at most 50 a view), and measures how long the page is visible; whenever the page is hidden
or closed it sends what it gathered since it last sent, with `navigator.sendBeacon` to
`<content origin>/__beacon/<view token>`. That endpoint checks the token as every content request
does, adds the figures to the token's view, caps each one (a day of time, 100,000 clicks, 50 links,
500 characters of address, 100 of text, a 64 KB report) and answers 204. `connect-src` already
allows the content origin, so nothing changes on the app origin, which still runs no script.

- A page opts out with `<meta name="string-artifacts" content="no-beacon">`: it is served as
  published and its views are counted without time or clicks.
- A visitor whose browser sends `Sec-GPC: 1` or `DNT: 1` gets no beacon, and a report sent with
  either is dropped; the page's opening is still counted.
- `read_artifact`, `diff_versions` and every file but the entry `index.html` never carry it.

**Who sees what.** Only an artifact's owner may call `get_artifact_analytics(artifact_id, since?, until?)`, and only a
project's owner `get_project_analytics(project_id, include_children?, since?, until?)`, a read-only key
included, and whoever the owner lets in with `share_analytics(resource_type, resource_id, principal?, allowed?)`;
an admin role is not enough, and anyone else is refused, with a 404 when they cannot see it. A reader the owner
let in still needs to see the artifact or project, and gets no role on it. Only the owner chooses readers, and
with no principal `share_analytics` only lists them. Readers wait for migration 0033_analytics_readers.sql, and an
export leaves them behind. `since`
and `until` take dates or times as `list_audit_events` does, and by default cover everything kept.
Unique viewers are signed-in people, each counted once, plus anonymous visitors, each counted once a day. Signed-in viewers are named
only when they are in the team now; everyone else is counted and never named. A project's figures cover
its artifacts and, unless `include_children` is false, those of the projects inside it, with its ten
most viewed, and name nobody.

| Tool | REST |
| --- | --- |
| `get_artifact_analytics` | `GET /api/v1/artifacts/:id/analytics?since=&until=` |
| `get_project_analytics` | `GET /api/v1/projects/:id/analytics?include_children=&since=&until=` |
| `share_analytics` | `POST /api/v1/artifacts/:id/analytics/readers`, `POST /api/v1/projects/:id/analytics/readers` |

The viewer page has an Analytics menu for the artifact's owner and its readers, and a folder its own. The owner's
says only they and the readers listed see it, with Remove on each reader and a form to add one by email. Admin > Analytics (`/admin/analytics`) shows the team's admins its most viewed pages
(linked only where the page is not private or is theirs), all over the last 30 days, drawn as bars
in CSS with no script.

**In listings.** Each gallery card of a page whose analytics the viewer may read says "128 views · 41
people" over the same 30 days, and `list_artifacts` gives each such item `analytics: { days, views,
unique_viewers }`; nothing is added for anyone else, nor in the trash or on a page taken down. One
grouped query over `views` reads a page of rows, 90 at a time to stay within D1's 100 bound values, so a
gallery page of 48 is one query. `sort: views` ranks those pages by the same views and puts every other
page after them, so where a page sits never tells someone without analytics how often it was viewed. Its
rank is computed in SQL with `adminSQL` (`src/access.ts`), the admin role as `authorize` decides it, and
its cursor keeps the moment the first page was read, so views that come in while someone pages move no
page past it.

**Retention.** Views are kept `analytics_days` days: the team's own, which its admins set
under Admin > Analytics (an `organization.settings` event records each change; empty goes back to the default), or
`ANALYTICS_DAYS` (90; `[analytics] days` on a self-hosted server). The `purge-views` job in
`src/jobs.ts` deletes older ones, the shortest retention first, 500 at a time within ten seconds a run, and
the purge job deletes a purged artifact's views with its files.

Before `0018_views.sql` is applied, nothing is recorded, view tokens have five segments, no beacon is
injected, both tools and `list_artifacts` with `sort: views` answer 503, not enabled yet, no page shows
analytics, the gallery offers no Most viewed and reads `?sort=views` in the tab's default order, and `purge-views` skips.

## Page errors

An artifact's editors see what went wrong in its page as people viewed it: uncaught errors, unhandled
promise rejections and files that failed to load, so the agent that made the page can fix it and
publish again. They are their own table (`page_errors`), never events.

**What is reported.** Wherever the [beacon](#analytics) goes, an entry `index.html` of up to 2 MB served
to a token with a view id, the content host also adds a reporter where the page opens, after its
doctype, `<html>` and `<head>` and before the storage script ([localStorage](state.md#localstorage)), so it runs
before the page's own scripts. Neither adds a line, so every line of the page keeps its number; every
other byte is as published. It sends each distinct error once a load, at most ten, with
`navigator.sendBeacon` to `<content origin>/__errors/<view token>?at=…`, where `at` says where the
added scripts sit: its kind, message, file, line and column, and nothing about the viewer. Before it
sends, it takes out of the message and the file, as `…`, every value of three characters or more in the
page's fields, since a page's own messages and addresses can repeat what a viewer typed there; buttons,
checkboxes and radio buttons hold the page's own values and stay. That endpoint checks the token as every
content request does and answers 204, or 400 for a report over 8 KB or of another kind.

**What is kept.** Each report is recorded for its token's artifact and version. The view token, which
names the viewer, comes out of the message and the file, and so does any email address, each as `…`. A
file of the page becomes its path (`js/chart.js`), and another host's address, in the file or the
message, only its origin (`https://cdn.example.com`), since its path and query can hold what a viewer
typed. A column on the line where `index.html` opens loses the characters added there. Each version's
distinct errors are counted, with when each was first and last reported; an artifact keeps at most 100,
however many views report new ones at once, and one it has keeps counting. Messages are cut at 1,000
characters.

- A page opts out with `<meta name="string-artifacts" content="no-errors">`; `content="no-beacon
  no-errors"` turns off both.
- A visitor whose browser sends `Sec-GPC: 1` or `DNT: 1` gets no reporter, and a report sent with
  either is dropped.
- A view nothing records reports nothing: embeds, link previews, bots and pages opened with an API key.
- The sandbox gives a page no origin of its own, so the browser treats a script the page loads from its
  own files as another site's and hides what it throws: the report says only `Script error.`, with no
  file. A tag with `crossorigin` (`<script src="app.js" crossorigin>`) reports in full, as inline and
  module scripts always do.

**Who sees what.** `list_page_errors(artifact_id, version?)` and `GET /api/v1/artifacts/:id/errors?version=`
need the editor role, a read-only key included; anyone else is refused, with a 404 when they cannot see
the artifact. They list the newest first, each with `version`, `kind`, `message`, `source`, `line`,
`column`, `count`, `first_at` and `last_at`, and mark the result `untrusted: true`: a browser wrote every
field, and anyone who can view the page can send a report.

**Retention.** An error is kept 30 days after it was last reported: the `purge-page-errors` job in
`src/jobs.ts` deletes older ones, and the purge job a purged artifact's with its files. An export leaves
them behind. A worker from before 0037 does neither, so while one is deployed after 0037 is applied,
errors outlive their 30 days and a purge leaves the artifact's. Once this code runs again, the job
deletes the old ones at its next run and, within the hour, those of every artifact purged meanwhile.

### Before migration 0037

Until `0037_page_errors.sql` is applied, no page gets the reporter, `/__errors/` answers 404,
`list_page_errors` answers 503, not enabled yet, and `purge-page-errors` skips.

## The signing key

`SIGNING_KEY` signs view tokens, sign-in state and share-link password passes and uses, makes each share
link's token from the link's id, and each webhook's secret from its salt. Rotating it expires open viewer tabs, password passes and the day a spent use keeps a link open in a browser; share
links keep opening at their addresses, but their admins can no longer see them (`url: null`, and a
`public_url` without them) until they revoke and reissue them. It also salts anonymous visitors' hashes, so
on the day it changes each is counted twice. And every webhook's signatures change, so rotate each webhook's secret
and give its endpoint the new one.

## Export, backup and restore

Two ways to keep what is here, for two jobs. An **export** carries the team, for its admins,
from any instance to any other: Cloudflare to Docker, Kubernetes or a VM and back, or into a fresh
install. A **backup** of the database and the file store carries the whole instance, for its
operator; [docs/deploy](deploy/README.md#back-up-and-restore) has the commands for each target.

Copying a whole instance to another
through the API is not built yet.

### Exporting the team

`export_organization` (`POST /api/v1/org/export`, body `{ include_events, since }`) starts an export of
the caller's team. It needs the admin role on the team and a key that can write and
reaches the whole team: a read-only key, or one limited to projects, is refused. So is anyone
else, and the export and each refusal are recorded (`org.export`, `org.export.denied`). One runs at a
time per team, and ten a week.

An export holds every live artifact of the team with every version and its files, private
ones included, its projects, the live grants on the team, its projects and those artifacts,
and everyone they name. That makes it the one way a team admin reads someone else's private
page, which is why only its admins export and each export is recorded. An artifact in the trash or
taken down is left out and listed in `skipped`, as is a file the store had lost. Nothing secret
leaves: no key digest, session, share-link token or password hash. A version's `provenance` is all of
it for admins by the rule and its agent and model for anyone else, as reading it shows, and the same goes for the
provenance in events.

The export copies each version's files once, to `exports/<organization>/<export>/files/` in the file
store (a restored version names the version whose files it shares in `files_version`), then writes
`manifest.json` beside them. The call that starts it works on it for ten seconds, so a small
team's is done when it returns; each `get_export` works on it for ten seconds more, and the
scheduled jobs carry on with one that nobody follows. A step at a time, it resumes where the last one
stopped; five failed steps in a row fail it with the error. A file the file store has lost is left out
of its versions and named in `skipped`; more than 1,000 lost files fail the export.

Both answer its status and progress (`get_export` is `GET /api/v1/org/export/:id`), and once it is
done, `download`: `manifest_url`, and `files_url`, which `<artifact id>/<version>/<path>` completes for each
file. They are links on the content host, for whoever asked, for a day, and checked again on every
request: losing the admin role or being disabled ends them. Each file downloads as an attachment under
`Content-Security-Policy: sandbox`. Each set of links is an `org.export.download` event. An export and
its files are removed seven days after it was made, and a failed one at the next run; `get_export` then
answers `expired` and its links 410. Purging an artifact, when its trash window ends or on Delete now,
removes it from every export too: its files at once, and its place in the manifest at the export job's
next run.

The manifest (`format: string-artifacts-export`, `format_version: 1`) holds `organization` (its id,
name and settings), its `members` and their roles, `principals` (id, kind, email, name, an agent's type
and sponsor, and whether it is disabled),
`projects` (parents first, with `general` marking the team's General), `artifacts` with their
`versions` (each file's path, size and sha256, and a fork's `forked_from`), `public_mode`, `is_template`,
`comments_mode`, `state` (its saved-state rules), `entry` (a knowledge entry's `format`, `verified_at`,
`verified_by`, `verified_version`, `superseded_by` and `superseded_at`, null for a page; its claim stays
behind) and live public `share_link` (its expiry, whether it has a password, and its `max_uses`;
recipients' links stay behind), `grants`, `favorites` (stars on its artifacts and folders by people the manifest names for
something else), `comments` (the live threads and their replies, threads first), `state` (each artifact's
saved documents: its shared collections, and the own areas of the team's members, `owner_id` null
for a shared one; anyone else's own area is theirs alone and stays behind), with `include_events` the
`events` from `since` on (at most 50,000, oldest first; `events_window.truncated` says when there were
more), `skipped` and `counts`. Keys, sessions and passwords stay behind, with the other secrets.

### Importing the team

`import_organization` (`POST /api/v1/import/manifest`) brings an export's manifest into the caller's
team, in batches of its sections, for the team's admins who may publish
(`MEMBERS_PUBLISH`), with a key that can write and reaches the whole team; anyone else is refused
and recorded (`org.import.denied`). A key capped at a visibility imports no page more visible than that.
Each call does what fits in one Worker invocation and names the rest in `deferred`, to send again.

1. The first batch carries `format` and `format_version` and returns the `import_id` the rest pass
   (`org.import`).
2. `principals`: people are matched by email, and made, with no team, if they have never
   signed in; services by name, when one live service here has it; the system account is the system
   account; agents are made again for their sponsors, with no keys (`agent.import`), so their sponsors
   make new ones. What has no match keeps its history under the system account; an artifact it owned
   is owned by whoever imports, and its grants are left out. `members` join as `invite_member` makes
   them: someone who is a member already keeps their role.
3. `projects`, parents first: General is this team's General. A project whose name a live
   sibling here already has becomes that project only when their ids match (or it is General) and
   whoever imports may add to it; otherwise it is made as "Name (imported)" (`project.import`).
4. `artifacts` are staged: checked as publishing checks them, against this instance's `MAX_FILES` and
   `MAX_MEGABYTES` and the team's quotas (not a key's daily publishes), with at most 2,000
   versions and 2,000 files each. Each gets its id where that is free here and could have been made by
   this service, otherwise a new one, and an upload prefix for each set of files. Nothing staged is
   listed or served.
5. `import_file` uploads each file (REST: the raw bytes at
   `POST /api/v1/import/files/:artifact_id/:version/:path?import_id=`), whose size and sha256 must be
   the manifest's. It is scanned for secrets, and counts against the key's limit for reads, since an
   import sends thousands; sending the same bytes again changes nothing.
6. `commit: [ids]` writes each staged artifact whose files are all in, with every version, filed where
   it was or in General, as `artifact.import`. The call indexes it for search, as long as it has reads
   left of its 400; the scheduled index job indexes the rest. A public one with a file that looks like it holds a
   secret is imported private. A public one gets a new share link, as publishing gives one, and keeps
   its `public_mode`; one that opened only through a link gets a new one with that link's expiry, and
   none when that link had a password, which an import cannot carry, a use limit, whose spent uses it
   cannot carry, or was no longer live. A knowledge entry stays one, its verifier matched as history
   goes and what superseded it mapped to what this import brought in its place, whichever is committed
   first. A replacement the import never brings is dropped, which finishing the import notes; an import
   left to expire unfinished drops it without one. One whose versions lack their source comes in as a
   page, as it does on an instance before migration 0022, with a note.
7. `grants` come back on what the import made and on the team, as `grant.import`. They only
   add: a role someone holds here already stays as it is, a project that was here before keeps its
   grants, one on the team stops at editor, and an expired one is left out. `favorites` come
   back for matched people on what the import brought, and `comments` on the artifacts it brought, each
   thread before its replies, with their ids where those are free. `state` brings each artifact's saved documents back with
   its rules: who wrote each is matched as history goes, else the system account, and an own area comes
   only for someone matched here; a document this instance's limits leave no room for is left out with a
   note, and sending one again changes nothing.
8. `finish: true` ends it (`org.import.done`) and removes what was staged and never committed. An
   import nobody touches for a day expires the same way.

A folder's `review` setting comes with it, read as the strictest where a kind is one this server does not know.
Review requests are not exported: whoever asked asks again where the team now lives.

Events are counted and left out: an event stays where it happened, in the export. So do the
team's settings, which are its admins' to set where it now lives. Subscriptions are not
exported, nor are claims on knowledge entries: people and agents subscribe and claim again where it now
lives. Nor are webhooks, whose secrets this instance's `SIGNING_KEY` makes, or their deliveries: admins
add them again there, with new secrets. Nor are page errors, which pages report afresh there. `summary` counts what came and what did not, with a note for
each that did not.

### The command line

`bun src/cli.ts export` and `import` do all of this against any instance's API, with a write key in
`ARTIFACTS_KEY`:

```bash
ARTIFACTS_KEY=sk_art_… bun src/cli.ts export --url https://artifacts.example.com --out ./backup [--include-events] [--since 2026-10-01]
ARTIFACTS_KEY=sk_art_… bun src/cli.ts import --url http://app.artifacts.localhost:8787 --dir ./backup
```

`export` follows the export until it is done and writes `manifest.json` and every file under
`files/<artifact id>/<version>/<path>`, checking each one's size and sha256; on a filesystem that
ignores case it refuses an export with two files that differ only in case. `import` sends the
principals, projects, artifacts with their files, grants and favorites in batches, waiting out rate limits. Run
again on the same directory, either carries on where it stopped: `export.json` and `import.json` there
name the export and the import. Each prints a JSON summary on stdout.

### Before migration 0021

Until a person applies `0021_exports.sql`, `export_organization`, `get_export`,
`import_organization` and `import_file` answer 503, not enabled yet, the scheduled jobs skip exports
and imports, and purging works as before. The migration only adds tables.
