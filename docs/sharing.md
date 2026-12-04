# Sharing and roles

Who can open, change and share a page: the team and its admins, roles and grants, folders, share links and
embeds, and the audit log that records it all.

## Visibility

Each artifact has an owner, a stable link, an immutable version per publish, and a visibility. Every
artifact lives inside the team. The Share menu calls the visibilities Only me, My team and Anyone with the link:

| Visibility | Who can open it | Where it is listed |
| --- | --- | --- |
| `private` (default) | only the owner | only to the owner |
| `org` | signed-in members of the team | to members of the team, as shared, with who created it |
| `public` | anyone with one of its share links, signed in or not, and anyone with its address until a link is first revoked or protected ([Share links](#share-links)) | only to members of the team, like `org`, and in the favorites of whoever starred it |

Sharing with named people and agents is separate from visibility: a grant gives a role on an
artifact, or on a project and everything filed in it ([Roles and sharing](#roles-and-sharing)).
Listing everywhere (gallery, REST, MCP) is the viewer's own artifacts, the `org` and `public`
artifacts of the team, and what was shared with the viewer, and a `public` one is also listed in the favorites of
someone who starred it ([Gallery views and favorites](pages.md#gallery-views-and-favorites)). Opening follows the table and the
viewer's roles for admins too: an admin cannot open anyone's `private` artifact unless it was shared with them.

An artifact records its owner's team (`artifacts.organization_id`) each time its owner
publishes it and each time its visibility changes. An owner with no team can use `private`
or `public` only; `org` is a 400 for them. Who can publish a new version, restore an earlier one,
change settings, move, delete, restore from the trash or share it follows its roles; its owner is
always its admin, and the instance's admins get no more than anyone. Every write and every refusal
lands in the `events` table with who made it, and a visibility change records the team; the team's
admins read it as an audit log ([Team and audit](#team-and-audit)).

## Sign-in and roles

Sign-in is a login provider chosen by configuration ([docs/auth/README.md](auth/README.md)):
Clerk, any OpenID Connect provider (WorkOS, Auth0, Okta, Keycloak, Google), GitHub, or your own
Supabase project, with its emailed links, OAuth providers and SAML single sign-on. Who is an
admin, which email domains may sign in, session lengths and whether members publish are settings too, so
nothing about one deployment lives in the code. Everyone who signs in joins one team ([One team](#one-team)).

There is no landing page. A signed-out visit to any page but a public artifact is a redirect to
`/auth/login?return=<path and query>`, which goes on to the login provider and, once signed in, back to that
path: `/` is the gallery, `/a/<id>` the artifact. Artifact and `/s/<token>` share links
open the full view by default. Choose **Artifact details** (or add `?details` to either address)
for the toolbar and management controls; **Full view** returns to the artifact. A form post that finds no session goes the same
way, back to the page the form was on. A refused sign-in (an unverified email, a disabled account,
an expired or mismatched sign-in, an error from the provider) gets a page with the reason and a "Try
again" link instead, since redirecting it could loop. Signing out lands on `/signed-out`, a page
with a Sign in link that likewise never redirects on its own: sent to `/`, the browser would go back
through the provider, whose own session would sign it straight in again. Signing out of the provider is
the provider's job. A signed-in viewer who cannot open an artifact sees the not-found page, and
`/mcp` and `/api` answer a missing key with 401 JSON.

- **Admins** are the people `AUTH_ADMIN_RULE` names, such as everyone with a verified `example.com` address
  for `domain:example.com`; `whoami` reports their role as `staff`. They are the instance's admins, and
  there are no others. Admin powers (the `/admin` page's instance sections, service accounts and their keys,
  disabling people and their agents, takedowns, quotas and the event log there) work only from a browser
  session, never through an API key. Opening or deleting someone else's artifact is not one of
  them. They are the team's admins too, a role that, like that of a member made an admin, also works
  through their own key once their first sign-in has stored it; until then, the key of an admin an email
  term names acts as a member's. An admin role a `claim:` term gives is never stored, so it stays in the
  browser session ([Team and audit](#team-and-audit)).
- **Members** are everyone else with a verified email; `whoami` reports their role as `customer`. They
  hold roles like anyone. `MEMBERS_PUBLISH` is `true` by default; with `MEMBERS_PUBLISH=false` they hold
  nothing that publishes: they cannot publish or edit through
  the browser, REST or MCP, cannot make keys that act as them, and give people and agents the
  viewer role only. They can change the visibility of their own artifacts, delete them and restore
  them from the trash. Only admins and service keys publish then, so signing in does not
  let anyone host pages on your domain.
- **Sessions** last `AUTH_STAFF_SESSION_DAYS` (30) for someone an email term of the rule names, such
  as an `example.com` email, and `AUTH_SESSION_DAYS` (one) for everyone else, whose role can come
  from claims that can change; signing in again reads them afresh.
- **Service accounts** are created on `/admin` and belong to the team. Like people, they can hold roles on
  projects and artifacts, which is how a connector reaches private pages without `X-Act-As`.
- **Agents** and the **API keys** everyone uses are under
  [Agents and API keys](agents.md#agents-and-api-keys).

### Offboarding

When someone leaves, an admin must disable their person under `/admin`. This ends their
existing Artifacts sessions, refuses their API keys and delegated calls acting as them, disables
the agents they made and revokes those agents' keys for good, and blocks new sign-ins even if their
account at the login provider remains active. Deleting them at the provider prevents new sign-ins through it
but does not revoke existing Artifacts sessions or API keys, so disable the person in Artifacts as well. The
team's admins can also take someone out of the team under Admin > Team ([Team and audit](#team-and-audit));
the people the admin rule names are admins by the rule, so they leave through `/admin`.

### Services acting for people

An admin can give a service key delegation. It may then send `X-Act-As: <email>`, and the artifact
is owned by that person while the version and event record the service, which is how a service publishes
for members who do not publish themselves. The header is set by the service's
code, never by a model's tool arguments, so a prompt cannot pick whom to impersonate.

`X-Act-As` acts in the team for its members, and someone who never signed in or was invited is in none.

## Roles and sharing

Every action is one check, `authorize()` in `src/access.ts`, which MCP, REST, the browser pages and
the content host all make. A caller's role on an artifact, a project or the team is the
highest of:

- **ownership**: an artifact's owner and a project's creator are its admins. A project made inside
  someone else's stays its creator's only while they hold `editor` or more on a project above it, so
  taking that role away takes back the folders they made there too. The creator of a top-level
  project, or of a project made directly in General, keeps everything they made below it while they
  may add to the team's top level, as a member or with `editor` on the team, and
  only they move a project to the top level or directly into General;
- **a grant** (`share_resource`) on it or on a project above it: a role on a project reaches every
  artifact and project inside it, private ones included, and owning a project does too;
- **the team**: `org` and `public` visibility make every member of the team a viewer of it. A member is a
  viewer of every project of the team, an editor of its General project and of the team itself, so creates
  top-level folders, and its admin when their membership says so ([Team and audit](#team-and-audit)) or in
  a browser session the admin rule names. A grant on the team makes its holder a member with that role
  through their own session or key, as a membership's admin role does; a service acting for them with
  `X-Act-As` gets only a member's editor role in the team
  ([Services acting for people](#services-acting-for-people)). The team reaches no further: a team admin
  opens no one's private page and administers no one's folder, and an owner opens one only by sharing it,
  as an override ([Owners](#owners));
- **a public link**: `public` makes everyone a viewer, by the artifact's address until one of its
  share links is first revoked or protected, and only through its live links from then on ([Share links](#share-links)).

Roles are ordered, and each can do everything the one before it can:

| Role | Can |
| --- | --- |
| `viewer` | open, read and list; see versions and compare them |
| `commenter` | comment, on any artifact whose comments are not off ([Comments](collaboration.md#comments)) |
| `editor` | publish new versions, change the title and description, restore a version, read and write the page's saved data ([Saved state](state.md#saved-state)); write, claim and verify knowledge entries ([Knowledge base](pages.md#knowledge-base)); publish or fork artifacts into a project, create folders in it and move artifacts into it |
| `admin` | share, change visibility, manage share links, set who reads and saves the page's data, move, delete and restore from the trash; rename, move and delete a project; make either a template |

A key narrows what its holder may do and never widens it: a `read` key reads, and sees whom a
resource it administers is shared with, and does nothing else; [key
restrictions](agents.md#key-restrictions) narrow it further. With `MEMBERS_PUBLISH=false`,
publishing, forking and editing also need someone the admin rule names, a service, or an agent of either;
creating folders and filing one's pages in them is not publishing, so every member does it. Refusing
what the caller cannot see is the same 404 as for a missing artifact or project; any other refusal
is a 403 that names the role it needs. Every refusal is an event whose action ends in `.denied`:
`<artifact|project|org>.<action>.denied` (`artifact.publish.denied`, `project.file.denied` for
adding to a project, `project.fork.denied` for forking into one, `artifact.grants.denied` for
`list_grants`, `artifact.restore_from_trash.denied`, `artifact.purge.denied`, `artifact.template.denied`), `agent.read.denied` and `agent.manage.denied` for someone else's agent, and
`key.create.denied`, with `result: denied`, `deny_reason`, `needs` and the caller's `role` in its
detail, and since migration 0011 `result` and `deny_reason` in columns of their own. A key's
restrictions add `tool.call.denied` and `artifact.visibility.denied` ([Key restrictions](agents.md#key-restrictions)).

Sharing needs the admin role, except that anyone may give an agent they made any role they hold
themselves by ownership or a grant, never what membership or a public link gives them: on a project
membership's viewer role would pass on everyone's private pages in it, and a grant on a page would
outlast the visibility that opened it. A grant on the team stops at `editor`, and someone who
cannot publish gives `viewer` only. `share_resource` takes `principal: {
email }` for a person, whose row is made if they have never signed in, or `{ principal_id }` for an
agent, a service or a person, with a `role` and an optional `expires_at`; sharing again replaces the
role. `unshare_resource` takes it away: anyone can leave, and a sponsor can always take back what
their agent holds. `list_grants` shows a resource's admins who holds a role on it. Expiry and
revocation take effect on the next request: a call reads the caller's grants once, at its first check. Events: `grant.create`, with `replaces` when it replaced
a role and `override: "owner"` when an owner gave it, and `grant.revoke`.

An agent never gets more than its sponsor holds on the same resource when it acts, whoever granted
it the role, and what the agent made counts as its sponsor's own. Taking a role away from a person
takes it from their agents at once, and an agent's grant on something its sponsor can no longer open
does nothing until they can again. Its listings are bounded the same way.

`whoami` reports `grants: [{ resource_type, resource_id, name, role, via, expires_at }]`: the role the
caller's team gives it (`via: org`), then every grant it holds (`via: direct`); an agent's are
the roles it can use now, each at most its sponsor's, and none where its sponsor has none, as the
Agents page shows beside each role it was given. The
`list_artifacts` scope `shared` is every artifact the caller does not own but holds a role on through
a grant on it or on a project it is in, or by owning such a project; `all`
includes it.

Filing an artifact in a project, or moving it there, gives everyone with a role on that project that
role on it. A member publishes into General, the projects they made, and projects shared with them as
an editor, and creates folders in the same places whether or not they may publish. The gallery's Shared
with you tab lists what
`shared` does, and the folders shared with the caller, each with the caller's role and who shared
it.

### Owners

`AUTH_OWNERS` names a few people by email address (nobody by default) who hold a role above admin. An
owner who is an admin of the team may share any page of it with anyone, themselves
included, a private page they hold no role on too: `share_resource` with `as_owner: true` (REST: in the
body of `POST /api/v1/artifacts/:id/grants`), or Share beside Transfer under Admin > Pages.

- It is an ordinary grant. Its role, `expires_at` and review, where a key or a folder asks for one, work as
  for any other, and the page's admins take it back and its holder leaves as usual. Being named opens
  nothing: an owner reaches a page only by sharing it, with themselves too.
- It reaches only a page of the team, and only a person, an agent or a service by name: never a folder or
  the team.
- Only the person's own session or key uses it, and a key only when it may write and is not limited to
  projects; never an agent of theirs, nor a service acting for them with `X-Act-As`.
- Each use is a `grant.create` whose detail has `override: "owner"`, which Admin > Audit labels Owner
  override and the feed words as using the owner override, and the page's owner hears of it as a `shared`
  notification, whoever got the role ([Notifications](collaboration.md#notifications)).

The admin rule makes no one an owner, so being an admin by the rule gives no one this; and naming someone
who is not an admin of the team gives them nothing.

### Before migration 0009

Until a person applies `0009_principals_grants.sql`, `share_resource`, `unshare_resource`,
`list_grants`, `list_agents` and `create_agent` answer 503, not enabled yet; `/agents` offers only
keys that act as their maker; `whoami` reports only the team's role; `shared` lists
nothing; and every check decides as before roles: an owner, or a project's creator, is its admin,
`org` and `public` make members viewers, and a member creates and publishes in every project of
the team. The migration rebuilds `principals` under its own name, since SQLite cannot
widen its `kind` CHECK to take `agent`, and adds `grants`.

Before roles a project never changed who could open what it held, and from 0009 on owning one
reaches everything inside it. So the migration also moves every artifact filed under a project
someone other than its owner made (anywhere in its chain; General has no maker) to its
team's General project, deleted ones included, and records each move as the `system`
account's `artifact.move` with `{ from, to, reason }`. Nothing else changes where it is filed.

## Projects

Every artifact of the team is filed in a project: a folder of the team. Projects
nest up to 5 deep, and a name (up to 100 characters, no `/`) is used once among a project's live
siblings. The team has a General project, `prj_default_team`, made the first
time it is needed: a new artifact published without `project_id` lands there. General cannot be
renamed, moved or deleted. An artifact with no team is filed nowhere and behaves as it did before projects.

Moving, creating and deleting re-check the project inside the write, and record their event only
when it applied, so a project deleted or moved at the same moment never takes anything in.

Every member of the team sees all of its projects. Who creates and publishes in one, and who
opens what is filed there, follows [Roles and sharing](#roles-and-sharing): a project's admins, its
creator and anyone with the admin role on it or a project above it, rename, describe, move and
delete it, the last once it holds no live artifact or project. An artifact in the trash does not keep
its project from being deleted; restored after that, it comes back to General. An artifact moves
only to a project of the team, by one of its admins who may add to that project, and an
artifact's `project` is null for anyone who cannot see the project it is filed in, such as a
stranger opening a public link. A project shared with someone whose parent they cannot see is at the
top level of their `list_projects`.

`list_projects` and `read_project` tell the caller what it may do in each project, so an agent checks
before it publishes rather than trying:

- `role`: its role there, as every check reads it: ownership, grants on the project and the projects
  above it, its team's role, an agent's sponsor's cap, and nothing outside the projects its
  key is limited to. Null for none. A read-only key keeps its role; `can_publish` says it cannot write.
- `can_publish`: whether `publish_artifact` with this `project_id` is accepted, published or held for
  review. It needs the editor role, a key that can write and may call `publish_artifact`, MEMBERS_PUBLISH
  (or an admin by the rule, or a service), and a project of the team.
- `review_required`: whether that new private page waits for a person's review, because the key or a
  project in its path asks to review every publish. Never true where `can_publish` is false. Making a
  page more visible can also wait: the project's `review` and whoami's restrictions say which kinds.

Quotas and rate limits are not a project's, so they are not counted: a publish over one is refused with
413 or 429 saying which. The fields come from the listing's own query, with no query per project.
Before `0023_review_requests.sql`, `review_required` is false.

Every artifact summary carries `project: { id, name, path } | null`, where `path` is the names from
the top level down, joined with `/`. Events: `project.create`, `project.update` and
`project.delete`, with the `project_id` in the detail and no artifact, and `artifact.move` with
`{ from, to }`.

The gallery has a folder tree beside the tabs: `/?project=<id>` opens a folder, with a breadcrumb,
and lists what it and the folders inside it hold; New folder creates one there for its editors, and
a Share panel lets its admins give people and agents a role on it. The viewer page shows an
artifact's path and, for its admins, a Share panel and a Move to menu of the folders they may add
to.

Before `0007_projects.sql` is applied, every project tool and `project_id` argument is a 400
("Projects are not enabled on this deployment yet"), every `project` is null, the gallery shows no
folders, and everything else works as before. The migration files the team's existing
artifacts, deleted ones included, in its General project.

## Share links

A public artifact opens for anyone at its share link, `https://artifacts.example.com/s/<token>`.
Making an artifact public, with a publish or `update_artifact_settings`, gives it one, its **public
link**, and every summary carries `public_url` beside the unchanged `url`, for anyone who can read the
artifact: the live public link, or `url` while the artifact still opens by its address, or null when
nothing opens it for everyone. Managing links needs the admin role; reading `public_url` does not. An
artifact has one live public link at a time. Making it private leaves its links waiting, and they open
it again once it is public.

**Recipients' links.** A link made with a `label`, 1 to 60 characters naming whom it is for, is one more
way in beside the public link, so an owner can give each outside recipient a link of their own, each
with its own expiry, password and use limit, revoked alone. A page holds up to 50 live links. They never
show as `public_url`; only the artifact's admins list them.

The token is 22 characters of an HMAC of the link's id under `SIGNING_KEY`: the table keeps only its
SHA-256 digest (`share_links.token_hash`), and the service can still show the address to the
artifact's admins.

**Two modes.** Every artifact starts in mode `id`, which every artifact published before links keeps:
`/a/<id>` opens a public artifact for anyone, as it always has, so nothing shared so far breaks. The
first revoke of one of its links, or the first link given a password, an expiry or a use limit,
switches it to mode `link` for good: from then on people with no role on it open it only through its
live links, and `/a/<id>` refuses them like a private page, a sign-in redirect when signed out and a 404
when signed in. Its owner, its team's members and everyone it is shared with keep `/a/<id>`.
The switch is what makes a protection hold: the page a link opens names the artifact's id in its frame,
so in mode `id` a recipient could otherwise open `/a/<id>` past the password, the expiry and the limit.
A link with only a label protects nothing and leaves the mode as it is. Links given a password or an
expiry before this switch came in left their artifacts in mode `id`, and no migration moves them:
`/a/<id>` still opens such an artifact past its link until an admin saves the link's password, expiry
or limit again, or revokes one of its links.

**Revoke and reissue.** `revoke_share_link` turns a link off for good: it answers 410, a page that
names nothing about what it opened. With `reissue: true`, which the Links panel offers first, a new
link replaces it in the same write, keeping its label, password and use limit, with every use unspent,
and its expiry while that is still ahead. Without one, nothing opens the artifact through it again.

**Expiry.** Each link has its own `expires_at`, set when it is made or later, and answers 410 from that
moment. An expired link opens again once given a later expiry; a revoked one never does. Making a new
public link replaces one that expired, which stays `expired` in the list, or one that was used up: an
admin's revoke shows as `revoked`.

**Use limit.** `max_uses`, 1 for a single use and at most 10,000, caps how many browsers a link opens
for. A use is the page shown to a browser that holds none of the link's uses: it spends one, in one
guarded `UPDATE … RETURNING` so opens at the same moment never spend more than the link has, and sets
`__Secure-artifacts_use`, an HttpOnly cookie for `Path=/s/<token>`, signed with the link's id, for a day.
That browser's reloads, and the page's own files, spend nothing more. On a link with a limit, a GET of
`/s/<token>` shows an Open button and only its post, or the password form's, spends a use, so a link
preview or a mail scanner fetching the address spends nothing. Once `uses` reaches `max_uses` the link
is `used_up` and answers 410 like a revoked one, except to the browser that holds its use, until the
link is revoked or expires. Raising or clearing the limit opens it again. A link with no limit counts
its uses the same way, one a browser a day, not every page load. A use opens the page itself, not only
the address: the frame it loads reads the page for its day, so whoever the recipient hands the frame's
own address to can read it too until the link is revoked or expires.

**Password.** A link can carry a password of 6 to 200 characters, stored as PBKDF2-SHA-256 with its own
salt and 100,000 iterations, the most Cloudflare's WebCrypto allows. Its page asks for it before it
shows anything of the artifact, and the right answer sets `__Secure-artifacts_link`, an HttpOnly cookie
for `Path=/s/<token>`, signed with the link's id and password hash, for an hour. Changing or removing
the password ends every pass made before. Five wrong answers within a minute lock the form for a
minute from the fifth (429), whatever is typed; the count is kept on the link (`failures`,
`failures_since`), and each answer takes its try before it is checked, so answers sent at once share
the five. The lock is the link's, so anyone holding the link can keep it locked by guessing; revoking
and reissuing gives the people it is meant for a new one.

**A password sent apart.** `generate_password: true` on `create_share_link` or `update_share_link` makes
a random 80-bit password, four groups of four letters and digits from Crockford's base32 (no `i`, `l`,
`o` or `u`), such as `7k2m-qx9h-3pc4-v8nt`. The call returns it once, as `generated_password` beside
`url`, and the MCP text says to send it apart from the link; the Links panel shows it once in its own
box with its own Copy button. Only its PBKDF2 hash is kept, and the events record `generated: true`,
never the password.

**The frame follows its link.** A link's page mints a view token bound to that link, its id where a
viewer's would be, so a password never reaches the sandbox. The content host serves it while that link
is neither revoked nor expired, however many of its uses are spent, since the token came from a use:
revoking one recipient's link, or its expiry, stops the page it opened at once and leaves the others.
The artifact leaving `public` stops every one of them. An anonymous token minted before links were bound
reads an artifact in mode `link` while its public link is live.

| Tool | REST | |
| --- | --- | --- |
| `create_share_link(artifact_id, label?, expires_at?, max_uses?, password?, generate_password?)` | `POST /api/v1/artifacts/:id/links` (201) | without a label, a public link for a public artifact that has none (409 when it has one); with one, a recipient's link; 400 when it is not public. Returns the link, the artifact's `public_mode` and any `generated_password` |
| `list_share_links(artifact_id)` | `GET /api/v1/artifacts/:id/links` | up to 100 links: the live ones first, then the others not revoked, then the revoked, each newest first, with `url`, `label`, `state` (`live`, `expired`, `used_up` or `revoked`), `expires_at`, `password`, `uses`, `max_uses` and `last_used_at`; and the artifact's `public_mode` and `public_url` |
| `update_share_link(link_id, expires_at?, password?, generate_password?, max_uses?, label?)` | `PATCH /api/v1/artifacts/:id/links/:link_id` | `""` or null clears the expiry or password, 0 or null the use limit; omitted leaves it; a label renames a recipient's link |
| `revoke_share_link(link_id, reissue?)` | `POST /api/v1/artifacts/:id/links/:link_id/revoke` (body `{ "reissue": true }`) | `{ revoked, reissued, public_mode }` |

All four need the admin role on the artifact and a key that can write, since a listed link is itself a
way in. A link of an artifact the caller cannot see is the same 404 as one that never was, and on REST
so is a link of another artifact than the path's. The viewer page's Links panel gives the owner and the
artifact's admins the same: every link not revoked, the public link first, with its address to copy, and
under Change its expiry in UTC, its password (typed or generated), its use limit, and revoke and
reissue; a form for a public link while the page has no live one; a form for a recipient's link, which
starts at a single use with a generated password, a typed one winning; and the links revoked before. On
a page that opens only through its links, a new link, a reissue, and a later expiry, no password or a
higher or no use limit each let more people in, so a key or a folder that asks for review ([Review
before a page reaches more people](collaboration.md#review-before-a-page-reaches-more-people)) has them refused, since a
link cannot wait for review; someone who may approve them makes them in the browser. Narrowing a link,
and any link of a page that still opens by its id, goes ahead.

Events: `link.create`, with `label`, `max_uses`, `generated` and `public_mode: link` when it switched the
mode, and `replaces` when it replaced a revoked, expired or used-up link; `link.update`, with the new
`expires_at`, `label` and `max_uses`, `password: set | changed | removed` (and `generated`), never the
password, and `public_mode` when it switched; `link.revoke`, with `reissued` and `public_mode`;
`link.use` for each use spent, with `uses`, `max_uses` and `label`; and `link.denied` for a visit to a
revoked, expired or used-up link or a wrong password, with `deny_reason` and `status`. The `system`
account records a use or a refusal for an anonymous visitor, with `visitor: anonymous`. Since anyone
can ask for a dead link as often as they like, a revoked, expired or used-up link logs at most one
denied visit a minute; for the same reason any link with no limit logs at most one use a minute,
while its `uses` still counts every one. A refused link tool call is `artifact.links.denied`.

### Before migration 0027

Until a person applies `0027_link_limits.sql`, an artifact has one link at a time as before; `label` and
`max_uses` on the link tools answer 503, not enabled yet; and the Links panel has no form for a
recipient's link and no use limits. Generated passwords, the switch to mode `link` for a protected link,
the frame bound to its link, and uses counted a browser a day with their `link.use` events need no new
column and work at once. The migration adds `share_links.label` and `share_links.max_uses`, empty for
every link, and replaces `share_links_unrevoked` with `share_links_public`, which keeps one unrevoked
link without a label an artifact. Code from before it runs on it until someone makes a recipient's
link, since it joins every unrevoked link: roll back past it only once those are revoked.

### Before migration 0013

Until a person applies `0013_share_links.sql`, a public artifact opens at `/a/<id>` for anyone as
before and its `public_url` is that address; the four link tools answer 503, not enabled yet; `/s/…`
is a 404; and the viewer page has no Links panel. The migration adds `share_links` and
`artifacts.public_mode`, `id` for every artifact, so nothing opens differently until an admin first
revokes a link. An artifact made public before it has no link until one is made, and keeps opening by
its address.

## Embeds

A public artifact can be shown inside another site, such as a doc, a wiki or a customer portal, with an
iframe. Embedding is off until an admin of the artifact turns it on with `update_artifact_settings`
`embed_sites` (also `PATCH /api/v1/artifacts/:id`), or the viewer page's Embed panel:

- `embed_sites` lists origins, such as `https://docs.example.com` or `https://*.example.com`, http or
  https only and at most 20, checked by the rule `UI_FRAME_ANCESTORS` follows; `["*"]` is any site and
  `[]` turns embedding off. A site shown inside another site needs both listed: the browser checks
  every frame above the page, not only its parent.
- Turning it on or adding sites needs the page public (the same call may make it public) and a key
  that may make a public page (its visibility cap); turning it off or removing sites never does.
- Every summary carries `embed: { sites, url, snippet }` for readers with a role on the artifact, null
  while embedding is off and for someone whose only access is its public address. `snippet` is an
  iframe of `url` to paste into the sites; `url` and `snippet` are null while nothing opens the page
  for everyone.

**The address.** `/embed/<id>` while the page opens by its id, its public link's `/s/<token>/embed` once
it opens only through its links. Either answers a 302 to the content host with a view token minted for
that load and marked as an embed, bound to the link in the second form, so no app page is ever framed
and no app chrome shows. A wrapper page on the app host would break where a site sandboxes its iframe
without `allow-same-origin`: the wrapper's origin is then opaque, and `frame-ancestors` refuses the page
inside it. An embed token's responses carry `frame-ancestors` with the artifact's sites after the app
origin and `UI_FRAME_ANCESTORS`, read on every request, and `Cache-Control: no-store`; every other
token's carry neither.

**Who sees it.** An embed never reads the session, so it shows public pages only, and to everyone: by id
in mode `id`, through the live public link in mode `link` while that has no password and no use limit,
neither of which an embed can ask for or count. A recipient's link never embeds. A private or org page
never shows in an embed, signed in or not, and its address is the same 404 as a page that never was. The
sandbox is the content host's as everywhere, without `allow-same-origin`, whatever the embedding site's
iframe says. A site list is where the owner wants the page to appear, not an access control: anyone with
the address opens it in a tab, as they would its public address, which is why any site is allowed.

**Stopping it.** The address and the content host check on every request that embedding is on, the page
is public and live, and for a link embed that its link is still the live public link without a password
or a use limit. So turning embedding off, narrowing visibility, revoking or expiring the link or giving
it a password or a use limit, a takedown and the trash each stop an embed on its next request, content
already handed out included. A refused address answers 404 (410 for a dead link or a deleted page, 451
for a takedown) with nothing about the page, and keeps the app's `frame-ancestors 'none'`. Making the
page public again brings its embeds back with the sites it had. An embed load is not one of its link's
`uses`; one through a dead link is logged as on its page.

Events: `embed.enable`, `embed.update` and `embed.disable`, each with `sites` and `previous`; a refused
change is `artifact.embed.denied`. Exports do not carry embed settings, so an imported page starts with
embedding off.

### Before migration 0029

Until a person applies `0029_embeds.sql`, which adds `artifacts.embed_sites`, `embed_sites` answers 503,
not enabled yet; summaries carry `embed: null`; both addresses are a 404; and the viewer page has no
Embed panel.

## Team and audit

### One team

A deployment runs as one team. Everyone who signs in is a member of
it (its `organization_id` is `team`, and it is named Team): an admin when the admin rule names them, otherwise a member
until an admin changes the role. Every service, agent, folder and page is in it, a page published
with no key too once a member claims it. Its admins manage
it under Admin's tabs: Team (`/admin`), Folders, Keys, Pages, Analytics and Audit
(`/admin/folders`, `/admin/keys`, `/admin/pages`, `/admin/analytics`, `/admin/audit`). The admin
rule's admins also see the instance's sections there: service accounts and agents under Keys,
reports, takedowns and quotas under Pages, and accounts outside the team under Team. A member made
an admin gets the team's tabs, not the instance's, and so does someone a grant on the team makes its admin.

The API keeps every field, so `organization_id` holds `team`, and a tool that takes an `organization_id`
takes only that id. The MCP instructions, tool descriptions and refusals say team. `AUTH_ADMIN_RULE` names
admins with `domain:`, `emails:` or `claim:`, and `X-Act-As` acts in the team for its members.

An instance that ran an earlier version with no team, such as one on GitHub sign-in, becomes
one team as it is: each person joins at their next sign-in, and a page published before keeps no
team until it is republished or its visibility changes, as every page records its owner's
then. Until then it stays private or public as it was, and Admin's Pages tab does not list it.

### Members, roles and the audit log

Everyone who signs in joins the team, unless an admin removed them from it: then only a new invite brings
them back. Migration 0011 adds `organizations`, which holds the team's row, and `organization_members`, a row
per membership with the role `member` or `admin`.

- **At sign-in** a person becomes a member of the team, its admin when the admin rule's email terms name
  them. A sign-in only ever raises a role, so a role an admin set stays. An admin role a `claim:`
  term gives is never stored: it holds in the session that sign-in made, as the instance's admin role
  does. Agents are never members; they hold only their grants.
- **Admins** manage the team under Admin (`/admin`) and with `list_members`, `invite_member`,
  `remove_member` and `set_member_role` (REST under `/api/v1/org/…`). The role works through the
  person's own session or key, narrowed as any key is (a `read` key lists and reads the log, and
  changes nothing), never through an agent or a service acting for them with `X-Act-As`; the
  instance's admin powers on `/admin` stay browser-only. Admin's tabs show the members, the folders, every
  key that acts in the team with Revoke, and every page's title, owner, folder and visibility with Transfer.
  Seeing a page there opens none of it: an admin opens a private page only with a role on it, like
  anyone. An owner also gets Share there, next to Transfer ([Owners](#owners)). Transfer gives the pages of someone who left (removed or disabled) to a member; someone still in the team shares or gives their own, and an admin cannot
  take a page themselves.
- **Inviting** someone by email makes their row if they have never signed in and gives them the
  team if they have none. Someone whose account is disabled is refused, and the refusal is logged.
  **Removing** a member leaves them nothing there: every role they
  and their agents hold on the team and on its projects and artifacts is revoked, so are
  their keys, the agents they made in it are disabled with theirs, and their sessions end. What they
  own there becomes the team's: they can no longer open, change or delete it, and it waits
  for an admin to transfer it. The folders they made stop giving them a role too. No later sign-in
  brings the team back; a new invite does. Nobody changes
  their own role or removes themselves, and the admin rule's admins are the rule's to change: their
  role and their membership are refused here (change the rule, or disable them on `/admin`).
- **Settings**: `organizations.settings` is a JSON object of what the team changed from the
  instance's defaults: `members_publish` (`MEMBERS_PUBLISH`), `trash_days` (`TRASH_DAYS`),
  `analytics_days` (`ANALYTICS_DAYS`, [Analytics](operations.md#analytics)), `comments_default` (`org`) and `auto_subscribe`
  (`true`). The trash reads `trash_days`, comments read `comments_default`, publishing reads `auto_subscribe`
  ([Events and handoff](collaboration.md#events-and-handoff)) and analytics read `analytics_days`, which Admin > Analytics sets; nothing
  else reads them yet, and nothing else writes them.

The audit log is the `events` table. Since migration 0011 an event records the team and
project it is about, so the team's log holds what happened to its pages, folders,
members, keys and agents, whoever did it; its `result` (`ok` or `denied`) and `deny_reason`; the
`key_id` the call used, the `actor_kind` and an agent's `sponsor_id`; whom it was done to
(`target_principal_id`); and where the call came from: `ip` (`cf-connecting-ip`), `user_agent`,
`request_id` (Cloudflare's `cf-ray`, else a random id; `src/server.ts` drops a `cf-ray` a client
sends) and `client_name`, the caller's own `X-Client-Name` header, unverified. Every write and every
refusal is logged, with every change to grants, keys (`key.create`, `key.revoke`; an agent's are
revoked by `agent.disable`), memberships
(`member.join` and `member.leave` at sign-in, `member.invite`, `member.role`, `member.remove`) and
owners (`artifact.transfer`), people disabled and enabled on `/admin` (`principal.disable`,
`principal.enable`) and services made there (`service.create`), and an `artifact.read` for every
`read_artifact`, `read_entry` and `diff_versions` call, so what an agent reads is attributed to its key and agent.
Listing, `whoami` and browser views of a page are not logged (views are [Analytics](operations.md#analytics)), and neither is what `src/cli.ts`
writes straight to the database. `/admin`'s recent activity leaves reads out.

Admin > Audit (`/admin/audit`) filters by who (an email: what they did themselves, through a service acting for them
or through their agents), action (exact, or a prefix ending in `*`, such as `artifact.*`, up to 50
characters), page,
folder, result and dates, pages back with Older, and downloads its filter as CSV: the newest 10,000
events, with any cell a spreadsheet would run as a formula prefixed with `'`. `list_audit_events`
takes the same filters as `actor`, `action`, `artifact_id`, `project_id`, `result`, `since` and
`until` (a date runs to the end of that day), with `limit` and `cursor`. Retention, streaming to a SIEM, SAML, SCIM and custom roles are not part of
the core.

### Before migration 0011

Until a person applies `0011_organizations_audit.sql`, events keep their shape and belong to no
team's log, reads are not logged, a sign-in records no membership, the team tools
answer 503, not enabled yet; the team's admin role is the admin rule's,
in a browser session, as before. The migration names the team if the database already records it,
makes everyone in it a member (admins become admins at their next
sign-in), and fills the new columns of past events from
what they recorded: their team (for a page's events, the one its last create, publish or
visibility change before them recorded) and project, refusals and their reasons, the key from their
detail and the actor's kind.
