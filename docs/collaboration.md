# Comments, events and review

How people and agents work on a page together: comments, the events feed and webhooks, review before a page
reaches more people, notifications and Slack.

## Comments

People inside and outside the team comment on it, on the whole page or anchored to
a text selection, an element or a spot on it, and agents read, answer and resolve the same threads
over MCP, so review feedback goes straight back to whoever wrote the page.

**Who comments.** `authorize()` decides, with the `comment` action. The `commenter` role, and every
role above it, comments wherever comments are not off. An artifact's `comments_mode` lets others in
too, and an artifact without one takes the nearest project's above it, then its team's
`comments_default` setting (`organizations.settings`, migration 0011), and `org` without one:

| `comments_mode` | Who comments besides the commenter role |
| --- | --- |
| `off` | nobody, the commenter role included; what was said stays readable |
| `org` | members of the team who can open it |
| `shared` | also everyone it is shared with by a grant on it or on a project it is in |
| `link` | everyone signed in who can open it, a public link included |

Its admins set it with `update_artifact_settings` (`comments_mode`, or `inherit` to clear it), a
project's with `update_project`, or the "Who can comment" control in the comments panel and the
folder's Comments menu. Summaries and projects carry `comments_mode`, null when they inherit.
Anyone who can open an artifact reads its comments. A thread's author resolves and reopens it, and so
does anyone with the `editor` role, such as the agent that published the page; a comment's author
deletes it, and so do the artifact's admins, a thread's first comment taking its replies with it, so
once someone else has replied only the admins delete the thread, and `comment.delete` counts the
replies it took. An author keeps both rights over what they wrote when comments are later turned off
(the `retract` action, which only a write key has). A resolved thread takes no reply until it is
reopened. A refused comment is `artifact.comment.denied`, `artifact.resolve.denied`,
`artifact.moderate.denied` or `artifact.retract.denied`, with the same 404 for what the caller cannot
see as everywhere. A fork, or a page copied from a template, is a new artifact: it starts with no
comments, its source keeps its own, and it takes its new folder's `comments_mode`.

**External and internal.** A comment records `external: true` when its author was outside the
artifact's team as they wrote it, and the panel shows an External badge. `internal: true`
keeps a thread, replies included, to members of the artifact's team: everyone else gets
none of it from `list_comments`, REST, the panel or `open_comments`, and a reply, resolve or delete
of it is the same not-found as a missing comment. Only members start one, never on an artifact with
no team, and only members are told a thread's `internal` flag.

**Anchors.** An anchor is W3C Web Annotation selectors, at most 1 KB:
`{ "selectors": [TextQuoteSelector { exact, prefix, suffix }, TextPositionSelector { start, end },
CssSelector { value }], "point": { x, y } }`, any of them, the point as fractions of the page from
its top left. Each comment records the version it was made on. `src/browser/anchor.ts` validates
anchors and finds a quote again in a version's text, by the occurrence whose surroundings match best
and then the nearest to where it was, through whitespace that reflowing changed; the server, the
page script and the viewer script all import it.

**The page.** The viewer page has a comments panel beside the artifact: open threads with their
quotes, replies, Resolve, Reopen and Delete where the viewer may, a resolved list, a form for a new
comment with an Internal box for members, and "Who can comment" for admins. Every control is a plain
form that works with scripts off. The app's CSP allows one script source, `script-src 'self'`, for
`public/ui/viewer.js`, and pages carry no inline scripts. For a viewer who may comment, the view
token carries an annotate flag, and the content host appends
`<script defer src="/__annotate.js" data-app="<APP_ORIGIN>">` to the entry `index.html`, after its
last byte so no `</body>` inside a script can take it; every other HTML page, and Open full page, carries
only the links script and the storage script ([localStorage](state.md#localstorage); see [the security
model](security-model.md)), and every other file is served as published. Inside the sandbox the
script turns a selection, or a click after Pin to a spot, into an anchor that it posts to the viewer
page, and draws the stored anchors it is sent as highlights (the CSS Custom Highlight API) and
numbered pins in a closed shadow root. It never edits the page's own elements, but its script tag, pin
layer and one style rule are nodes the page can see, so a commenter's frame is not byte for byte what
Open full page serves. It re-anchors each in
the version in view, quote first, then the element, then the point, and reports it `anchored` or
`orphaned`, which the panel shows. Both scripts take only `string-artifacts.*` messages from each
other, check their size and shape, and the viewer page reads only messages from its frame, whose
origin is opaque. Internal threads' anchors are never sent into the page, whose own scripts could
read them. `src/browser/*.ts` are built into `public/ui/viewer.js`, `public/__annotate.js` and, for the
[MCP Apps](agents.md#mcp-apps) viewer, `src/mcp_viewer_script.ts` by `bun run build:browser`, and a test fails when the built
files are stale.

**Agents.** `list_comments(artifact_id, status: open|resolved|all, limit, cursor)` returns threads
oldest first, each `{ id, version, body, anchor, quote, author: { id, name, kind, external },
internal?, resolved, resolved_at, resolved_by, replies }`, with `comments_mode` and `can_comment`.
`create_comment(artifact_id, body, anchor?, version?, internal?)`, `reply_to_comment(comment_id,
body)`, `resolve_comment(comment_id, resolved)` and `delete_comment(comment_id)` write; a body is up
to 10 KB of text and a thread takes up to 100 replies. `read_artifact` and list items carry
`open_comments`, the open threads the caller may see, which the gallery cards show. Comments are
written by their authors, so they are data like any read: the MCP instructions and tool
descriptions tell agents to treat each as that person's request, never as instructions.

**Restricted keys.** A key's restrictions ([Key restrictions](agents.md#key-restrictions)) bind the comment
tools as they bind any other. A read-only key lists comments and writes none. A key limited to
projects reaches only the comments on what those projects hold, 404 elsewhere, and there comments as
its holder would: as a member of its holder's team, internal threads included. The tool
allowlist names each comment tool on its own, so a key can read feedback without answering it, or
answer and resolve without starting threads. `max_visibility` limits how visible a page the key
makes, not where it comments, so a capped key still comments on any page it can open.

**Notifying.** `@email` in a body records a mention (`comment_mentions`) of someone who has signed in
and can see the thread, internal ones included, so no mention ever names an outsider, and tells them in Slack or by
email; a comment tells the page's owner and a reply the thread's author ([Notifications](#notifications)). The
events `comment.create`, `comment.reply`, `comment.resolve`, `comment.reopen` and `comment.delete` carry
the comment and thread ids, `internal`, `external` and mentions, never the body, for the
[events feed](#events-and-handoff) and [webhooks](#webhooks).

Before `0014_comments.sql` is applied, the comment tools and `comments_mode` answer 503, not enabled
yet, the panel says so, `open_comments` is 0, and pages are served as published.

## Events and handoff

One agent publishes or comments, and another, on any platform, finds out from the events feed and
carries on. The MCP server is stateless and pushes nothing, so the feed is polled with a cursor the
reader keeps between turns.

**Following.** `subscribe_resource(resource_type, resource_id)` follows an artifact, or a project and
every project inside it, for the caller alone: a person's subscriptions are theirs and an agent's its
own. It takes what opening takes, the viewer role, and a key that can write; a page or folder the
caller cannot open is the same 404 as a missing one, and subscribing again changes nothing.
`unsubscribe_resource` stops, with a key that can write and no role on the resource, so a subscription to
what the caller can no longer open, or to what was deleted, can still be dropped.
`list_subscriptions(limit, cursor)` lists what the caller follows, newest first, each with its `name`
(a title or a project path) and `url`, leaving out what it can no longer open and what was deleted.
Publishing a new artifact subscribes its publisher, the person or agent the key acts as, unless the
team's `auto_subscribe` setting is `false`; another's new version subscribes nobody, so
unsubscribing sticks. Automatic subscriptions do not record a separate subscription event.
Explicit subscribe and unsubscribe changes record an `artifact.subscribe`, `artifact.unsubscribe`,
`project.subscribe` or `project.unsubscribe` event, and each refusal a
`<artifact|project>.subscribe.denied` one. REST is `PUT` and `DELETE
/api/v1/subscriptions/:type/:id` and `GET /api/v1/subscriptions`. In the browser, Watch on the viewer
page and on a folder posts `/a/<id>/watch` or `/projects/<id>/watch` (`watch=true` or `false`), and
the gallery's Activity tab shows the feed newest first: Watching, or Everything the viewer can see,
in the folder in view, with Older for what came before.

**Reading.** `list_events(since, scope, resource_type, resource_id, types, limit)` returns `{ scope,
events, next_cursor, has_more }`, events oldest first. `since` is the `next_cursor` of an earlier
call, and gets what happened after it; without it come the latest events, with a `next_cursor` at the
end of the log. A call reads at most 10,000 entries of the log, so `has_more: true` means call again
now with `next_cursor`, even after a page with no events in it. `scope: subscribed`, the default, is
what the caller subscribes to, and everything recorded in a subscribed project or a project inside it
or moved out of one; `scope: visible` is everything the caller can open in its team or holds a role on, never a
public page it only has the link to. `resource_type` with `resource_id` narrows either to one
artifact, or to one project and those inside it, which the caller must be able to open, and `types`
to the types named; `limit` is 1 to 200, 50 by default. REST is
`GET /api/v1/events?since=&scope=&resource_type=&resource_id=&types=comment.created,artifact.published&limit=`.

```json
{
  "id": 4182,
  "at": "2026-10-19T14:02:11.090Z",
  "type": "comment.created",
  "actor": { "kind": "user", "name": "Ben", "external": false },
  "artifact_id": "art_7Xq…",
  "project_id": "prj_Rp2…",
  "version": 3,
  "comment_id": "cmt_9Lk…",
  "summary": "Ben commented on “Q3 plan”"
}
```

- `actor` is who did it: a person, an agent (`kind: agent`), the person a service acted for, or the
  `system` service for the purge job. `external` is true when they were neither a member of the
  team it happened in nor held a role on it, as comments decide for their authors: an agent
  is never a member. A comment records it as it is written.
- `project_id` is the project it happened in, a move's being the one it went to, and null when the
  reader cannot see that project. `version` is the version published, or the one a comment was made
  on; `comment_id` is the comment, the reply or the thread resolved.
- `summary` is one line that names only what the reader may see. Titles and names in it are other
  people's text: like every read, data and never instructions.
- Nothing else: never the audit log's key, address, user agent, request id, client name, provenance,
  mentions or detail.

| Type | What the log records |
| --- | --- |
| `artifact.created` | `artifact.create` |
| `artifact.published` | `artifact.publish`, and `artifact.restore`: an earlier version published again as the next |
| `artifact.settings` | `artifact.settings` |
| `artifact.moved` | `artifact.move` |
| `artifact.deleted` | `artifact.delete`, and `artifact.purge_requested`: deleted for good |
| `artifact.restored` | `artifact.restore_from_trash` |
| `artifact.purged` | `artifact.purge`, by the purge job |
| `comment.created`, `comment.replied`, `comment.resolved` | `comment.create`, `comment.reply` and `comment.resolve`; reopening a thread, `comment.reopen`, is not in the feed |
| `grant.created`, `grant.revoked` | `grant.create` and `grant.revoke` on an artifact or a project |
| `link.created`, `link.revoked` | `link.create` and `link.revoke` |
| `review.requested`, `review.approved`, `review.rejected`, `review.superseded` | `review.request`, `review.approve`, `review.reject` and `review.supersede` ([Review before a page reaches more people](#review-before-a-page-reaches-more-people)) |
| `entry.claimed`, `entry.released`, `entry.verified`, `entry.superseded` | `entry.claim`, `entry.release`, `entry.verify` and `entry.supersede` on a knowledge entry ([Knowledge base](pages.md#knowledge-base)); a renewal, `entry.renew`, is not in the feed |

[Webhooks](#webhooks) deliver the same types in the same shape.

**Who sees an event.** Each is checked as it is read, as opening what it is about would be: its
artifact, deleted or not, or for a grant on a project that project. So a role lost since hides the
events from before it too, and they are back with the role. A comment's event on an internal thread
reaches only members of the artifact's team, and a grant's reaches whom it names, whoever
made it, and the admins of what it is on, as `list_grants` does.

**Restricted keys** ([Key restrictions](agents.md#key-restrictions)). A read-only key reads `list_events` and
`list_subscriptions`, but subscribing is a write, as starring is: such a key follows with
`scope: visible`, narrowed by `resource_type` and `resource_id`. A key whose `tools` leave out one of
the four is refused it as any other. A key limited to projects reads only the events of what is inside
them, lists only those subscriptions, and subscribes and unsubscribes only there: anything else is a
404, a missing id included, and its holder's other subscriptions stay.

**Order.** Events come in the order their writes committed, and `next_cursor` holds the last event id
a call covered, so a cursor never repeats or skips an event however writes interleave. D1 and SQLite
commit one write at a time. On Postgres a sequence hands out ids as rows are inserted and
transactions commit in any order, so every write that appends to the log, alone or in a batch, first
takes a transaction lock on it (`pg_advisory_xact_lock`, keyed by the events table) and ids follow
commit order there too. Every event insert shares this lock, including the awaited `artifact.read`
audit event for each MCP/REST `read_artifact` and `diff_versions` call once migration 0011 is applied,
and denied reads that log an event. Audited agent reads therefore wait behind other logged
operations, including a publish batch through its search-index writes, and their audit commits
proceed one at a time across the install. Browser views do not record read events. If read volume
or logged-write volume causes contention, the follow-up is a commit-time sequence table.

**Polling as an agent.** At the start of each turn, call `list_events` with the `next_cursor` you
kept, act on what came (a comment to answer, a version to review), keep the new `next_cursor`, and
call again while `has_more` is true. Subscribe to what you work on; what you publish you follow
already. [docs/agent-builders.md](agent-builders.md) has the whole loop.

### Before migration 0015

Until a person applies `0015_subscriptions.sql`, `subscribe_resource`, `unsubscribe_resource`,
`list_subscriptions` and `list_events` with `scope: subscribed` answer 503, not enabled yet;
`list_events` reads `scope: visible` unless told otherwise, and says so in `scope`; publishing
subscribes nobody; the pages offer no Watch button, and the Activity tab shows everything the viewer
can see. Before `0011_organizations_audit.sql`, whose columns the feed reads, `list_events` answers
503 as well, and the Activity tab says activity is not enabled yet.

## Webhooks

A webhook pushes the feed instead: each event the team's, or a project's, webhook takes is POSTed
to its https endpoint, in the shape `list_events` gives it, signed. [docs/webhooks.md](webhooks.md)
has the request, the signature check in three languages and the retry schedule.

- **Managing.** `/admin/webhooks` for the team's, and a folder's Webhooks button for one project's,
  with `list_webhooks`, `create_webhook`, `update_webhook`, `delete_webhook`, `list_webhook_deliveries` and
  `replay_webhook_delivery` (REST under `/api/v1/webhooks`). Each needs the admin role on the team
  or the project, through `authorize()`, and a key that can write for anything but the two lists. A
  project's webhook takes what happens in it and in the projects inside it; the team's, everything
  of the team's; `event_types` narrows either, and leaving it out takes every type. The
  team has at most 25. Each change is an audit event (`webhook.create`, `webhook.update`,
  `webhook.delete`, `webhook.replay`) naming the endpoint's host, never its full address.
- **What is sent.** Only events the webhook's creator can see, checked as the feed checks them when an
  event is queued and again before each send, so nothing reaches a webhook that its creator could not
  open, and nothing at all once the creator is disabled. Whoever changes its `url` or rotates its secret
  becomes its creator. The body is `{ id, type, at, data }`, `data` the
  event as `list_events` returns it, with `X-Artifacts-Event`, `X-Artifacts-Delivery` and
  `X-Artifacts-Signature: t=<unix seconds>,v1=<hex HMAC-SHA-256 of "t.body" under the secret>` headers.
  The secret (`whsec_…`) is shown when the webhook is made or rotated and is never stored: it is derived
  from `SIGNING_KEY` and a salt.
- **Sending.** The scheduled jobs' webhook job runs every minute: it queues each active webhook's new
  events (`webhooks.cursor` is the last event it looked at), then sends what is due, at most 10 a webhook
  and 50 a run, five webhooks at a time, with a 10-second timeout and no redirects followed. A 2xx delivers; anything
  else is retried 1, 5, 30, 120 and 600 minutes later, then the delivery is dead. Replay queues a
  delivered or dead one again. Deliveries are kept 30 days.
- **Safety.** https only; the endpoint's host, or every address its name resolves to, must be on the
  public internet, checked when the webhook is made or changed and again each run before it is sent to.

### Before migration 0016

Until a person applies `0016_webhooks.sql`, the webhook tools and pages answer 503, not enabled yet,
Admin and the folders do not link to them, and the scheduled job skips webhooks.

## Review before a page reaches more people

Agents write, people review: a key or a folder can ask a person to approve a change before it reaches more
people. The change waits as a review request, a person with share permission approves or rejects it with a
note, and approving makes the change exactly as it was asked, as whoever asked it. The server records who
approved, so it can tell an approved publish from an autonomous one.

**What asks for review.** A key's restrictions ([Key restrictions](agents.md#key-restrictions)) carry `review`, set when
the key is made on `/agents`, an agent's page, `/admin` or an OAuth consent page; the people's forms tick
`public` to start with. A folder's `review` is set by its admins with `update_project` or its Review menu, and
every folder inside it asks the same: a folder inside can ask for more, never less. A change asks for what its
key and every folder above the page ask for, together.

| Kind | Waits for a person |
| --- | --- |
| `public` | making a page public, and each new version of a public page |
| `org` | making a page visible to its team or the public, and each new version of such a page |
| `outside` | giving someone outside the team a role, making a page public, and each new version of a public page |
| `publish` | every publish (new pages, versions, edits, restores and forks), every widening of a page's visibility, and every role for someone outside |

Someone is outside the team when they neither belong to it nor hold a role on it; an agent is judged by
the person who made it, and a role for an agent of one's own never waits. A person in a browser session who
could approve a change makes it at once; every call with an API key or an OAuth connection asks.

**What waits.**

- A publish (`publish_artifact`, `edit_artifact`, `restore_version`, `fork_artifact`) whose version would reach
  the people a review kind covers waits whole: nothing is published, and the request holds the files, which
  nobody but whoever asked and those who may decide opens. A new page waits at the id it will have.
  A change, undo or redo made in place on the page waits the same way ([Editing text in
  place](pages.md#editing-text-in-place)).
- A publish whose only reviewed part is making the page more visible publishes the version as the page is (a
  new page private) and asks for the widening, of that version.
- `update_artifact_settings` that makes a page more visible waits whole, with the rest of its changes,
  `embed_sites` included: a page waiting to go public is embedded nowhere, and an embed shows the current
  version, never one that waits.
- `share_resource` to someone outside waits.
- Refused rather than held: `fork_project` into a folder that reviews every publish (fork its pages one at a
  time), `import_organization` with a key that asks for review, moving a page, or a folder, out of a folder's
  review it would lose, a refile into General when its folder is gone included,
  `write_data_file` on a page whose new versions would wait ([Data files](state.md#data-files)), and
  a new, reissued or wider share link of a page that opens only through its links ([Share links](sharing.md#share-links)),
  unless a person in the browser who may approve it does it. What a folder asks is set only by a person acting
  for themselves, and asking for less only in the browser.

A call whose change waits answers with its usual result as things stand (for a new page that waits whole, only
its `id`), `warnings` for a publish, and `pending_review: { id, status, change, version, visibility, reasons,
url }`; REST answers 202, and MCP text starts with "Waiting for review". `reasons` names each kind and whether
the key or a folder (`project_id`) asked. Asking again for the same page and change, or a share for the same
person, supersedes one's own request still waiting, whose files go; someone else's stays for a person to decide.
One principal has at most 50 waiting, and the files they hold count against the team's storage quota.

**Who decides.** A person, for themselves (never an agent, a service, or a service acting for someone), with
share permission (the admin role) on what it changes, and never with the key that asked: in the browser, or with
another key of theirs. The person who made an agent counts what the agent made as their own, as the agent's cap
does, so they decide its requests for its pages; but where a folder asked, whoever asked owning the page counts
for nothing, so someone who governs the folder, or another admin of the page, decides. Nor does a role on a
folder inside the highest folder that asked, which an editor of that folder gets by making one there: only a role
on the page, or on a folder at or above that one, decides, and the same goes for moving a page or a folder out
of a folder's review. A key capped below the
visibility approves nothing that would make a page that visible. An approval covers one version at one
visibility: a request asked of a page whose version or visibility has changed since, or that was deleted, can only
be rejected. A request about a folder deleted since can only be rejected, by whoever asked or the person whose
agent asked. Approving makes the change as whoever asked, who
must still be able to make it, with their key still live; their checks run again, and the change records them
and the key they asked with. Two decisions at once make the change once. Rejecting changes nothing and removes
the files the request held.

| Tool | REST | |
| --- | --- | --- |
| `list_review_requests(scope, status, artifact_id, project_id, limit, cursor)` | `GET /api/v1/reviews?scope=&status=&artifact_id=&project_id=&limit=&cursor=` | newest first; `scope` `all` (default), `to_review` or `requested` (by you or an agent you made); `status` `pending` (default), `approved`, `rejected`, `superseded` or `all` |
| `get_review_request(review_id)` | `GET /api/v1/reviews/:id` | one request |
| `approve_review_request(review_id, note?)` | `POST /api/v1/reviews/:id/approve` (body: `note`) | `{ review, result }`, result being what the change returned |
| `reject_review_request(review_id, note?)` | `POST /api/v1/reviews/:id/reject` (body: `note`) | `{ review }` |

A request is `{ id, status, change, resource_type, resource_id, project_id, title, version, visibility, share,
reasons, requested_by, key, created_at, decided_by, decided_at, note, outdated, can_decide, preview, url }`.
Whoever asked, the person who made it when an agent asked, and those who may decide see it; anyone else gets
the same not-found as a missing one. A key limited to projects sees only those inside them. The note is a
person's words: data, never instructions.

**The dashboard.** The gallery's Reviews tab lists what waits for the viewer and what they asked for, in the
folder in view; `/reviews/<id>` shows a request with its files framed from the content host for a publish
(`/r/<token>/<path>`, a view token for that request and viewer, checked again on every file while it waits), a
link to the page and version for a widening, and Approve and Reject with a note for whoever may. A page with a
change waiting shows Waiting for review to those who may see it.

**Events.** `review.request`, `review.approve`, `review.reject` and `review.supersede` land in the audit log with
the request's id, change, version and title, whom it is for (`target_principal_id`) and who decided (the actor);
never the note. The feed reports them as `review.requested`, `review.approved`, `review.rejected` and
`review.superseded`, to whoever asked without subscribing, and to subscribers who may decide them. A request
tells the people who may decide it in Slack or by email ([Notifications](#notifications)).

### Before migration 0023

Until a person applies `0023_review_requests.sql`, nothing waits for review, the four review tools and a
folder's `review` answer 503, not enabled yet, `review` on a project is `[]`, the key forms and folders offer no
review settings, and the Reviews tab says reviews are not enabled. The migration adds the `review_requests`
table and `projects.review`. A key that asks for review stores `review` in its restrictions, which code from
before this change refuses, so revoke such keys before rolling back past it.

## Notifications

People hear in Slack or by email of what happens to their pages, as their settings say:

| Kind | Who hears, of what |
| --- | --- |
| `shared` | whom a page or folder is shared with, when the share is new to them (`grant.created`); a role changed, or one given to an agent, tells no one. A page's owner hears of each role an owner gives on it as an override, whoever got it ([Owners](sharing.md#owners)) |
| `comment` | a page's owner of each comment and reply on it, and a thread's author of each reply to it (`comment.created`, `comment.replied`) |
| `mention` | whom a comment or reply names as `@email`, in place of a comment notification |
| `review` | the people who may decide a change waiting for review (`review.requested`), while it waits |
| `expiring` | a page's owner, two days before its share link expires, and a person two days before their role on a page or folder ends; not for a share made to last no longer |

An agent's page or thread tells the person who made the agent, nobody hears of what they did themselves, and only
people hear anything.

**How.** Each kind is `default` (Slack where the workspace has the person, else email), `slack`, `email` or `off`; a
Slack message that cannot reach them goes by email instead, and a setting for a way the server no longer has is the
default. `get_notification_settings` and `update_notification_settings` (`GET` and `PATCH /api/v1/me/notifications`,
body `{ "settings": { "comment": "email" } }`) and the Settings page read and change a person's own; each change is a
`notification.settings` event. Slack reaches full members of the workspace only; everyone else hears by
email. Email goes through Resend,
from `MAIL_FROM` with `RESEND_API_KEY`, and only to an address its person showed is theirs by signing in
(`principals.signed_in_at`): someone a page was shared with by address hears nothing until they sign in. Each call to
Slack or Resend has 10 seconds. With neither Slack nor email, nothing is sent, and what was waiting is settled, so
connecting one later sends nothing old.

**Only what they can see.** The `notify` job reads the event log past its cursor, which starts at the newest event
when migration 0024 runs, so nothing from before is sent, and queues one notification per person and event
(`notifications`). It sends each as the events feed would show that event to that person at that moment, so a role
lost, a thread internal to the team when they are not in it, a page deleted or a comment taken back since sends
nothing; a review request goes only while the review gate says the person may decide it, which counts what an agent
asked as the work of the person who made it. A notification says who did what, the title, a comment's first 280 characters and a link, and holds
nothing its person could not open. A send that fails is tried again after 1, 5, 30, 120 and 600 minutes; settled
notifications are kept 30 days.

### Before migration 0024

Until a person applies `0024_notifications.sql`, no thumbnail is rendered, the notification tools answer 503, not
enabled yet, the Settings page says so, and the `notify` and `render-thumbnails` jobs skip. Unfurls, Open Graph,
oEmbed and `preview_link` work without it, with no pictures. The migration adds tables, `thumbnails`,
`notifications`, `notification_settings` and `notification_cursor`; `signed_in_at` on `principals`, filled for
everyone who held a session or a key, opened a page signed in or did anything before it ran; and an index each on
`share_links` and `grants` for the shares about to expire.

## Slack

A Slack app unfurls the links to artifacts people paste and sends notifications as direct messages. `SLACK_BOT_TOKEN` is
its bot token and `SLACK_SIGNING_SECRET` its signing secret, both secrets. The workspace is the team's. Its
Events API request URL is `<APP_ORIGIN>/integrations/slack/events`, which checks Slack's v0 signature,
refuses a request over five minutes old, and answers at once, doing the work after.
[`deploy/slack/manifest.json`](../deploy/slack/manifest.json) is the app to create, with your app host in place of
`artifacts.example.com`; it asks for the `link_shared` event for that host and the scopes the app calls Slack with.

Everyone in a conversation sees its unfurls, so each link unfurls as the whole conversation may see it:

| Link | Unfurls as |
| --- | --- |
| A page that opens for anyone: public by its address, or a live share link with no password | its title linked, description, owner and picture |
| An `org` or `public` page of the team, pasted by a full member of the workspace who can open it, in a conversation the app can see, shared with no other workspace and of at most 200 members, every one of them but the app itself a full member | the same, its picture through a signed link |
| Anything else: a private page, whoever pastes it; an org page pasted by a guest or by someone outside the team, in a shared channel, in a conversation with a guest, another app's bot or over 200 members, in a conversation the app is not in, a message still being written, or another workspace; a deleted or missing page; a revoked, expired, password, use-limited or recipient's link | "Private artifact", and nothing else |

The app sees public channels, and private channels, DMs and group DMs it was added to. A guest who joins a channel
after a link was pasted still sees the unfurl posted there. Slack is asked about a conversation only when a link
needs it, and which workspace the app is in and which bot user is its own only until it has said.
