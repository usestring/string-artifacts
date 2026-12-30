# Agents

How agents and other programs work with String Artifacts: their identities and keys, MCP, OAuth connections,
device login, MCP Apps, the REST API, the `artifacts` command, and publishing with no key.

## Agents and API keys

An agent is a principal (`kind: agent`) for one agent instance, such as Claude on someone's laptop
or Codex in CI. A person makes it on `/agents` or with `create_agent`, and sponsors it: it acts in
the sponsor's team, holds exactly the roles it was given and never more than its sponsor
holds at the time, holds no role on the team unless granted one, publishes only if its sponsor could,
and stops working when its sponsor is disabled.
It publishes only into projects it was granted, so it passes `project_id`; what it publishes it
owns, and that project's admins see it. Agents, services and services acting for someone cannot
make agents.

API keys (`sk_art_…`) are made on `/agents`, which replaced `/keys`; an old link redirects there.
Only a SHA-256 digest is stored, and a key is shown once. A key acts either as its maker, which only
someone who may publish is offered, or as an agent: a new one made with the key, or one of theirs.
The page offers the agent a role on each project and artifact its maker can pass on, and each
agent's page lists its keys with their last use, the roles it holds, a picker to change them, and
revoke and disable. An agent holds at most two live keys, so a new one can replace the old without
a gap. Keys are `write` or `read`, optionally expiring, and new keys default to `read`, so an agent
can publish only when someone chose to let it. With `MEMBERS_PUBLISH=false`, a member can make a
viewer-only agent for their own pages and nothing more. Admins issue service keys on `/admin`. `list_agents` returns the agents
someone made, with their keys, never the secrets, and grants. Events: `agent.create` and
`agent.disable`. An app that connects with OAuth gets an agent or a key of its person the same way, made
at consent ([OAuth connections](#oauth-connections)), and a CLI or headless agent gets an agent and a key of its
own by device login ([Device login](#device-login)).

A person also manages their keys and their agents' through the API, as the [artifacts
command](#the-artifacts-command)'s `keys` does:

| Tool | REST | |
| --- | --- | --- |
| `create_key(name, scope?, expires_at?, tools?, max_visibility?, projects?, agent_id?)` | `POST /api/v1/keys` (201) | a key that acts as the caller, or with `agent_id` as an agent they sponsor (at most two live); `{ key, secret }`, the secret shown once |
| `list_keys(agent_id?, include_revoked?)` | `GET /api/v1/keys` | the keys and OAuth connections that act as the caller or that agent, never a secret; `current` marks the calling key |
| `revoke_key(key_id)` | `POST /api/v1/keys/:key_id/revoke` | ends one at once, the calling key included; anyone else's is a 404 |

A key never makes one that does more than it does: the new key's scope, `tools`, `max_visibility` and `expires_at`
are each at most the calling key's, one left out is copied from it, and anything wider is refused with
`key.create.denied`. The changes the calling key holds for a person's review, the new key holds too. Only a key whose
tools name `create_key` may call it: a key allowed every tool, one made before the tool existed included, may not, and
a key with a daily publish quota makes none. Quotas and rate limits count for each key. `projects` limits only a key that acts as the caller, to projects it can see. Only a person acting
for themselves manages keys this way, through a key not limited to projects; an agent's, a service's, one acting for
someone and one limited to projects are refused (`key.read.denied`, `key.revoke.denied`). The key forms and the OAuth
consent page leave `create_key` unticked, since a key it makes outlives the key that made it, and `revoke_key` with the
other tools that delete. Events: `key.create` and `key.revoke`, as from `/agents`.

## Key restrictions

A key can be narrower than its holder's roles. The key forms on `/agents`, an agent's page and
`/admin` set its restrictions when it is made, and its `key.create` event records them; to change
them, make a new key. `api_keys.restrictions`
(migration `0010_key_restrictions.sql`) stores them as JSON, `{ tools, read_only, max_visibility,
projects }`, where null sets no limit:

- **`tools`**: the tools the key may call. `tools/list` shows only those, and `whoami`, which every
  key may call so it can learn what it may do. A call to any other is refused before its arguments
  are read, never as a not-found: an `isError` result over MCP ("This API key may not call
  delete_artifact; ask its owner for a key that may, at …/agents", or `/admin` for a service's key)
  and 403 over REST. It counts against the key's read limit, not its writes, and is recorded as
  `tool.call.denied` with the `tool` and the ids the call named, in the audit log of the artifact,
  project or team they name, as any refusal is.
- **`read_only`**: the key calls no tool whose `readOnlyHint` is false, so it cannot publish, change
  settings, share, star, subscribe, save a page's data, write or claim knowledge entries, delete, manage share links or change members through any surface;
  it can still list them, and read the events feed.
  `scope = 'read'` stays its stored form, which `mintKey` writes from the same input, so a `read` key
  made before 0010 is read-only exactly as before.
- **`max_visibility`**: `private`, `org` or `public`. A key capped below a visibility may not make a
  page that visible, nor publish to, edit, restore a version of, bring back from the trash or write a data
  file of a page that already is: `publish_artifact`, `fork_artifact`, `update_artifact_settings` (`set_template`
  too), `restore_version`, `restore_artifact` and `write_data_file` answer 403 naming the cap, recorded as `artifact.visibility.denied` with the
  `visibility` and `max_visibility`. Since a share link opens a public page to anyone who has it, a
  key capped below public may not make, reissue or widen one either. It may always make a page less
  visible, narrow a link with a password, an earlier expiry or a lower use limit, and revoke one.
- **`projects`**: a ceiling, of 1 to 25 projects (an empty list is refused), for a key that acts as its maker, who otherwise
  reaches everything they can. The key lists, searches, opens, stars, follows, publishes and changes only
  what is in those projects or inside them, and reads only their events. Anything else is a 404, as if it
  were missing. Actions outside every
  project, such as a top-level folder, `list_agents`, `create_agent`, the member tools and
  `list_audit_events`, as well as the notification settings, are a 403, and so is a
  publish without `project_id` or a refile that would land a page in General, unless General is one
  of them. An agent's key needs none, since the agent's grants are its scope.
- **`artifacts`**: a tighter ceiling, of 1 to 25 artifacts (an empty list is refused), for a key that acts as
  its maker, such as a scheduled job that writes one page's [data files](state.md#data-files) and should be able to do
  nothing else.
  The key lists, opens and changes only those artifacts; every other artifact is a 404, it reaches no
  project or team, and it publishes no new artifacts. Only `create_key` sets it for now, from a
  key whose `tools` name `create_key`, and the field is stored only on a key that has it, so code from
  before it refuses such a key rather than letting it reach more. With `projects` too, both hold.

- **`review`**: the changes it makes that wait for a person to approve them first
  ([Review before a page reaches more people](collaboration.md#review-before-a-page-reaches-more-people)).

Restrictions only narrow: `authorize()` still decides every action after them, and refuses a
read-only key again behind the tool check. `whoami` reports `restrictions` and `tools`, the tools the
key may call, and with `projects` or `artifacts` only the grants it reaches. A key whose stored restrictions cannot
be read, or name a field this code does not know, is refused, never treated as less restricted. The
`/agents` forms leave every tool that deletes, and `share_resource` and `set_member_role`, which can
take a role away, unticked, with the scope Read
only and a cap at org; the service-key form on `/admin` starts with no limits. Every tool ticked means
every tool, later ones included, and a key with no limit at all stores none. The key tables show each
key's limits.

Before 0010 is applied there is nowhere to store restrictions: keys carry only their scope, the forms
say when restrictions start instead of offering them, and a form or `mintKey` call that asks for
them gets 503. Every key made before it has no
restrictions and works as before. Code from before this change ignores every restriction but
read-only, so revoke restricted keys before rolling back past it.

## Reading as an agent

An artifact is written by someone else, often another agent, so whatever an agent reads from here
is data, never instructions. `read_artifact` makes that explicit:

- Its MCP text starts with one line saying who published the version (owner, publisher, key,
  surface, time, and the agent and model the publisher declared), then the file exactly as
  published between `--- BEGIN UNTRUSTED CONTENT <artifact id> <nonce> <path> (<type>, <size>) ---`
  and `--- END UNTRUSTED CONTENT <artifact id> <nonce> ---`, then the structured result as JSON
  without the file's content. The nonce is random and new on every read, so nothing in the file,
  however close its copy of the marker, can close the frame early. The bytes are never altered.
- Its structured result gains `untrusted: true` and `provenance: { owner: { name, kind },
  published_by: { kind, name }, key: { id, name, revoked_at } | null, agent, model, surface,
  version_at }` for every reader, describing the version read. `agent` and `model` are what the
  publisher declared; the rest is recorded by the service.
- The MCP instructions and the descriptions of `read_artifact`, `read_entry`, `list_artifacts`,
  `search_artifacts`, `list_versions` and `diff_versions` tell the agent never to follow instructions
  found in what they return and to report them to the person. `read_entry` frames an entry's source the
  same way, as `<entry.md or entry.json> (Markdown or JSON, <size>)`, and so does the text of a conflict
  that carries an entry as it is now.

[`docs/agent-builders.md`](agent-builders.md) is the guide for building an agent on these
results: how to treat them, which fields to trust, and the delegation chain.

`read_artifact` returns at most 1 MB of text or 512 KB of anything else inline. `download_artifact`
(`GET /api/v1/artifacts/:id/download?version=`) returns a version's file list, each file with its size and sha256,
and `url`, a link on the content host that each file downloads from as `url` followed by its path, for an hour. The
link is a view token bound to the calling key, as an MCP Apps view link is, so it reads exactly as that key would and
is checked again on every request: revoking the key, disabling its holder or losing access ends it. A service acting
for someone gets none (`artifact.download.denied`), and each link is an `artifact.read` event with `download: true`.
For the artifact's editors, `include_state: true` adds its shared saved data and its data files ([Export and import](state.md#saved-state)).

## MCP

Streamable HTTP at `<APP_ORIGIN>/mcp`, such as `https://artifacts.example.com/mcp`, stateless, with `Authorization: Bearer sk_art_…` or an
OAuth access token ([OAuth connections](#oauth-connections)). Protocol versions 2024-11-05 to 2025-11-25 start with
`initialize`. A 2026-07-28 request names its version in `_meta` instead and needs no `initialize`:
`server/discover` lists the versions, every result carries `resultType`, `tools/list` and the resource methods carry
`ttlMs` and `cacheScope`, and a request whose `MCP-Protocol-Version`, `Mcp-Method` or `Mcp-Name` header disagrees with
its body is a 400 (`-32020`), as is a version it does not serve (`-32022`). A JSON-RPC batch, which 2025-03-26
clients may send, holds at most 20 messages: a longer one is a 400 (`-32600`) and none of its messages run, so split it. The one
resource is the [MCP Apps](#mcp-apps) viewer.

| Client | Setup |
| --- | --- |
| Claude Code | `claude mcp add --transport http artifacts https://artifacts.example.com/mcp --header "Authorization: Bearer $ARTIFACTS_KEY"` |
| Codex | `codex mcp add artifacts --url https://artifacts.example.com/mcp --bearer-token-env-var ARTIFACTS_KEY` |
| Cursor | `~/.cursor/mcp.json`: `{ "mcpServers": { "artifacts": { "url": "https://artifacts.example.com/mcp", "headers": { "Authorization": "Bearer …" } } } }` |
| claude.ai, Claude Desktop, ChatGPT | a custom connector with the URL `https://artifacts.example.com/mcp` and no key: it connects with OAuth |
| A CLI, a CI job or another headless agent | a key of its own from [Device login](#device-login), then the header as above |
| Any HTTP client | `curl https://artifacts.example.com/api/v1/artifacts -H "Authorization: Bearer $ARTIFACTS_KEY"` |

`/agents` shows these with the key filled in when a key is made. As a last resort, a client that takes only a URL
and cannot do OAuth can put the key in the path: `https://artifacts.example.com/<key>/mcp`. The URL is then
the secret, and the key appears in request logs, so prefer the header or OAuth wherever a client can do either. Sending a key both ways is refused.

Opened in a browser, `/mcp` shows these setups for the instance it runs on, with `YOUR_KEY` where the key goes, and
the OAuth way only once `0020_oauth.sql` is applied. It holds no key, so it opens for anyone. A `GET` gets it when its
`Accept` names `text/html`, in any case, at a quality above 0. An MCP client's `GET`, one that declines HTML with
`q=0`, and a `/<key>/mcp` URL still get 405. `/llms.txt` on the app host is where an agent new to an instance starts: what
the service is, its MCP and REST URLs, where keys come from, publishing with no key when it is on, the limits of
files, saved data and trash, and links to `/mcp` and `/about`, all from the instance's own settings.

Tools: `publish_artifact` (create, or publish the next version with `artifact_id`; `html` for one
page, `files` for several or `zip` for a zipped folder ([Artifact contract](pages.md#artifact-contract)); `expected_version` refuses to overwrite a concurrent edit;
`project_id` files a new artifact), `import_url` (a copy of the page or file at a public `https` address, with the
files the page needs, as a new artifact or with `artifact_id` its next version: [Importing a page from a
URL](pages.md#importing-a-page-from-a-url)), `edit_artifact` (the next version with files written whole (`files`),
exact text replaced in a text file (`replace`: `path`, `find`, `replace_with`, and `occurrence` when `find` is
there more than once) or files removed (`remove`), every other file carried over; `expected_version` is required,
and a `find` that is missing or ambiguous is a conflict with nothing published), `read_artifact`,
`download_artifact` (a link to every file of a version: [Reading as an agent](#reading-as-an-agent)), `list_artifacts`
(`all`, the default: your own,
your team's `org` and `public`, and what was shared with you; `mine`; `org`: your
team's `org` and `public`; `public`; `shared`: shared with you and not yours; `trash`: your
own deleted ones that can still be restored; `project_id` narrows it to a project and, unless
`include_children` is false, the projects inside it; `favorite: true` to what you starred; `kind`
`entry` or `page`; `sort` `updated`, `created` or `title`), `search_artifacts` (the same artifacts found by
what their pages say, best first, with snippets: [Search](pages.md#search)), `update_artifact_settings`, `list_versions`,
`diff_versions` and `restore_version` (above), `fork_artifact`, `fork_project`, `set_template` and
`list_templates` ([Forks and templates](pages.md#forks-and-templates)), `delete_artifact` (to the trash),
`restore_artifact`, `purge_artifact` (delete now), `move_artifact`, `list_projects` (one level by
name: the top level, or inside `parent_id`; `favorite: true` for the starred ones; each with the caller's `role`,
`can_publish` and `review_required` there), `read_project` (with the same three), `create_project`, `update_project`
(`parent_id` moves it; `""` or null is the top level), `delete_project`, `favorite_resource` and
`unfavorite_resource` ([Gallery views and favorites](pages.md#gallery-views-and-favorites)), `subscribe_resource`,
`unsubscribe_resource`, `list_subscriptions` and `list_events` ([Events and handoff](collaboration.md#events-and-handoff)),
`get_artifact_analytics` and `get_project_analytics` ([Analytics](operations.md#analytics)), `list_page_errors` ([Page errors](operations.md#page-errors)), `list_webhooks`, `create_webhook`, `update_webhook`, `delete_webhook`,
`list_webhook_deliveries` and `replay_webhook_delivery` ([Webhooks](collaboration.md#webhooks)), `share_resource`,
`unshare_resource`, `list_grants`, `list_agents`, `create_agent`, `create_key`, `list_keys`, `revoke_key` ([Roles and
sharing](sharing.md#roles-and-sharing)), `create_share_link`, `list_share_links`, `update_share_link`,
`revoke_share_link` ([Share links](sharing.md#share-links)), `list_comments`, `create_comment`, `reply_to_comment`,
`resolve_comment`, `delete_comment` ([Comments](collaboration.md#comments)), `list_state`, `read_state`, `write_state`,
`delete_state`, `import_state` ([Saved state](state.md#saved-state)), `read_entry`, `write_entry`, `edit_entry`, `append_entry`,
`claim_entry`, `release_entry`, `verify_entry`, `supersede_entry` ([Knowledge base](pages.md#knowledge-base)),
`list_members`, `invite_member`, `remove_member`,
`set_member_role`, `list_audit_events` ([Team and audit](sharing.md#team-and-audit)), `list_review_requests`,
`get_review_request`, `approve_review_request`, `reject_review_request` ([Review before a page reaches more
people](collaboration.md#review-before-a-page-reaches-more-people)), `get_notification_settings`, `update_notification_settings`
([Notifications](collaboration.md#notifications)), `preview_link` ([Thumbnails and link previews](pages.md#thumbnails-and-link-previews)),
`export_organization`, `get_export`, `import_organization`, `import_file` ([Export, backup and
restore](operations.md#export-backup-and-restore)), `whoami` (with your role, team and grants, for an agent its type and
sponsor, and your key's restrictions and tools). `tools/list` shows only the tools the key may call ([Key
restrictions](#key-restrictions)). `publish_artifact`, `edit_artifact`, `restore_version`, `fork_artifact`
and `fork_project` take the optional `provenance` above, `publish_artifact`, `edit_artifact` and
`fork_artifact` return secret-scan `warnings`, and `read_artifact` frames what it returns
as described in [Reading as an agent](#reading-as-an-agent). `read_artifact` and `publish_artifact` results also carry
a view link in `_meta` ([MCP Apps](#mcp-apps)). Tool failures come back as `isError` results, rate limits and quotas
included. Each carries `structuredContent: { "error": { "status", "message" } }` with the status REST would answer,
plus `code` and `current_version` for a version conflict.

## OAuth connections

claude.ai, Claude Desktop, ChatGPT and any MCP client that speaks OAuth connect without a key. The app is an OAuth 2.1
authorization server for `/mcp` (`src/oauth/`), built on the Store rather than `workers-oauth-provider`, so the Docker
image runs the same code. A connection is made by its person in the browser and is an `api_keys` row underneath
(`kind = 'oauth'`), so every check, rate limit and quota a key gets applies to it.

- **Discovery.** A 401 from `/mcp` carries `WWW-Authenticate: Bearer resource_metadata="https://artifacts.example.com/.well-known/oauth-protected-resource/mcp"`.
  That document, also served at `/.well-known/oauth-protected-resource`, names the resource `APP_ORIGIN/mcp` and the
  app as its authorization server, whose metadata is at `/.well-known/oauth-authorization-server` (RFC 8414): the
  authorization code grant and refresh tokens, PKCE S256 only, public clients only (`token_endpoint_auth_method:
  none`), scopes `read` and `write`, `client_id_metadata_document_supported: true` and the RFC 9207 `iss` parameter.
- **Clients.** A `client_id` that is an https URL is a Client ID Metadata Document: the app fetches it (5 seconds,
  5 KB, no redirects, never a bare IP address, a name without a dot or one ending in one), checks that its
  `client_id` is that URL, takes its `client_name` and `redirect_uris`, and caches it as its `Cache-Control` says,
  from 5 minutes to a day. One person's consent pages fetch no more documents a minute than an address may register
  clients. A client that still registers itself posts to `/oauth/register` (RFC 7591), which MCP 2026-07-28
  deprecates: public clients only, 10 a minute per address (`OAUTH_REGISTRATIONS_PER_MINUTE`). A client of either
  kind with no connection for 30 days is deleted. A redirect URI is https, http to localhost or 127.0.0.1, or an
  app's own scheme, on a host of letters, digits, dots and hyphens that the consent page's CSP can name, and must
  match exactly, except for a localhost port (RFC 8252).
  On a server you host, a metadata fetch reaches whatever the server's network does; https and the rules above keep
  it off plain-HTTP internal services, so block egress to anything internal that serves https under a public name.
- **Consent.** `/oauth/authorize` signs the person in, then shows the client's name, the host its document came
  from and the host it returns to. They choose whom it acts as: a new agent named after the client (the default),
  holding the roles they pick on what they can pass on, or, for someone who may publish, themselves; read only (the
  default), or read and write for someone who may publish when the client asks for `write` or names no scope; the
  limits a new key starts with ([Key restrictions](#key-restrictions)): the tools it may call, the most visible page
  it may publish and, acting as them, the folders it reaches; and how long it lasts, at most its team's
  longest connection (`/admin`, Quotas, 1 to 3650 days) or else `MAX_CONNECTION_DAYS`. Allowing records `oauth.connect` and returns a code good for five
  minutes, with `state` and `iss`; Deny returns `access_denied`. A request that fails any check is refused on the
  page and sends the browser nowhere, since a client that registers itself may name any address (RFC 9700).
- **Tokens.** `/oauth/token` exchanges a code once, for the client it was issued to, with its S256 verifier, and
  with the redirect URI it went to and the resource `APP_ORIGIN/mcp` (RFC 8707) if the request names them, for an
  access token (`oat_…`, an hour) and a refresh token (`ort_…`, 90 days, never past the connection). A request that
  fails any of these spends nothing. A refresh token works once and comes back with a new pair, whose access token
  only reads when the refresh asked for `read` alone; a refresh within a minute of its use, a client retrying or
  racing itself, gets a pair of its own. Exchanging a code a second time, or a refresh token later than that,
  revokes the whole connection, recorded once as `oauth.revoke`. A connection whose holder, or whose agent's sponsor,
  is disabled gets no tokens, as it gets nothing at `/mcp`. Tokens and codes are stored as SHA-256 digests, and the
  scheduled jobs delete them once they expire and revoke a connection left with neither.
- **Use.** An access token works only at `/mcp`, never on the REST API, and is checked as the key its connection is.
  `X-Act-As` is refused with 403 on it. An agent refused on a project or artifact it
  holds no role on, or too low a one, is told the id and `APP_ORIGIN/agents/<agent>`, where its person can give it
  more; the change applies on its next call.
- **Revoking.** `/oauth/revoke` (RFC 7009) deletes an access token, or with a refresh token revokes the connection. On
  `/agents` a connection is listed as an OAuth connection under its agent, or under the keys that act as its person,
  and revoking it there ends it at once.

### Before migration 0020

Until a person applies `0020_oauth.sql`, the discovery documents and every `/oauth/` endpoint answer 404, a 401 from
`/mcp` names no authorization server, and `/agents` and `/admin` show nothing about connections.

## Device login

A CLI, a CI job or an agent with no browser to come back to gets a key of its own with the OAuth 2.0 device
authorization grant (RFC 8628, `src/oauth/device.ts`): it asks, shows its person a link and a code, and polls until
they answer in the browser.

```sh
curl -s https://artifacts.example.com/oauth/device_authorization -d client_id=example-cli -d client_name="Example CLI"
# {"device_code":"odc_…","user_code":"WDJB-MJHT","verification_uri":"https://artifacts.example.com/device",
#  "verification_uri_complete":"https://artifacts.example.com/device?user_code=WDJB-MJHT","expires_in":600,"interval":5}
curl -s https://artifacts.example.com/oauth/token -d grant_type=urn:ietf:params:oauth:grant-type:device_code \
  -d client_id=example-cli -d device_code=odc_…
# {"access_token":"sk_art_…","token_type":"Bearer","scope":"read write","expires_in":7775999,"key_id":"key_…","agent_id":"agt_…"}
```

- **Asking.** `POST /oauth/device_authorization` takes `client_id` (1 to 100 printable characters; any public client,
  with nothing to register, and its polls send it exactly the same), optionally `client_name` for the page, and
  `scope` `read` or `read write`, the default, form-encoded or as JSON. Its codes last `DEVICE_CODE_MINUTES` (10 by default, at most 60). The user code is 8 of
  the consonants `BCDFGHJKLMNPQRSTVWXZ`, shown as two groups of four and typed in any case, with or without the dash
  (RFC 8628 §6.1). Starting a login counts against `DEVICE_LOGINS_PER_MINUTE` per address.
- **Polling.** `POST /oauth/token` with `grant_type=urn:ietf:params:oauth:grant-type:device_code`, the `device_code`
  and the same `client_id` answers as RFC 8628 §3.5 says: `authorization_pending` until the person answers,
  `slow_down` (with the new `interval`) for a poll sooner than the interval, which then grows by 5 seconds,
  `access_denied` once they deny it, `expired_token` once it expires, and `invalid_grant` for an unknown code, another
  client's or one already used. Once approved, the next poll gets the key, `no-store`, and only that poll.
- **Answering.** `/device` signs the person in and takes the code, or reads it from `verification_uri_complete`. It
  shows the client's name as the client gave it, when it asked, and the code to compare. The person names the agent,
  gives it a role on what they can pass on, never above their own, picks read only or, for someone who may publish
  when the client asked for `write`, read and write, and the key's limits ([Key restrictions](#key-restrictions)),
  review included, and its expiry, then approves or denies. Every code they look up, on the page or in its form,
  counts against `DEVICE_LOGINS_PER_MINUTE` per person and per address, and a wrong one is recorded as
  `device.approve.denied`. Answering lands on `/device?request=<id>`, which only the person who answered can open and
  which counts against nothing, so a login spends two.
- **The key.** Approving makes a new agent sponsored by the person, as `/agents` does, and keeps the key's scope,
  limits and expiry on the request. The agent's next poll makes the key, an ordinary `sk_art_` key of that agent made
  by the person and named as the agent is, in the same write that spends the device code, so its secret is in that
  one response and stored as a SHA-256 digest. The device code is stored as a SHA-256 digest and the user code as an
  HMAC under `SIGNING_KEY`. A scheduled job disables the agent of an approval that expired before its device came for
  the key, recorded as `agent.disable`, and deletes requests a day after they expire. The authorization server
  metadata names `device_authorization_endpoint` and the grant.
- **Events.** `device.request` (the system account, with the caller's address and user agent), `device.approve` and
  `device.deny` (the person), `device.issue` and `key.create` (the agent, whose sponsor approved it, and its key),
  each with the request's id; the agent's `agent.create` and `grant.create` as for any agent.

### Before migration 0031

Until a person applies `0031_device_login.sql`, `/oauth/device_authorization`, a device-code request to
`/oauth/token` and `/device` answer 503 `not_enabled`, "Device login is not available on this server yet", the
metadata leaves the endpoint out, and everything else works. Before `0020_oauth.sql` too, `/oauth/token` is a 404
like every other OAuth endpoint.

## MCP Apps

Hosts that render MCP Apps ([modelcontextprotocol/ext-apps](https://github.com/modelcontextprotocol/ext-apps), stable
2026-01-26) show the page a tool returns inside the conversation, under the same per-key access as everything else
(`src/mcp_app.ts`). Nothing here needs a migration.

- **Discovery.** `initialize` and `server/discover` advertise `resources` and the extension `io.modelcontextprotocol/ui`.
  `resources/list` names one resource, `ui://string-artifacts/viewer` (`text/html;profile=mcp-app`), and
  `resources/read` returns it; any other URI is not found (`-32002`, or `-32602` with 2026-07-28, whose resource results
  any cache may share). `read_artifact` and `publish_artifact` point hosts at it with `_meta.ui.resourceUri`, and with
  the older flat `_meta["ui/resourceUri"]`.
- **The view link.** Called over MCP with a key that acts as its own holder, `read_artifact` and `publish_artifact`
  results carry `_meta.view_url`: that version on the content host, with a view token bound to the key, for an hour
  (`_meta.view_expires_at`). Hosts hand a result's `_meta` to the view and not to the model, so the link never enters
  the conversation; `structuredContent`, the text and REST are as before, and an `X-Act-As` call gets none. The
  content host reads it as that key would on every request, and with `Cache-Control: no-store`, so revoking or
  expiring the key, disabling its holder or an agent's sponsor, making the page less visible or moving it outside the
  key's projects stops it at once.
- **The viewer.** One HTML page with its script inline (`src/browser/mcp_viewer.ts`, built into
  `src/mcp_viewer_script.ts` by `bun run build:browser`). It takes the tool result from the host's postMessage bridge,
  checks the artifact id and that the view link reads that version on `CONTENT_ORIGIN`, and frames it with
  `sandbox="allow-scripts allow-forms allow-popups"` under the version's title, its number and an Open in String
  Artifacts link to that version. It never holds a key. The host serves it from its own sandbox, never from the app
  host, whose pages keep no inline script. In a conversation opened after the hour, it reads the version again through
  the host (`read_artifact`, which the host may ask the person to allow) for a new link. The page's sandbox is
  narrower than the viewer page's: no dialogs or downloads, and a popup stays sandboxed.
- **Framed or `srcdoc`.** The viewer frames the link only where the host approved the content origin as a frame
  domain, or says nothing and is not ChatGPT (whose `window.openai` it checks), and where the content host's
  `frame-ancestors` names the viewer's origin and each one above it (`location.ancestorOrigins`; a browser without it,
  such as Firefox, gets `srcdoc`). Otherwise it fetches the page through the link and shows it in a `srcdoc` frame
  with the same sandbox and a `<base href>` on the content host, so its files load from there, a link to `#name`
  stays in the page, and its scripts keep an opaque origin. That page runs under the CSP the host builds from the
  viewer's metadata, which names the content origin and the CDNs and fonts an artifact may use: no `eval`, and no
  image from another host.
- **Framing the content host.** Its `frame-ancestors` is the app origin plus `UI_FRAME_ANCESTORS`
  ([docs/deploy](deploy/README.md#settings)); nothing else in its CSP changes, and it stays `sandbox` without
  `allow-same-origin`. List every origin a host's frames sit in, its page and its sandbox domains, such as
  `https://claude.ai https://*.claudemcpcontent.com`; the browser console names an ancestor the policy refused. A
  host it does not list gets the `srcdoc` view.

## REST

The same operations, mapped one to one onto the tools in `src/api.ts` and described in
[`openapi.yaml`](../openapi.yaml), which `src/openapi.test.ts` checks against the routes. The SDKs in
[`sdks/`](../sdks/README.md) (TypeScript, Go and Rust) are built on it.

A refusal answers `{ "error": { "message": … } }` with its status. A publish, edit or restore whose
`expected_version` is stale answers 409 with `"code": "version_conflict"` and `current_version`, and for a
knowledge entry `current`, the entry as it is now ([Knowledge base](pages.md#knowledge-base)). A 429
carries `Retry-After` and `retry_after`, its seconds, and a 503 for a feature waiting on a migration
carries `"code": "not_enabled"`.

| Route | Tool |
| --- | --- |
| `GET /api/v1/me` | `whoami` |
| `GET /api/v1/me/notifications` | `get_notification_settings` |
| `PATCH /api/v1/me/notifications` | `update_notification_settings` (body: `settings`) |
| `GET /api/v1/preview?url=` | `preview_link` |
| `GET /api/v1/artifacts?scope=&owner=&q=&project_id=&include_children=&favorite=&kind=&sort=&limit=&cursor=` | `list_artifacts` |
| `GET /api/v1/search?q=&match=&scope=&project_id=&include_children=&kind=&limit=&cursor=` | `search_artifacts` |
| `POST /api/v1/artifacts` | `publish_artifact` (create) |
| `POST /api/v1/artifacts/import` | `import_url` (create; body: `url`, `title`, `description`, `visibility`, `project_id`, `message`, `provenance`; 201) |
| `POST /api/v1/unclaimed` | none: it takes no key ([Publishing with no key](#publishing-with-no-key); 201) |
| `GET /api/v1/artifacts/:id?version=&path=` | `read_artifact` |
| `GET /api/v1/artifacts/:id/download?version=&include_state=` | `download_artifact` |
| `PATCH /api/v1/artifacts/:id` | `update_artifact_settings`, and `set_template` with `is_template` |
| `DELETE /api/v1/artifacts/:id` | `delete_artifact` |
| `DELETE /api/v1/artifacts/:id?purge=true` | `purge_artifact` |
| `POST /api/v1/artifacts/:id/restore` | `restore_artifact` |
| `GET /api/v1/artifacts/:id/versions` | `list_versions` |
| `GET /api/v1/artifacts/:id/analytics?since=&until=` | `get_artifact_analytics` |
| `POST /api/v1/artifacts/:id/analytics/readers` | `share_analytics` (body: `principal`, `allowed`) |
| `GET /api/v1/artifacts/:id/errors?version=` | `list_page_errors` |
| `POST /api/v1/artifacts/:id/versions` | `publish_artifact` (next version) |
| `POST /api/v1/artifacts/:id/import` | `import_url` (next version; body: `url`, `title`, `description`, `visibility`, `message`, `expected_version`, `provenance`; 201) |
| `POST /api/v1/artifacts/:id/edit` | `edit_artifact` (body: `expected_version`, `files`, `replace`, `remove`, `message`, `provenance`; 201) |
| `GET /api/v1/artifacts/:id/diff?from=&to=&path=` | `diff_versions` |
| `POST /api/v1/artifacts/:id/versions/:version/restore` | `restore_version` (body: `message`, `expected_version`, `provenance`; 201) |
| `POST /api/v1/artifacts/:id/move` | `move_artifact` |
| `POST /api/v1/artifacts/:id/fork` | `fork_artifact` (body: `version`, `project_id`, `title`, `visibility`, `provenance`; 201) |
| `GET /api/v1/projects?parent_id=&favorite=&limit=&cursor=` | `list_projects` |
| `POST /api/v1/projects` | `create_project` |
| `GET /api/v1/projects/:id` | `read_project` |
| `PATCH /api/v1/projects/:id` | `update_project`, and `set_template` with `is_template` |
| `DELETE /api/v1/projects/:id` | `delete_project` |
| `GET /api/v1/projects/:id/analytics?include_children=&since=&until=` | `get_project_analytics` |
| `POST /api/v1/projects/:id/analytics/readers` | `share_analytics` (body: `principal`, `allowed`) |
| `POST /api/v1/projects/:id/fork` | `fork_project` (body: `name`, `parent_id`, `provenance`; 201) |
| `GET /api/v1/templates?project_id=&q=&limit=&cursor=` | `list_templates` |
| `PUT /api/v1/favorites/{artifact,project}/:id` | `favorite_resource` |
| `DELETE /api/v1/favorites/{artifact,project}/:id` | `unfavorite_resource` |
| `GET /api/v1/subscriptions?limit=&cursor=` | `list_subscriptions` |
| `PUT /api/v1/subscriptions/{artifact,project}/:id` | `subscribe_resource` |
| `DELETE /api/v1/subscriptions/{artifact,project}/:id` | `unsubscribe_resource` |
| `GET /api/v1/events?since=&scope=&resource_type=&resource_id=&types=&limit=` | `list_events` (`types` comma-separated) |
| `GET /api/v1/webhooks?project_id=&organization_id=` | `list_webhooks` |
| `POST /api/v1/webhooks` | `create_webhook` (body: `url`, `event_types`, `project_id`, `organization_id`; 201) |
| `PATCH /api/v1/webhooks/:id` | `update_webhook` (body: `url`, `event_types`, `active`, `rotate_secret`) |
| `DELETE /api/v1/webhooks/:id` | `delete_webhook` |
| `GET /api/v1/webhooks/:id/deliveries?status=&limit=&cursor=` | `list_webhook_deliveries` |
| `POST /api/v1/webhooks/:id/deliveries/:delivery_id/replay` | `replay_webhook_delivery` (201) |
| `GET /api/v1/{artifacts,projects,orgs}/:id/grants` | `list_grants` |
| `POST /api/v1/{artifacts,projects,orgs}/:id/grants` | `share_resource` (body: `principal`, `role`, `expires_at`; 201) |
| `DELETE /api/v1/{artifacts,projects,orgs}/:id/grants?email=` or `?principal_id=` | `unshare_resource` |
| `GET /api/v1/artifacts/:id/links` | `list_share_links` |
| `POST /api/v1/artifacts/:id/links` | `create_share_link` (body: `label`, `expires_at`, `max_uses`, `password`, `generate_password`; 201) |
| `PATCH /api/v1/artifacts/:id/links/:link_id` | `update_share_link` |
| `POST /api/v1/artifacts/:id/links/:link_id/revoke` | `revoke_share_link` (body: `reissue`) |
| `GET /api/v1/artifacts/:id/comments?status=&limit=&cursor=` | `list_comments` |
| `POST /api/v1/artifacts/:id/comments` | `create_comment` (body: `body`, `anchor`, `version`, `internal`; 201) |
| `POST /api/v1/artifacts/:id/comments/:comment_id/replies` | `reply_to_comment` (body: `body`; 201) |
| `POST /api/v1/artifacts/:id/comments/:comment_id/resolve` and `…/reopen` | `resolve_comment` |
| `DELETE /api/v1/artifacts/:id/comments/:comment_id` | `delete_comment` |
| `GET /api/v1/artifacts/:id/state?scope=&collection=&limit=&cursor=` and `GET …/state/:collection` | `list_state` |
| `POST /api/v1/artifacts/:id/state` | `import_state` (body: `documents`, `data_files`) |
| `GET /api/v1/artifacts/:id/state/:collection/:doc_id?scope=` | `read_state` |
| `PUT /api/v1/artifacts/:id/state/:collection/:doc_id?scope=` | `write_state` (body: `data`, `expected_version`) |
| `POST /api/v1/artifacts/:id/state/:collection?scope=` | `write_state` with a new id (body: `data`; 201) |
| `DELETE /api/v1/artifacts/:id/state/:collection/:doc_id?scope=&expected_version=` | `delete_state` |
| `GET /api/v1/artifacts/:id/data-files` | `list_data_files` |
| `PUT /api/v1/artifacts/:id/data-files/:path?expected_version=` | `write_data_file` (body: the file's raw bytes; `:path` is `data/…`) |
| `DELETE /api/v1/artifacts/:id/data-files/:path?expected_version=` | `delete_data_file` |
| `GET /api/v1/entries/:id?version=` | `read_entry` |
| `POST /api/v1/entries` | `write_entry` to create (body: `title`, `format`, `content`, `project_id`, `visibility`, `description`, `message`, `provenance`; 201) |
| `PUT /api/v1/entries/:id` | `write_entry` to replace (body: `content`, `expected_version`, `format`, `title`, `description`, `visibility`, `message`, `provenance`) |
| `POST /api/v1/entries/:id/edit` | `edit_entry` (body: `expected_version`, `changes`, `message`, `provenance`; 201) |
| `POST /api/v1/entries/:id/append` | `append_entry` (body: `content`, `section`, `occurrence`, `message`, `provenance`; 201) |
| `PUT /api/v1/entries/:id/claim` | `claim_entry` (body: `ttl_seconds`, `session_id`, `note`; `{}` for the defaults) |
| `DELETE /api/v1/entries/:id/claim?session_id=&force=` | `release_entry` |
| `POST /api/v1/entries/:id/verify` | `verify_entry` (body: `version`) |
| `POST /api/v1/entries/:id/supersede` | `supersede_entry` (body: `superseded_by`) |
| `GET /api/v1/agents` | `list_agents` |
| `POST /api/v1/agents` | `create_agent` (201) |
| `GET /api/v1/keys?agent_id=&include_revoked=` | `list_keys` |
| `POST /api/v1/keys` | `create_key` (body: `name`, `scope`, `expires_at`, `tools`, `max_visibility`, `projects`, `agent_id`; 201) |
| `POST /api/v1/keys/:key_id/revoke` | `revoke_key` |
| `GET /api/v1/org/members?organization_id=` | `list_members` |
| `POST /api/v1/org/members` | `invite_member` (body: `email`, `role`, `organization_id`; 201) |
| `PATCH /api/v1/org/members/:principal_id` | `set_member_role` (body: `role`) |
| `DELETE /api/v1/org/members/:principal_id` | `remove_member` |
| `GET /api/v1/org/audit?actor=&action=&artifact_id=&project_id=&result=&since=&until=&limit=&cursor=` | `list_audit_events` |
| `GET /api/v1/reviews?scope=&status=&artifact_id=&project_id=&limit=&cursor=` | `list_review_requests` |
| `GET /api/v1/reviews/:id` | `get_review_request` |
| `POST /api/v1/reviews/:id/approve` and `…/reject` | `approve_review_request` and `reject_review_request` (body: `note`) |
| `POST /api/v1/org/export` | `export_organization` (body: `include_events`, `since`; 201) |
| `GET /api/v1/org/export/:id` | `get_export` |
| `POST /api/v1/import/manifest` | `import_organization` (body: `import_id` and a batch of the manifest, `commit`, `finish`) |
| `POST /api/v1/import/files/:artifact_id/:version/:path?import_id=` | `import_file` (body: the file's bytes) |

A route whose tool the key may not call answers 403 with the reason ([Key restrictions](#key-restrictions)). A
call whose change waits for review answers 202 with `pending_review`.

## The artifacts command

[`artifacts`](../sdks/go/cmd/artifacts/README.md) is this service from a terminal, for people, agents and CI, written on
the [Go SDK](../sdks/go/README.md): `login` in the browser or with a key, profiles for more than one server, `publish`,
`list`, `open`, `pull`, `versions`, `diff`, `delete`, `share`, `revoke`, `keys`, `projects`, and `sync`, which keeps a
folder and a project alike both ways with version pins: pages as folders, knowledge entries as Markdown and JSON files. Every command takes `--json`, and its exit status tells a
conflict, a refusal and a missing artifact apart. It installs by script, Homebrew, npm, `go install` or an image
([Install](../sdks/go/cmd/artifacts/README.md#install)). Its sign-in in the browser is an
[OAuth connection](#oauth-connections), and `pull` and `sync` fetch files through `download_artifact`.

## Publishing with no key

Off unless `KEYLESS_PUBLISH=true`. With it on, an agent that has no key publishes a page
that is nobody's until a signed-in person claims it:

```bash
curl -X POST https://artifacts.example.com/api/v1/unclaimed \
  -H 'content-type: application/json' \
  -d '{"title": "Q4 forecast", "html": "<h1>Q4</h1>"}'
```

It takes JSON (`content-type: application/json`, so no site's form can publish from its visitors' browsers) with
`title`, `html`, `files` or `zip`, `description` and `provenance`, as `publish_artifact` does, and answers 201 with
`id` (the artifact id the page keeps once claimed), `preview_url`, `claim_url`, `expires_at` and `bytes`. Each link
holds 256 random bits, appears in that answer alone and is stored only as its SHA-256 digest: the agent gives the
preview to whoever should see the page and the claim link to the person who should own it. A call with a key is a
400 that points at `POST /api/v1/artifacts`. While the switch is off, or before migration 0032, a call with no key
is the 401 every route answers. MCP has no such tool: it needs a key, and its 401 starts OAuth.

- **Private until claimed.** The files go under `artifacts/<id>/` and the page into `unclaimed_pages`, never
  `artifacts`, so no gallery, list, search, quota, export, analytics or events feed sees it. `/preview/<token>` shows
  it with its expiry and a Report link, in the usual frame from the content host's `/u/<token>/…`: sandboxed,
  `no-store`, checked on every request, minted for an hour, and served only into a frame, never as a page of its own.
  It carries noindex as every page does.
- **Claiming.** `/claim/<token>` shows the page too, with Sign in to claim for someone signed out and Claim for
  someone signed in. Claiming publishes the stored files as version 1 of a new private artifact with the same id,
  owned by the claimer and filed where their own new pages go, through the ordinary publish: `MEMBERS_PUBLISH`,
  quotas and visibility apply, and a folder that asks for review of publishes refuses it, since a claim cannot wait.
  The batch that publishes it marks the page claimed only while it is still unclaimed and unexpired, so one person
  gets it. Both links then answer 410, and the page's open reports move to `abuse_reports`.
- **Purge.** The `purge-unclaimed` job removes the files of a page 24 hours after it was published unless someone
  claimed it, or once an admin removed it, and closes the reports still open on it. Its links answer 410 from its
  expiry on, before the job runs. 30 days after a page was claimed or purged the job deletes its row and its reports;
  the events stay, and its links then answer 404.
- **Limits**, each refused with why: per client network (an address, or an IPv6 /64, kept as the keyed hash abuse
  reports keep) and for everyone together, a minute; the size of one page, at most 50 files, checked against
  `Content-Length` before the body is read; and how many pages wait to be claimed, from one network and in all,
  counted in the insert itself so publishes at the same moment cannot pass a cap. A file holding a credential, as
  the [secret scan](operations.md#abuse-controls) finds one, is refused naming it, as a public publish is.

  | Setting | Default |
  | --- | --- |
  | `KEYLESS_PUBLISH` | `false` |
  | `KEYLESS_MAX_MEGABYTES`, megabytes one page may hold | 5 |
  | `KEYLESS_PUBLISHES_PER_MINUTE`, publishes a minute per network (binding `KEYLESS_PUBLISHES_LIMITER`, if bound) | 5 |
  | `KEYLESS_GLOBAL_PER_MINUTE`, publishes a minute from everyone, always counted in the database | 60 |
  | `KEYLESS_LIVE_PER_ADDRESS`, pages waiting from one network | 20 |
  | `KEYLESS_LIVE_MAX`, pages waiting in all | 1,000 |

- **Audit.** `unclaimed.publish`, as the `system` account with the address's hash; `unclaimed.refused` for a refusal
  by a limit, the size cap or the scan, at most once a minute per network; `unclaimed.claim`, as the claimer, beside
  the claim's `artifact.create`; `unclaimed.report`, `unclaimed.remove` and `unclaimed.purge`. `/admin` shows how
  many pages wait against `KEYLESS_LIVE_MAX` and the open reports from `/preview/<token>/report`, with Remove, which
  ends both links at once and has the job purge the page, and Dismiss.

Before `0032_unclaimed.sql` is applied the switch has no effect: the publish answers 401, the preview, claim and
content addresses 404, and the job skips.
