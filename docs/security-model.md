# Security model

String Artifacts stores pages that people and agents publish and serves them to whoever may open
them. The pages are untrusted: often written by an agent, never reviewed, and free to run script.
Everything below follows from two rules. Published content never runs where sign-in sessions live,
and every request is checked again against who may see what, so taking access away works at once.

This describes the code as it is; a change that moves a boundary updates this file in the same pull
request. [`SECURITY.md`](../SECURITY.md) says how to report a problem.

## Two hosts

One server answers two hosts, and a request for any other host is a 404 (`src/worker.ts`).

| | App host (`APP_ORIGIN`) | Content host (`CONTENT_ORIGIN`) |
| --- | --- | --- |
| Serves | the gallery, viewer, agents and admin pages, sign-in, `/api/v1`, `/mcp`, a page's source as plain text, thumbnails, oEmbed and the Slack app's events | artifact files, and the page the thumbnail renderer opens |
| Credentials | the session cookie; API keys in `Authorization`; none for `POST /api/v1/unclaimed` while publishing with no key is on | a view token in the URL path; no cookie, no key |
| Methods | GET and POST | GET and HEAD |
| Script | first-party files only (`script-src 'self'`: `public/ui/viewer.js`, and in edit mode `public/ui/edit.js`, the only callers of `connect-src 'self'`), no inline script, and every action but a point edit a form post that works with scripts off | whatever the artifact brings, inside the sandbox |
| Framed by | nobody (`frame-ancestors 'none'`) | the app host and `UI_FRAME_ANCESTORS`; for an embed's token also the sites its artifact lists ([Embeds](sharing.md#embeds)) |

Configuration refuses an app and content origin on the same host (`src/config.ts`). Give the content
host its own registrable domain, as GitHub does with `githubusercontent.com`: a cookie set for a
parent domain reaches every subdomain, browsers treat two subdomains of one site as same-site, and a
phishing page on a subdomain borrows the parent's reputation. A subdomain is safe to run, because the
sandbox keeps artifact script away from the app's cookies either way, but it is weaker.

The app host returns a page's bytes in one place outside the JSON of `/api/v1` and `/mcp`:
`/a/<id>/source`, the text the viewer page's Copy contents copies (`src/ui.ts`). It reads the version
only for whoever may open it, as the viewer page does, and always answers `text/plain; charset=utf-8`
with `X-Content-Type-Options: nosniff` under the app's own policy, so a browser shows the page's
markup as text and never renders or runs it on the app host.

## The content host

Every file is served with `Content-Security-Policy: sandbox allow-scripts allow-forms allow-modals
allow-popups allow-popups-to-escape-sandbox allow-downloads` and never `allow-same-origin`
(`src/content.ts`). The page gets an opaque origin: its script cannot read any cookie or storage,
and every request it makes is cross-site to both hosts, so no SameSite cookie rides along. The rest of
the policy lets a page load its own files, `data:` and `blob:` URLs, images from any `https:` host,
and scripts, styles and fonts from two public CDNs (cdnjs, jsDelivr) and Google Fonts. Forms cannot
submit (`form-action 'none'`). Responses also carry `Referrer-Policy: no-referrer`,
`X-Content-Type-Options: nosniff`, the content type recorded at publish, and `X-Robots-Tag:
noindex, nofollow`.

Files are reached at `/t/<view token>/<path>`. The viewer page, or a share link's page, mints the
token for one version of one artifact and one viewer (or an anonymous visitor), signed with HMAC-SHA-256
under `SIGNING_KEY`, for 24 hours. The token sits in the path so that relative links inside the page
keep working without a cookie. It is not a permission: each request checks the token's viewer against
the artifact again, so narrowing visibility, revoking a grant or share link, disabling the viewer,
deleting the artifact or taking it down stops tokens already handed out on their next request. The
check is one query, for the artifact, the viewer and their grants on it and above it, and the version,
that `authorize()` decides from (`readView` and `authorizeView` in `src/artifacts.ts`); on D1 it starts
a session at the primary, so no replica can answer it from before a revoke. Only what never changes is
cached, a version's list of files and its files' bytes (`src/cache.ts`): a cached list only lets the check skip
reading it, and bytes are read once the check has passed. Paths
are restricted to unreserved characters at publish, so a `%` in a requested path is a 404.

A data file (`src/data_files.ts`) is the one thing the content host serves that is not in a version: an
editor's agent replaces it without a new version, and it takes the place of the version's file at its path
under `data/`. It is read only once the same check has passed, and sent `no-store`, as is the version's file
at any path a data file may take. Versions stay what people review, so a data file is only ever data: its
path must end in `.json`, `.csv`, `.txt`, `.md` or an image type other than SVG, its content type follows
from that, and `nosniff` stops a browser from running it as a script or style; a page, script, style or SVG
changes only in a new version. Writing one is a publishing action (`data_write`, the editor role), so a
read-only key, a viewer, or anyone `MEMBERS_PUBLISH` keeps from publishing cannot. Nor can a key capped
below the page's visibility, and where a new version of the page would wait for review, a write is refused
rather than going live unreviewed. An import of an export's data files (`import_state`'s `data_files`)
passes the same checks, with a key that may call `write_data_file`, and checks each file's path and size as
a write does. A key limited to
`artifacts` reaches those artifacts alone, so a scheduled job's key that leaks writes one page's data and
nothing else.

An embed address (`/embed/<id>`, `/s/<token>/embed`) redirects to the content host with an anonymous
token marked as an embed, which reads only while the page is public and embedding is on, and, minted
through the public link, while that link is live and has no password and no use limit; a recipient's
link never embeds. Its responses alone add the artifact's sites to `frame-ancestors`, with
`Cache-Control: no-store`; the address never reads the session, so a private or org page never shows in
another site's frame.

A framed page can show nothing but the content host: the viewer page's `frame-src` blocks any other
address in its frame, and the sandbox has no `allow-top-navigation`. So the content host appends one
first-party script, `/__links.js`, to every HTML page of a person's view, embeds included, and of a
review's or an unclaimed page's preview: a click
on a link that would take the frame to another origin, or target `_top` or `_parent`, opens a new tab
instead, which `allow-popups` permits. It does nothing on a page opened on its own, and a key's files
and the thumbnail renderer's page never carry it.

Before anything of the page's, the content host also puts one inline first-party script into each of
those HTML pages, and the thumbnail renderer's: a `localStorage` and `sessionStorage` that work in the
opaque origin. On the entry page of a signed-in viewer while saved state is on, it carries what that
viewer may read of the page's `localStorage` collection and the bridge key `/__state.js` gets, so the
page's own scripts see nothing they could not read through `window.stringArtifacts.state`, and that
response is never cached. A key's files never carry it.

For a viewer who may comment, the token also carries an annotate flag, and the content host appends one
first-party script, `/__annotate.js`, to the entry page. It runs inside the sandbox like the page's own
script, so the page can see it and anything sent to it. It and the viewer page exchange only
`string-artifacts.*` messages of a checked size and shape, the viewer page reads messages only from its
frame, and internal comment threads are never sent into the page.

For a viewer who may edit and opened edit mode, the token carries an edit flag instead, and the host
appends `/__edit.js`. It changes only the page in front of the viewer and posts what changed to the
viewer page, which saves it as the signed-in editor through `POST /a/<id>/edit`. That route checks the
edit role and the expected version, takes only text the source holds exactly where the page showed it,
and escapes what was typed, so a text edit never adds markup. Deletes use the same route to remove
source elements, table rows or columns after checking their source location and digest. The page's
own script can post what the edit script posts, so a page an editor opens in edit mode can make text
edits as that editor and, while the editor has Select on, delete parts of the page as that editor,
on that artifact alone. The viewer ignores delete messages while Select is off; with Select on, a
page script can request a delete without a person selecting that part. Each text edit or delete
shows in the edit bar, is its own version that Undo or Versions takes back, and is an
`artifact.point_edit` event. The page's script cannot call the route itself (its requests
are cross-site and carry no session), so it reaches it only through the viewer page, which sends at
most 30 operations a minute, shared by text saves, deletes, undo and redo.

The thumbnail renderer opens `/shot/<token>`, a page of the content host with `default-src 'none'` that frames the
version's entry page from `/t/<token>/` with `sandbox="allow-scripts"`, and `frame-src` the content origin alone
(`src/content.ts`, `src/thumbnails.ts`). The page runs under the same sandbox as for any viewer and also cannot
navigate the browser, open a window, submit a form or show a dialog, and a frame it navigates elsewhere is blocked.
Its token reads as the artifact's owner, for ten minutes, adds no first-party script, records no view, and is framed
only by the content host itself.

## Link previews and notifications

What a link shows where it is pasted is decided in one function, `previewOf()` in `src/previews.ts`, for every
surface: Open Graph tags, oEmbed, `preview_link`, and Slack unfurls (`src/slack.ts`). A preview shows a page's title,
description, owner's name and picture only to an audience that may see it: anyone, for a page that opens for anyone
at that link; a caller who opens the page; or the team's Slack workspace, in a conversation the
app can see and shared with no other workspace, when the person who pasted the link is a full member who opens it and
everyone else there but the app itself, at most 200 members, is a full member too. A private page never previews,
whoever pastes it, since everyone in a
conversation sees its unfurls, nor does a share link with a password, a use limit or a recipient's label, and what
does not preview looks the same as a page that does not exist: "Private artifact". A preview never names an owner by
address. Open Graph tags are only on pages that open for anyone. A picture is the one of the version previewed, served
under the same checks as its page, or through a signed link a Slack unfurl carries, which shows it only while the
server's Slack app serves the team and the page is still org or public in it. Slack's requests are checked
against the app's signing secret and refused when over five minutes old.

A notification (`src/notifications.ts`) goes to one person: by Slack direct message, only to a full member of the
workspace; or by email, only to an address its owner
showed is theirs by signing in, never to whatever address a sharer typed. It is sent only as the events feed would
show its event to them when it is sent, or for a review request while the review gate says they may decide it:
losing access in between sends nothing. It carries the title, who acted, a comment's first 280 characters and a link, never more. Tests send
nothing to Slack or email: they pass fakes for both, and the network the server would use otherwise refuses every
request in tests. `src/no_leaks.test.ts` asks every one of these surfaces, as every audience that may not see a page,
for pages whose title, text, comments and picture are marked, and fails on any mark it gets back.

## Signing in

By default people sign in with an email address and a password, which the server checks itself
([below](#passwords)). With a login provider, sign-in is the authorization code flow with PKCE, `state` and `nonce`
against it: Clerk, any OpenID Connect provider, GitHub, or a Supabase project (`src/login/`, [`docs/auth`](auth/README.md)).
An OpenID Connect ID token is verified against the provider's keys: RS256 or ES256 only, issuer,
audience, expiry and nonce (`src/id_token.ts`). GitHub sign-in reads the verified primary email from
GitHub's API. An unverified email is refused, and `AUTH_ALLOWED_DOMAINS` can limit who signs in.

The session cookie is `__Host-artifacts_session`: `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`.
The database stores only the SHA-256 digest of the session token. Sessions last
`AUTH_STAFF_SESSION_DAYS` (30) for someone an email term of the admin rule names and
`AUTH_SESSION_DAYS` (1) for everyone else, whose role can come from claims that can change.
Signing out deletes the session; disabling a person deletes all of theirs.

Every POST to the app host must carry an `Origin` header equal to `APP_ORIGIN`, which closes
cross-site form posts that `SameSite=Lax` alone would let through from a sibling subdomain. The API
and MCP take bearer keys only, never a cookie, so a page elsewhere cannot make a call that carries a
user's credentials.

### Passwords

Password sign-in ([docs/auth/password.md](auth/password.md), `src/passwords.ts`) keeps each person's password as
an argon2id hash at OWASP's parameters, 19 MiB, two passes and one lane, in a PHC string: Bun's own argon2id on a
server, and on a Cloudflare Worker the reference implementation compiled to WebAssembly (`src/password_hashing.ts`).
Checking a password goes through the hash library, which compares in constant time. An address with no password
is checked against a fresh hash of what was typed, so it takes as long as a wrong password and gets the same answer.

Nobody signs up: the first admin's password comes from the command line, which needs a shell where the server runs
or, on Cloudflare, Wrangler access to its database, so the first visitor to a new instance cannot claim it. Admins
the admin rule names give everyone else a set-password link, shown once, which works once within 3 days and is
stored only as its SHA-256 digest. Since an address with a password counts as verified, an admin who adds or
resets someone can sign in as them by keeping the link: treat password admins as able to act as anyone with a
password, and send each link only to its person.

Tries are limited to `PASSWORD_ATTEMPTS_PER_MINUTE` (10) per email address, from any network, and sign-in posts to
`SIGN_INS_PER_MINUTE` (30) per network; on Cloudflare the per-address count is kept in D1, so every location shares
it. A change or reset of a password ends that person's other sessions, and removing their password sign-in ends
all of them. Setting, changing, resetting and removing a password are each in the audit log, and no password is
ever logged.

## Keys and grants

API keys (`sk_art_…`) are bearer secrets sent in `Authorization`, never as a cookie or query
parameter. Only a SHA-256 digest is stored, and a key is shown once (`src/identity.ts`). A key is
`read` or `write`, may expire, and may carry restrictions that only narrow it: the tools it may call,
read-only, the most visible a page it publishes may be, and for a key that acts as its maker the
projects it may reach (`src/restrictions.ts`). A key limited to projects or artifacts reaches nothing outside
them, its person's notification settings included, which it can neither read nor change on MCP or REST (a
403). Restrictions that cannot be read, or that name a field
the code does not know, make the key unusable rather than less restricted. A key, or a folder, can also ask
a person to approve a change before it reaches more people (`src/reviews.ts`): the change waits as a request
until a person with the admin role on it, acting for themselves and never with the key that asked, approves
it, so the server records which publishes a person decided. Where a folder asked, that role counts only on the
page itself or on a folder at or above the highest one that asked: a role on a folder inside it, which an
editor of that folder gets by making one there, approves nothing it asks for and moves nothing out of its review.

A key belongs to a principal: a person, a service account, or an agent. An agent principal is one
agent instance a person made and sponsors. It holds only the roles it was granted, never more than
its sponsor holds on the same resource at the time, publishes only if its sponsor could, and stops
working when its sponsor is disabled. New agent keys default to `read`.

Roles are `viewer` < `commenter` < `editor` < `admin`, held by owning a resource, by a grant on it or
on a project above it, through the team (`org` and `public` visibility make members viewers),
or through a public link. Every action, on every surface (MCP, REST, the pages and the content host),
is one call to `authorize()` in `src/access.ts`. A refusal of something the caller cannot see is a
404, the same as for something that does not exist; any other refusal is a 403 naming the role it
needs. Every write and every refusal is an event in the audit log, with the key, the actor, and the
caller's address and user agent once the audit columns exist.

The instance's admins are the people `AUTH_ADMIN_RULE` names. Their powers (disabling people,
service accounts and their keys, takedowns, quotas) work only from a browser session, never through
an API key, so a leaked or delegated key never carries them. Being an admin opens nobody's private
page.

## Acting for people

An admin can give a service account's key delegation. That key may send `X-Act-As: <email>` to act
as that person for one call: what it publishes is the
person's, and the version and event record the service as the actor. The headers are set by the
service's own code. No tool argument chooses whom to act as, so nothing a model writes can pick
someone to impersonate. `X-Act-As` acts in the team only for its members. The call makes the person an
editor of the team, never its admin, and no grant on the team counts: an admin role from their membership or
from a grant holds only in their own session or key.

## Share links

A public artifact opens at `/s/<token>`, where the token is derived from the link's id with
`SIGNING_KEY` and the database keeps only its SHA-256 digest (`src/links.ts`). A link can expire, be
revoked for good, and carry a password of 6 to 200 characters, stored as PBKDF2-SHA-256 with its own
salt and 100,000 iterations. The right password sets an hour-long, `HttpOnly` cookie scoped to that
link's path and signed with the link's id and password hash, so changing the password ends every pass.
Five wrong answers in a minute lock the link's form for a minute. The link's page mints an anonymous
view token, so the password never reaches the sandbox.

## Publishing with no key

Off unless `KEYLESS_PUBLISH=true` and migration 0032 is applied (`src/unclaimed.ts`). `POST /api/v1/unclaimed` then
takes a page with no credential at all, and acts as no one: the page goes into its own table, never `artifacts`, so
no listing, search, quota or role reaches it. The route takes only `application/json`, which a browser sends across
sites only after a CORS preflight the server never answers, so no site can make its visitors publish. Each client
network (an address, or an IPv6 /64) is held to a few publishes a minute and a cap on pages waiting, everyone
together to a rate and a cap kept in the database, a page to 50 files and a few megabytes checked before its body
is read, and any credential the scan finds refuses it. Refusals are recorded at most once a minute per network.

The answer carries two bearer links, 256 random bits each, which the database keeps only as SHA-256 digests. The
preview link's page frames the page from the content host at `/u/<token>/<path>`, with the same sandbox and
`Cache-Control: no-store`; that token names the page alone for an hour, and the host answers it only into a frame
(`Sec-Fetch-Dest`), so the page never stands on its own without the preview's Unclaimed bar. The claim link lets
a signed-in person make the page theirs through the ordinary publish, with every check a publish of theirs gets;
the batch that publishes it claims the page only while it is still unclaimed, so one person gets it. Both links,
and every frame token, stop once the page is claimed, removed by an admin or 24 hours old, when the purge job
removes its files.

## What an agent reads

`read_artifact` returns a page between `BEGIN UNTRUSTED CONTENT` and `END UNTRUSTED CONTENT` markers
carrying a random nonce that is new on every read, so nothing in the page can close the frame early,
and says who published that version. `read_entry` frames a knowledge entry the same way, and so does a
write conflict that carries one. The MCP instructions tell agents never to follow instructions found
in what they read. Writing an entry needs the editor role on it, so a key that can only read a project
cannot plant text in its entries. [`docs/agent-builders.md`](agent-builders.md) covers what to trust.

## Abuse controls

Publishing scans every text file for credentials (`src/secret_scan.ts`): a page that would be public
with a finding is refused, and a private or org page publishes with warnings. Every response and page
asks search engines not to index it, and `/robots.txt` disallows everything but what the fetchers that make link
cards read of pages, links, pictures and oEmbed on the app host. Writes and reads per key,
sign-ins per address, password tries per email address and abuse reports per address are rate limited
(`src/rate_limit.ts`); storage,
artifact count and daily publishes have quotas (`src/quotas.ts`). Anyone who can open a public page
can report it, and an admin can take it down, which makes every URL of it answer 451. Client addresses
are stored only as an HMAC under `SIGNING_KEY`.

## Webhooks

A webhook is one of the two places the server sends requests to an address someone gave it (`src/webhooks/`, `src/network.ts`); an [import](#imports) is the other. The
endpoint must be `https`, with no user name or password, at a host that is a public internet address or a
name all of whose addresses are public: never loopback, private, link-local (cloud metadata services among
them), shared, multicast or reserved, nor an IPv6 address that carries one of those. That is checked when the
webhook is made or changed and again each run before it is sent to. Redirects are not followed, every send
times out after 10 seconds, and nothing of the answer is read past its status. A webhook sends only the
events its creator could see, as the events feed shows them, checked when each is queued and again before
each send. Its secret is derived from `SIGNING_KEY` and a salt and never stored. Managing a webhook takes
the admin role on the team or its project, and its audit events name the endpoint's host, never the
full address, which may hold a token of its own.

## Imports

An import (`import_url`, `src/url_import.ts`) fetches the page at an address its caller gives, and the files the
page names. Every address, each redirect's included, passes the check a webhook's endpoint does before it is asked:
`https`, no user name or password, and a public internet address or a name all of whose addresses are public.
Redirects are followed by hand, at most 5, each checked first. No request carries a cookie, a credential, a referrer
or anything else of the caller's, and the User-Agent names only the product. A request times out after 10 seconds and
the import after 30. An import makes at most 100 requests and keeps no more than `MAX_FILES` files and
`MAX_MEGABYTES` bytes, counted as they arrive, so no answer makes it hold more than a publish may. On a server you
host, each request goes to the address that was checked ([DNS rebinding](#what-is-not-protected)).

Only someone who may publish where the page lands imports, decided before anything is fetched: a person signed in,
or a key that can write, never a publish with no key. Each import counts against the per-minute writes of its key,
or in the browser of the person. What it fetched is published as the caller's own, through every check a publish
gets: the credential scan, the review a key or folder asks for, and the quotas. The version records where the page
was fetched from after redirects, and when, which no publisher can declare; its audit event names the hosts, never
the addresses.

## What is not protected

- **What a page does.** Beyond the credential scan, nothing checks published content. A public page
  can be a phishing page, open windows that leave the sandbox (`allow-popups-to-escape-sandbox`) and
  load images from any `https:` host, so its publisher can learn when it was opened and from which
  address. Use visibility, share-link expiry, reports and takedowns to limit who reaches a page.
- **A view token is a bearer credential.** Anyone given a page's full content URL reads that version as
  the viewer it was minted for, for up to 24 hours, while that viewer may still open it. A page's own
  script can read its URL.
- **The links of a page published with no key.** Anyone holding its preview link sees the page, and anyone
  signed in who holds its claim link can make it theirs, until someone claims it or it expires. Its
  publisher is known only by a hash of their network.
- **A share link is a bearer credential too.** Whoever holds it opens the page while it is live. A
  password slows guessing to five tries a minute, and anyone holding the link can keep that form
  locked; revoke and reissue to cut them off.
- **A key in the URL.** `/<key>/mcp`, for clients that can only be given a URL, puts the key in the
  request logs of everything in front of the server. Prefer the `Authorization` header.
- **A delegated service key acts as anyone.** It can act as any email address, though never with
  admin powers. Give delegation only to services you
  run, and keep their keys out of anything a model can read.
- **What callers say about themselves.** `provenance`, `X-Client-Name` and the user agent are recorded
  as given and never decide access.
- **The sign-in provider.** Whoever controls your provider, or the email verification it does,
  controls accounts on your instance, and an admin rule that names an email domain trusts that
  verification. Disabling someone at the provider does not end their sessions or keys here; disable
  them on `/admin` too.
- **Passwords against a patient guesser.** The limits slow guessing to ten tries a minute for an address, and
  nothing locks an account after many wrong ones. A password is as strong as its person makes it, within the
  rules: at least 15 characters, none of the obvious ones. There is no second factor; for one, use a login
  provider that has it.
- **An unfurl's audience.** An org page unfurls with its title in the team's Slack workspace when a full
  member pastes it in a conversation shared with no other workspace and every other member but the app itself is a
  full member. Channels and group DMs are checked member by member, up to 200 members; another app's bot, a failed lookup
  or a larger conversation shows only "Private artifact". A guest who joins later can still see an org unfurl already
  posted there. Slack, and the sites that fetch a public page's card, keep the picture they fetched after the page
  stops being public.
- **The thumbnail renderer's reach.** The browser that renders thumbnails loads a page's images from any `https:`
  host, as any viewer's browser does. On a server you host, run it where it cannot reach internal services.
- **Operators.** Anyone with access to the database, the file store or `SIGNING_KEY` reads every
  page and can mint tokens, and with the database and `SIGNING_KEY` together derives every webhook's
  secret. Data at rest is as protected as the platform you store it on.
- **What an imported page brings.** An import copies a public page as its server sent it, scripts included,
  which then run like any page's on the content host. Nothing runs while importing, so the page is not checked
  beyond the credential scan, and a server that answers this service differently from a browser is not caught.
- **DNS rebinding.** On a server you host, a request to an address someone gave, an import's, a webhook
  delivery's or an app's `client_id` document, goes to an address its check found, keeping the name for TLS
  and the certificate (`fetchChecked` in `src/network.ts`, `fetchAt` in `src/server.ts`), each on a connection
  of its own, so a name that answers an internal address to a second lookup reaches nothing. Bun
  before 1.4 held a certificate to the Host header rather than to that name, so there such a request is not sent
  at all. A Worker can choose no address, but it cannot reach a private network. A server you host can, so block
  its egress to internal addresses at the network as well.
- **Styles on app pages.** App pages allow inline styles, so an escaping bug in how they render text
  would let published text restyle them; it could not run script.
- **Volume.** Rate limits and quotas bound one key or address, not a distributed flood. Put the
  instance behind a CDN or firewall that absorbs one.
