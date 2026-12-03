# Pages

What a page is made of, its versions and how each was made, editing in place, forks and templates, the trash,
the gallery and search, and knowledge entries.

## Artifact contract

Paths are relative (`index.html`, `assets/app.js`; letters, digits, `. _ - @ + ~`), and every
artifact needs an `index.html`. Reference files with relative URLs, never a leading slash. Scripts
may load from cdnjs.cloudflare.com and cdn.jsdelivr.net, fonts from Google Fonts, images from any
https host. Cookies are unavailable, and `localStorage` and `sessionStorage` last while the page is open; a page keeps
data with [saved state](state.md#saved-state), which keeps its `localStorage` too ([localStorage](state.md#localstorage)). Up to 500 files and 25 MB per version unless the
instance sets `MAX_FILES` or `MAX_MEGABYTES`, within the quotas above. A public artifact may hold no secrets
(Abuse controls).

A folder can also arrive zipped, as `zip` (base64) in place of `html` or `files`. The server drops directories
and what macOS and Windows add (`__MACOSX`, `.DS_Store`, `Thumbs.db`); when `index.html` sits inside one folder,
that folder becomes the top, and a file outside it is refused. An archive is refused whole when an entry is
encrypted, a symbolic link, ZIP64, compressed other than by deflate, or named outside the folder (`../`, `/`, a
drive, a backslash), and when its declared sizes add up past the version limits. Inflating stops at each entry's
declared size, so a small archive cannot unpack past what one version may hold.

## React components

A publish whose files hold one `.jsx` or `.tsx` component and no `index.html` becomes a page: the server compiles
the component with [Sucrase](https://github.com/alangpierce/sucrase) to a `.js` file of the same name and writes an
`index.html` that mounts the component's default export. This is the shape of a Claude artifact. The page loads
Tailwind's browser build (4.3.4) and, through an import map, each module below as an exact version's build on
cdn.jsdelivr.net: React, and the libraries Claude's artifacts are written against.

| Import | Package and version |
| --- | --- |
| `react`, `react/jsx-runtime`, `react-dom`, `react-dom/client` | react and react-dom 18.3.1 |
| `lucide-react` | lucide-react 0.263.1 |
| `recharts` | recharts 2.13.3 |
| `lodash` | lodash-es 4.18.1, so named imports work too |
| `d3` | d3 7.9.0 |
| `mathjs` | mathjs 15.2.0 |
| `papaparse` | papaparse 5.7.0 |
| `xlsx` | xlsx (SheetJS) 0.18.5 |
| `chart.js`, `chart.js/auto` | chart.js 4.6.1 |
| `three` | three 0.128.0 (r128) |
| `plotly` | plotly.js-dist-min 3.7.0 |
| `tone` | tone 15.1.22 |
| `mammoth` | mammoth 1.13.0, its browser build |

papaparse and plotly are CommonJS builds with a default export alone, so `import * as Plotly from "plotly"` and
named imports from either are read from that default, as a bundler reads them. Two of these builds import React
18.2.0, which the import map points at 18.3.1, so one copy of React runs. xlsx 0.18.5 is the last SheetJS release on
npm; later ones, which fix its advisories for crafted spreadsheets, are only on SheetJS's own CDN, which pages cannot
load. Any other import, a relative one or shadcn's `@/components/ui/*` included, is refused with the list of what it
imports, since nothing is bundled. Other files in the publish are kept as they are. The compiled version is an
ordinary page: editing it later edits the `.js` and `index.html`, not the original source.

## Importing a page from a URL

`import_url` (`POST /api/v1/artifacts/import`, `artifacts import <address>`, or Import from URL in the gallery)
publishes a copy of the page or file at a public `https` address as a new private artifact. With `artifact_id`
(`POST /api/v1/artifacts/:id/import`, `artifacts import --id`) it publishes it as that artifact's next version, which
is how an imported page is refreshed. It takes `title`, `description`, `visibility`, `project_id`, `message`,
`expected_version` and `provenance` as `publish_artifact` does; a new artifact's title defaults to the page's
`<title>`, or its address.

- **An HTML page** is saved as `index.html` with what it needs to render: its stylesheets and what their `url()` and
  `@import` name, scripts, images (`srcset` and a lazy loader's `data-src` and `data-srcset` included), fonts and
  icons, each saved under `assets/` with its reference pointed at the copy. Scripts, stylesheets and fonts from the
  CDNs pages may load from (cdnjs, jsDelivr and Google Fonts) stay where they are. Whatever else is not brought in
  keeps its full address and is listed in the result's `import.not_imported` with the reason: an `http` address,
  audio and video, embedded pages, a file that failed or was not what the page used it as, and whatever would pass a
  limit. Links to other pages become full addresses and are not followed, `<base>` loses its address, and an
  element pointed at a copy loses its `integrity`.
- **A PDF, an image, or a Markdown, CSV, JSON or text file** is saved under its own name beside an `index.html` that
  shows it: a picture as an image, text escaped as it is, the shape [Copy contents](#copying-a-pages-source) copies,
  and a PDF drawn page by page with PDF.js (pdfjs-dist 4.10.38 from jsDelivr), since browsers show no PDF inside a
  sandboxed frame, with a link to download it. A type that says nothing of what a file is, such as
  `application/octet-stream` or a raw `text/plain`, is read by the address's extension. Anything else is refused.
- **Nothing runs while importing.** A page that draws itself with scripts comes as its HTML, and pages behind a
  sign-in are out of reach, since no request carries cookies or credentials.

Fetching goes through the guard webhooks use (`src/network.ts`): `https` only, no user name or password, and every
address, each redirect's included, must resolve to public internet addresses only, checked before it is asked.
Redirects are followed by hand, at most 5. Each request times out after 10 seconds and the whole import after 30, and
each sends `User-Agent: String-Artifacts-Import/1` and nothing of the caller's. An import makes at most 100 requests,
redirects included, and looks each name up once, so with a write for each file it keeps it stays far inside a
Worker's 1,000 subrequests. It keeps no more files than `MAX_FILES` and no more bytes than `MAX_MEGABYTES`, counted as
they arrive. A page larger than that is a 413; an address refused, an answer other than 2xx or a type it does not take
is a 400 that says why. On a server you host, each request goes to the address that was checked
([security model](security-model.md#imports)).

Who may import is who may publish there, decided before anything is fetched: a person signed in, or a key that can
write. Publishing with no key cannot import. An import counts against the key's per-minute writes, and in the browser
against the same limit by the person's own id. The version's `provenance` records `source_url`, `fetched_url` and
`fetched_at` ([How each version was made](#how-each-version-was-made)), and the `artifact.import` event names the
two hosts, never the addresses, which may carry a token. The result is the publish's, with `import`: `source_url`,
`fetched_url`, `fetched_at`, `content_type`, `files`, `bytes`, `requests`, `not_imported` (the first 100) and
`not_imported_total`.

## Comparing and restoring versions

Anyone who can open an artifact can compare two of its versions; `diff_versions` and the viewer's
Compare control return the same thing:

- every file of either version with its status (`added`, `removed`, `changed` or `same`) and its
  size in each (`bytes_from`, `bytes_to`, null where the file is absent). Every version's manifest
  records each file's SHA-256 (`files[].sha256` in `read_artifact`), so statuses come from the
  manifests; files of versions published before that are compared byte for byte;
- for one file, `index.html` unless `path` names another, a unified diff (`--- v1/index.html`,
  `+++ v3/index.html`, three lines of context) computed line by line in `src/diff.ts`, Myers'
  algorithm with no dependencies. An added or removed file is diffed against `/dev/null`. Binary
  files and text files over 1 MB get a status only, with `diff: null` and a `note` saying why.
  A diff holds the page's own text, so it is data to an agent like anything else it reads (see
  [Reading as an agent](agents.md#reading-as-an-agent)).

A missing version is refused with `read_artifact`'s error, an artifact the caller cannot open is
the same 404, and one in the trash the same 410.

`restore_version` brings an earlier version back as the next one: version N+1 points at the
restored version's files (`blob_prefix` and manifest), so no bytes are copied and every earlier
version stays readable. The artifact's title, description, visibility and team stay as
they are; the new version records the restorer's surface and provenance, a `message` that defaults
to "Restored v<k>", and `restored_from`, which `list_versions` and `read_artifact` return (null for
a publish). It needs the editor role, a key that can write, and the right to publish (see
[Roles and sharing](sharing.md#roles-and-sharing)). A version whose files the current version already serves, the current version
itself included, is refused with a 400, and the viewer offers no Restore for it. `expected_version`
and a racing publish are handled as for publishing, and a lost race removes nothing, since the files
still belong to the restored version. Each restore is an `artifact.restore` event with `version` and
`restored_from`.

In the viewer, the Versions menu holds a Compare form (two version selects) and, for its editors
who may publish, a Restore button beside every version but the current one. At the top of the menu,
links step to the previous and the next version, Changes opens `?diff=<N-1>..<N>` for the version in
view, and an older version whose files the current one does not serve gets Restore v<N>. All of them
are plain links and forms, which work with scripts off.

The compare page, `/a/<id>?diff=<from>..<to>&path=<file>`, looks like a GitHub diff: how many files
changed, the files with their status, and the file in view as a card with its added and removed line
counts, both line numbers, `+` and `−` markers, hunk headers, and the words that changed marked
within each removed line and the added line paired with it. Only that file is read line by line;
the list links to each of the others. It is unified, or side by side with `&view=split`, a plain link.

`restored_from` comes with migration `0006_restored_from.sql`. Until a person applies it, a restore
still works and records nothing there; `list_versions` returns null for it either way.

## How each version was made

Every version records how it was made: who, what and where, never the prompt.

- `surface` is how it reached the service: `browser`, `rest` or `mcp`. The service records it from
  the request; a caller cannot set it. Every event records it too, and an event made with an API key
  records the key as `key_id`.
- `forked_from` is the version a fork copied its files from, recorded by the service on the fork's
  first version ([Forks and templates](#forks-and-templates)).
- `provenance` is what the publisher declares on `publish_artifact` (REST body or MCP argument):
  `agent` and `channel` (up to 40 of `a-z`, `0-9` and `-`), `conversation_url` and `source_url`
  (https only, up to 500), `session_id` (up to 200) and `model` (up to 100). It is optional and
  informational: stored as given, shown as reported by the publisher, never used to decide access.
  An unknown field, an invalid value or more than 2 KB in all is a 400.
- An import ([Importing a page from a URL](#importing-a-page-from-a-url)) sets `source_url` to the address
  asked for, and the service records beside it `fetched_url`, the address the page came from after
  redirects, and `fetched_at`, when. A publisher cannot declare either: `publish_artifact` refuses them,
  and only [importing the team](operations.md#importing-the-team) brings them back as another instance
  recorded them. "How it was made"
  shows them as "fetched" and the time.

| Who | Sees |
| --- | --- |
| Admins by the rule (`staff`) | everything: "How it was made" on the viewer page for each version, `provenance` in `read_artifact` and `list_versions`, and the event log |
| Members, service keys and signed-out visitors of public pages | `made_by` and `surface`, as "Made by Claude Code through MCP", and in `read_artifact` the declared `agent` and `model`; never the links or session |

Every artifact summary (list items, publish, settings and read results) carries
`made_by: { agent, label } | null` from its current version: `claude-code` is
"Claude Code", `gate-inbox` and `gate-inbox-<cli>` "Gate Inbox", `codex` "Codex", `claude-import`
"Imported from Claude", and any other agent its own name. Versions from before migration 0004 have
`surface` and `made_by` null; versions that declared nothing have `made_by` null. List items also
carry who published the current version, `published_by: { kind, name }` (a service, when it
published for the owner), and the key it used, `key: { id, name, revoked_at } | null`. The
key is null for a version published before keys were recorded; a revoked key still names what it
published.

## Editing text in place

People who may edit an artifact change its text on the artifact page, with no agent republishing it.
Who may is who may `edit` it: the editor role or above, with the right to publish (see
[Roles and sharing](sharing.md#roles-and-sharing)). Nobody else sees the Edit button, `?edit` gives them the
ordinary page, and the save route refuses them as any edit is refused: a 403 with the reason, or a
404 for a page they cannot open, each an `artifact.edit.denied` event. There is no separate switch;
lowering someone's role stops their edits. Editing through a share link is not offered.

**Edit mode.** Edit, on the current version of a page, opens `/a/<id>?edit`. Only that page's frame
token carries the edit flag, and only for it the content host appends
`<script defer src="/__edit.js" data-app="<APP_ORIGIN>">` to `index.html`, as it does the comment
script; comment anchoring is off in edit mode, and Open full page serves the page as published.
Inside the sandbox the script highlights the text under the pointer, and a click wraps that one text
node in a plain-text editable span. Enter, Tab or a click elsewhere hands the change to the viewer
page, and Escape puts the text back. Line breaks, formatting and drops are blocked and paste is
plain text. In edit mode the page's own handlers get no clicks, and no keys while a text is open, so
its links and buttons do nothing. The viewer page loads `public/ui/edit.js`, the one script the app
CSP's `connect-src 'self'` is for: it sends each change as the signed-in person, one at a time, and
drives Undo, Redo and Done, which saves an open text before it leaves.

**Saving.** `POST /a/<id>/edit` takes `{ "expected_version", "text", "replace_with", "preceding",
"following", "occurrence", "count" }`: the text node's text as the page showed it and as it is now,
the ends of the texts shown before and after it (200 characters each), and which of the page's texts
with that same text and those neighbours it is, of how many. It is a session route on the app host
behind the same-origin check every form post passes, and it answers JSON, refusals included, and
the saved text on success. The server (`src/point_edit.ts`) reads that version's `index.html` into
the runs of character data the parser shows as text nodes, never inside a tag, attribute, comment,
script, style, template, textarea or title, with character references decoded as the parser does; a
run holding a reference outside the supported common and legacy names is never matched. It takes
the run whose text and neighbours match, and picks among matching runs by `occurrence` only when
the source holds exactly `count` of them. Anything else is a 400 that says why, such as "That text
isn't in the page's source; a script may write it". If the text exists but its neighbours differ,
the refusal says "The text beside this text doesn't match the page's source; a script may change
it". Only the changed characters are replaced and what was typed is
escaped (`&`, `<`, `>`); before the change, any `&` or `<` the source left unescaped is escaped and
any reference closed with `;`, so nothing can join it into markup, and the page must read back as
exactly that change or it is refused. Every other character, line endings included, stays byte for
byte, and a no-break space the browser wrote for a typed space is saved as a space. The new
`index.html` goes through `editArtifact` with `expected_version`, so a page that moved on is a 409
and nothing is overwritten. A text holds up to 3,000 characters. Each save is its own version, with
a message naming the change ("Removed “Acme”", "Changed “draft” to “final”"), and like any
`edit_artifact` version it stores a copy of every file.

**Undo and redo.** Ctrl/Cmd+Z and Shift+Ctrl/Cmd+Z, or the buttons. While a text is open they step
through its typing. After a save they undo or redo saved edits, newest first: `{ "expected_version",
"step": "undo" | "redo", "edit": <the version the edit made> }` restores the version the edit started
from, or the edit's own, through `restoreVersion`, as the next version and with no bytes copied
("Undo v12: Removed “Acme”"). The server does so only while the current version serves exactly the
other side's files, so an undo never takes back a change made since (409), and only for a version a
point edit made (400). The history lasts as long as the page; Versions keeps every step after that.

**Review.** Where a person must approve the page's changes first ([Review before a page reaches more
people](collaboration.md#review-before-a-page-reaches-more-people)), a save, undo or redo publishes nothing: it answers
202 with `pending_review`, the text goes back to what is live, and the bar says Waiting for review with
a link to the request. Approving publishes it as that point edit, its event included, so it can be
undone afterwards.

**Audit.** Every save, delete, undo and redo writes an `artifact.point_edit` event in the batch that writes its
version, beside the usual `artifact.publish` or `artifact.restore`: `version`, `path` (`index.html`),
`kind` (`edit`, `delete`, `undo` or `redo`), `edit` for an undo or a redo, and the changed words `before` and
`after`, at most 500 characters each. Deletes and their undo and redo events also carry `target`
(`element`, `row` or `column`) and `tag`; see [Deleting parts in place](#deleting-parts-in-place).
`list_audit_events`, the audit page and its CSV show them.

Agents keep using `edit_artifact`, which is unchanged, and point edits and deletes add no tool. They need no
migration: the events land in `events` on every schema, with the audit columns once
`0011_organizations_audit.sql` is applied.

### Deleting parts in place

In edit mode, Select switches from changing text to picking parts of the page. Hovering outlines the
part under the pointer and a click selects it: an element of the body (a paragraph, heading, list or
list item, image, figure, section, quote, code block, form, iframe, or a whole `<svg>`), or, from a
click in a table cell, that cell's row. Column switches to the cell's column, Row back, and Wider to
the part around the selection (row, table, section and so on). Delete, or the Delete or Backspace
key, removes it; Esc clears it. Never `html`, `head` or `body`, a lone cell, `col` or `colgroup`, or
anything inside script, style or template, or SVG or MathML markup inside an `<svg>` or `<math>` (HTML
in a `foreignObject` is HTML). A part holding a script, style, stylesheet link, `meta`, `base` or
template, in HTML or SVG, is refused, since removing it changes what nobody sees.

**Locating.** `POST /a/<id>/edit` takes `{ "expected_version", "delete": "element" | "row" | "column",
"tag", "digest", "preceding", "following", "occurrence", "count" }`, plus `"column"` (from 1) and
`"rows"` (the table's row count) for a column. `digest` is the SHA-256, in hex, of the part's shown text
with whitespace collapsed; the neighbours and place are as for a text. The server
(`src/point_delete.ts`) builds the element tree of `index.html` as the parser does: void elements,
quoted attributes, comments, raw-text elements, and the ends the source leaves out (an unclosed `p`,
`li`, `dt`, `dd`, `td`, `th`, `tr`, table section, `option` or ruby text, and the implied head, body
and `tbody`). Where the parser builds something the source doesn't say, such as a formatting element it
opens again, content it moves out of a table, a stray `</p>` or markup inside `select`, the delete is
refused with the line. So is a part the source doesn't hold, other neighbours, or another count. The
cut runs from the start of the start tag to the end of the end tag, or to where the end is implied,
and takes the lines the part is alone on, outside `pre` and `textarea`. The page must read back as
exactly that removal, every other byte unchanged.

**Tables.** A row is its `<tr>`. A column is its cells in every row of `thead`, `tbody` and `tfoot`,
by the table's grid, with its `<col>` (and a `colgroup` holding only that). A cell spanning that
column, a cell spanning into or out of a deleted row, a `col` spanning it, rows of different widths, or
a row count or column the page shows differently are refused. So is a table's only row or only
column: delete the table instead.

Each delete is its own version, named for what went: "Deleted paragraph “Draft”", "Deleted image
“Logo”" (its alt text), "Deleted table “Totals”" (its caption, else its first row), "Deleted row 3 of
table “Totals”", "Deleted column 2 of a table". Undo and redo work as for a text, and so does the
review gate. The `artifact.point_edit` event has `kind` `delete`, `target` (`element`, `row` or
`column`), `tag`, and the removed text in `before` (500 characters, cells apart by " · "), with
`after` empty; the undo and redo events carry `target` and `tag` too.

## Copying a page's source

Copy contents, the last control on the viewer page's bar, copies the source of the version in view:
a Markdown, text, CSV or JSON file published on its own, beside the `index.html` made to show it, as
that file, and any other version as its `index.html`. An image or a PDF published on its own has no
button. The button links to `/a/<id>/source?v=<N>`, which reads the version for whoever may open it
and refuses anyone else as the viewer page does. It answers `text/plain; charset=utf-8` with
`X-Content-Type-Options: nosniff`, so the app host never renders a page's bytes. With scripts off the
link opens the text in a new tab; `public/ui/viewer.js` copies it instead and says so in its tip.

## Forks and templates

`fork_artifact` copies one version of an artifact the caller can open, the current one unless
`version` names another, into a new artifact the caller owns, at a new link. Each file is read and
written once, a few at a time, so the copy serves the same bytes from files of its own, which
deleting or purging the source never takes. The copy keeps the source's title unless `title` gives
one, and its description; it starts `private` unless `visibility` says otherwise, and lands in
`project_id` or the caller's General project, as a new publish does. It is a publish in every other
way too: it needs the right to publish and the editor role where it lands, with a key that can
write; it counts against the quotas and the instance's file and size limits; and a public copy may
hold no secrets, while a private or org one returns the secret scan's `warnings`. A source the caller
cannot open is the same 404 as reading it, one in the trash the same 410 and one taken down the same
451. The viewer's Clone menu does the same for the version in view, for anyone who can open the page
and publish, with a title to pick: the copy lands where a new page naming no project does, and its
own page moves it.

Where a copy came from is recorded by the service, never declared: the copy's first version holds
`forked_from` as `<artifact id>@<version>`, and its `made_by` stays what the forking agent declared.
Every artifact summary, and `list_versions` on that first version, return
`forked_from: { artifact_id, version, title, url } | null`: null for an artifact that is not a fork,
and every field null for a caller who cannot open the source, such as someone on a public copy of a
private page, or anyone once the source is deleted. The viewer says "forked from" with a link to the
source, or "forked from a page you cannot open". Events: `artifact.fork` on the source with
`{ version, to }`, and the copy's `artifact.create` with `forked_from`.

An artifact or a project is a template once its admin says so with `set_template`, or `is_template`
on `update_artifact_settings` and `update_project` and their PATCH routes; General never is.
`list_templates` lists, newest first, the templates the caller can see, artifacts and projects in one
list with a `resource_type`, each as `list_artifacts` and `list_projects` show it: its
team's, and those shared with it. `project_id` narrows it to what is inside one project, and
`query` to titles and names that contain the text. An artifact an admin took down leaves the list
until it is reinstated, since nobody can fork it.
`fork_project` copies a project into a new one named `name`, at the top level of the caller's
team or inside `parent_id`: every artifact filed in it that the caller can open, each copied
as `fork_artifact` copies one and private, but not the projects inside it. It needs the editor role
and the right to publish where the new project goes, and copies at most 50 artifacts and, in all, as
many files and bytes as one publish (500 files and 25 MB unless `MAX_FILES` or `MAX_MEGABYTES` set
others); anything bigger is a 413 that asks for one fork at a time. The new project and every copy
are written in one batch, so a refused or failed fork leaves nothing behind, each copy spends one of
the key's daily publishes (`quota_publishes_per_day`), and the project's `project.create` event
carries `forked_from`. Each change of a template is a `template.set` event
with `resource_type` and `template`. The gallery's Templates tab lists the templates, each with Use
template: a page forks into a folder the caller picks, a folder into a new one with the name given.

Before `0019_fork_templates.sql` is applied, forks still work and record their source only in their
events, so `forked_from` is null everywhere and stays null for them afterwards; `set_template`,
`is_template` and `list_templates` answer 503, not enabled yet, and the Templates tab says so.

## Trash

Deleting an artifact moves it to its owner's trash; it does not remove it. Its link stops working at
once: the viewer page, `read_artifact`, `list_versions`, `/api/v1/artifacts/:id` and the content
host answer 410 to anyone who could open it before it was deleted, and 404 to everyone else, so
deleting reveals nothing that was hidden. It leaves every list but its owner's trash
(`list_artifacts` with `scope: trash`, or the Trash tab in the gallery), whose items carry
`deleted_at` and `purge_after`. Its files stay in storage until `purge_after`, `TRASH_DAYS` after the
delete (a Worker var; 30 days without it, 0 for no trash at all), or the `trash_days` its team's
settings hold, a whole number of days up to 3,650. Until then its admins can restore
it, every version as it was, at the same link and for the same people: the Trash tab,
`restore_artifact` or `POST /api/v1/artifacts/:id/restore`. "Delete now" (the Trash tab,
`purge_artifact`, `DELETE /api/v1/artifacts/:id?purge=true`) ends the window at once, on a trashed
artifact or a live one; any other `purge` value is a 400. Deleting, restoring and deleting now need
the admin role on the artifact, which the instance's admins do not get by being admins, and a write
key; doing any of them again changes nothing.
The events are `artifact.delete`, whose detail holds `purge_after`, `artifact.purge_requested` for
Delete now, and `artifact.restore_from_trash`, each recorded only when its write applied.

The Cron Trigger in `wrangler.jsonc` (`triggers.crons`, every minute) calls the Worker's
`scheduled()` handler, which runs the jobs in `src/jobs.ts` one after another, each within its own
time budget. The purge job takes up to 20 artifacts whose window has ended, oldest first. For each it
sets `purged_at`, deletes everything under `artifacts/<id>/` in storage, and records `artifact.purge` as
the `system` account, which migration 0005 creates; `/admin` does not list it and no key can be
issued for it. One it cannot finish, because storage failed or the budget ran out, goes back to the end
of the queue and is retried on a later run. An artifact cannot be restored once its window has
ended, even in the minutes before the job reaches it, and the job claims each one before removing
any file, so a restore never races the purge: restoring answers 410 with the date it was purged.

Before `0005_trash.sql` is applied, deleting still moves an artifact to the trash and keeps its
files, recording the purge date only in its `artifact.delete` event. Nothing is purged, and the
trash list, restoring and deleting now answer 503, not enabled yet. The migration gives each
artifact deleted that way the purge date its event recorded, and marks artifacts deleted before the
trash existed, whose files went at the time, as purged.

## Light and dark

Every page the service renders follows the system's light or dark setting. The header's theme button
switches between system, light and dark, and the choice stays in that browser. The artifact's own page
is someone else's, so it is left as published; the viewer page tells its frame the theme in effect, at
load and whenever it changes, with `{ type: "string-artifacts.theme", theme: "light" | "dark" }`. A page
that supports dark mode can follow it:

```js
addEventListener("message", (event) => {
  if (event.data?.type === "string-artifacts.theme") document.documentElement.dataset.theme = event.data.theme;
});
```

A page that does not listen stays as it is, on a white frame.

## Thumbnails and link previews

**Thumbnails.** Every version gets a picture of the top of its page, 1200 by 630 pixels as JPEG, for the gallery's
cards and for link previews. The `render-thumbnails` job in `src/jobs.ts` takes the current version of each live
artifact that has none, newest first, six a run; a version that cannot be rendered is tried again an hour on, three
times in all (`thumbnails`, migration 0024), and a browser that goes away mid-run costs the page no try. A page whose
owner is disabled waits for another owner. Everywhere a picture shows, it is the one of the version shown, and none
while a newer version renders, since what an older one showed may be gone from it.

The renderer is a browser the server drives over the Chrome DevTools Protocol (`src/renderer.ts`): on Cloudflare the
Browser Run binding (`browser` in `wrangler.jsonc`, which creates nothing in the account), elsewhere whatever
`BROWSER_URL` names, such as headless Chrome started with `--remote-debugging-port` or a browser service that serves
CDP ([docs/deploy](deploy/README.md#settings)); with neither, nothing is rendered. An `http://` or `https://`
address is asked for its browser's socket at `/json/version` under its own path and query, which the socket keeps, as
a service's token needs; a name on plain `http://` is reached by the address it resolves to, since Chrome answers no
other Host. Each picture is taken in a page and a browser context of its own, closed after. A run keeps to its 30
seconds: opening the browser may take 15, one picture 20, and none starts with under 5 left.

**In the sandbox.** The browser opens `<content origin>/shot/<token>`, a page of the content host that frames the
version's entry page from `/t/<token>/` with `sandbox="allow-scripts"`, under a CSP of `default-src 'none'` with
`frame-src` the content origin. So the page runs as every viewer's does, under the content host's `sandbox` CSP
without `allow-same-origin`, and besides cannot navigate the browser, open a window, submit a form or show a dialog;
a frame it sends elsewhere stays blank. The token reads as the artifact's owner reads it, for ten minutes, may be
framed only by the content host, adds no comment, edit or saved-state script and records no view; a page that
answers with an error status is not pictured. Pictures are kept under the artifact's own prefix,
`artifacts/<id>/thumbnails/<version>.jpg`, so purging it removes them. On a server you host, the browser fetches
the page's CDN scripts and images from any https host as a viewer's would, so keep it off internal networks.

**Who gets one.** A picture is served where its page opens: `/a/<id>/thumbnail?v=<version>` to whoever may open the
artifact, and signed out for a page that opens for anyone by its address; `/s/<token>/thumbnail` to whoever holds a
share link while it previews, live, with no password, no use limit and no recipient's label; and
`/thumbnails/<signed>`, the link a Slack unfurl carries, for 30 days, while the server's Slack app serves the
team it was signed for and the page is `org` or `public` there. Anything else is the same 404 as a page with
no picture.

**Open Graph and oEmbed.** A page that opens for anyone at its link, a public one by `/a/<id>` until one of its links
is first revoked, or by a share link that previews, carries Open Graph tags for whoever fetches it signed out:
`og:title`, `og:description` (its description, or its owner's name), `og:url`, `og:image` with its size once it has
a picture, `twitter:card`, and an oEmbed discovery link. `GET /oembed?url=<link>` answers the same pages as a `link`
with `title`, `author_name`, `provider_name` and the picture as `thumbnail_url`, which it leaves out when `maxwidth`
or `maxheight` is smaller; anything else, an org page included, is one 404. A page's owner is named by name alone,
never by address. A site that fetches a card for a page that does not open for anyone, by a user agent naming
Slackbot, LinkedInBot, Iframely and the like, or calling itself a bot or a preview, gets a page whose card says only
"Private artifact", the same for a private, org or missing page, where a person's browser is sent to sign in; an
app's own browser, LinkedIn's or Slack's, is a person's. A deleted or taken-down public page answers a fetcher 410 or
451, as it does anyone, and a fetcher reading a share link spends none of its uses. `robots.txt` lets those fetchers
read `/a/`, `/s/`, `/oembed` and `/thumbnails/` on the app host; every other crawler is refused everywhere, and every
response still says noindex.

**`preview_link`.** `preview_link(url)` (`GET /api/v1/preview?url=`) says what a link shows where the caller pastes
it: `{ url, private, title, description, owner, version, visibility, thumbnail }` for a page the caller may open, or
`private: true` with the title "Private artifact" and nothing else. A private page always previews as private, its
owner's own link included, since a preview shows to everyone where it is pasted; a share link previews only while it
opens for anyone with nothing to give: no password, no use limit, and not a recipient's. The picture is linked only
for a page that opens for anyone.

## Gallery views and favorites

Each gallery tab lists the pages that `list_artifacts` returns for its row below, so an agent gets the
same pages over MCP and REST. The landing page opens Recent; Shared with you also defaults to the
latest update or share. There is no recently opened order. The role and sharer on Shared with you, and the folders above the pages
on Shared with you and Favorites, are the gallery's own. Its search box and sort apply to every tab,
those folders included, and switching tabs keeps both; a search of page text ([Search](#search)) comes
best first rather than in the sort. The folder tree stays beside every tab, a
folder opens on the tab it was clicked from, and a starred folder opened from Favorites lists
everything in it.

| Tab | Lists | `list_artifacts` |
| --- | --- | --- |
| Recent (default) | every accessible page, ordered by its latest update or live share to the viewer, including a share of a folder above it | `scope: all, sort: recent` |
| Mine | everything the viewer owns, private pages included | `scope: mine` |
| Shared with you | other people's pages the viewer holds a grant on, directly or on a folder above them, or that were filed in a folder the viewer made; each with the viewer's role and who gave the grant that role comes from (its owner, for one filed in the viewer's folder); and above them the folders someone else made that the viewer holds a grant on | `scope: shared` |
| Team | the `org` and `public` pages of the team, each saying who created it | `scope: org` |
| Public | the `public` pages of the team | `scope: public` |
| Favorites | the pages the viewer starred, and above them the folders they starred | `favorite: true` |
| Trash | what the viewer deleted and can still restore | `scope: trash` |

A star marks an artifact or a project for one principal: a person's stars are theirs, and an agent's
are its own. No other caller lists them, though admins see starring in the activity log. Starring needs what opening needs, the viewer role, and a key that can write, so a
`read` key is refused with a 403; a page or folder the caller cannot open is the same 404 as a missing
one. It changes nobody's access, and starring or unstarring again changes nothing. Each change is an
`artifact.favorite`, `artifact.unfavorite`, `project.favorite` or `project.unfavorite` event, and each
refusal an `<artifact|project>.favorite.denied` one. A star stays on a page through the trash, and
unstarring also works on a page in the trash or taken down; starring one there is a 410 or a 451, so
a taken-down page's card offers only an unstar. In the gallery a ☆ on every card, every folder and the viewer page posts `/a/<id>/favorite` or
`/projects/<id>/favorite` (`favorite=true` or `false`) and comes back to the page it was clicked on.

- `favorite_resource` and `unfavorite_resource` take `resource_type` (`artifact` or `project`) and
  `resource_id`, and return `{ resource_type, resource_id, favorite }`; REST is `PUT` and `DELETE
  /api/v1/favorites/:type/:id`.
- `list_artifacts` takes `favorite: true` for only what the caller starred, within its scope. A
  `public` page the caller starred is listed under `all` and `public` wherever it is from: whoever
  starred it had its link already. For an agent this is the curated working set ("update my starred
  dashboards"), and its starring is a write like any other, so a read-only key cannot do it.
- `list_projects` takes `favorite: true` for only the projects the caller starred, from every level
  unless `parent_id` names one.
- `list_artifacts` takes `sort`: `updated` (the default) and `created` list newest first, `title` lists
  A to Z ignoring case, with the id breaking ties. `recent` lists by the later of the artifact update
  and a live artifact or ancestor-folder grant to the caller; expired, revoked and other people's grants do not
  affect it. `views` (Most viewed in the gallery) lists first the
  pages whose analytics the caller may read, by their views over the last 30 days, then the rest; ties go
  to the most recently updated ([Analytics](operations.md#analytics)). `next_cursor` holds the order it was made in, and a
  cursor from one order is a 400 on another; one from before sorting existed is the default order's.
- Every artifact summary and every project summary carries `favorite: true | false` for the caller.

Before `0012_favorites.sql` is applied, `favorite_resource`, `unfavorite_resource` and `favorite: true`
answer 503, not enabled yet; the gallery offers no stars, and its Favorites tab says favorites are not
enabled; every `favorite` is false; and everything else, the sort included, works.

## Search

`search_artifacts` finds artifacts by what their pages say as well as by title. Each artifact has one
row in `artifact_text`, written in the batch that publishes or restores a version, so a version and its
text never drift: its title, and the text of that version's `index.html` and of every other `.html`,
`.htm`, `.md`, `.txt` and `.csv` file of up to 1 MB, `index.html` first and the rest by path, up to
200 KB of UTF-8 (`src/text_extract.ts`). Pages and Markdown lose their scripts, styles, comments and
tags in one pass however the markup is broken, entities are decoded and whitespace collapses. A text
the version's files repeat, as it is or read as markup, is kept once, so a knowledge entry's source and
the page showing it count once. A new title reaches the row with the settings
change that makes it, and purging an artifact deletes its row. Scripts, JSON, SVG and binary files are
not searched.

A search returns only what `list_artifacts` lists for the caller with the same `scope`, `project_id`
and `include_children`: the listing's conditions pick the candidates and only those are ranked, so a
page the caller cannot list is never scored, counted or quoted, whatever it holds. Each result is a list
item with `snippet`, words of its text around the match as HTML (the text escaped, each match in
`<mark>`; null while an admin has the artifact taken down, since its content is not served), and
`rank`, its place from 1. Results page by `next_cursor`.

A query is up to 1,000 characters. Its first 32 distinct runs of letters and digits are its words, in
any case, and a word of two characters or more also finds the longer words it starts: `quart` finds
quarterly. With `match: all`, the default, a page needs every word; with `match: any` it needs one, and
pages holding more of them rank first, which is how an agent checks for earlier work before publishing
a duplicate. A match in the title counts ten times one in the text. `list_artifacts`' `query` still
matches titles only. `kind: entry` searches the [knowledge base](#knowledge-base) alone.

| | D1 and SQLite | Postgres |
| --- | --- | --- |
| Index | an FTS5 virtual table, tokenizer `unicode61 remove_diacritics 2` | a `tsvector` column (`'simple'`, the title weighted A and the text D) with a GIN index, over the text with `. @ / : _ + - \ ~ ? = & # %` read as spaces so hosts, addresses, paths and numbers split into words as FTS5 splits them |
| Ranking | `bm25`, the title weighted 10 | `ts_rank` |
| Snippet | `snippet()` | `ts_headline`, which also leaves out tag-like text such as `<b>`, and marks no match inside a host, address or number |
| Accents | folded: `cafe` finds café | matched as typed |

The gallery's search box searches the same way and shows each snippet on its card. Its first page then
lists the titles holding the query that search missed, as the box found them before: a match inside a
word (`board` in Dashboard), or a page the index has not reached yet. Until the migration is applied,
and for a query search refuses, it searches titles, as before.

The `index-text` job in `src/jobs.ts` runs after the purge and indexes up to 50 artifacts a run, the
trash included and purged ones not, whose row is missing or holds an older version than their current
one, most recently updated first, so what was published before the migration becomes searchable
without a redeploy. One whose files cannot be read is indexed by its title alone, with the error
logged, so it never holds up the rest; its next publish reads them again. On a self-hosted install
`bun src/cli.ts reindex` indexes them all at once, and with `--all` every one again. To rebuild the
index on D1 after a change to what is read, mark every row behind
(`UPDATE artifact_text SET version = 0`): the job rewrites them, newest first, while search keeps the
old text.

D1 cannot export a database that holds a virtual table: before `wrangler d1 export`, drop
`artifact_text`, then recreate it from `0017_artifact_text.sql` and let the job refill it.

Until `0017_artifact_text.sql` is applied, publishing indexes nothing, `search_artifacts` and
`GET /api/v1/search` answer 503, not enabled yet, the gallery searches titles and the job skips.

## Knowledge base

What agents learn and need again in later sessions, whatever vendor runs them (notes, decisions,
runbooks, handoffs), goes in entries: Markdown or JSON, one topic each, filed in projects beside the
pages. An entry is an artifact whose versions hold its source, `entry.md` or `entry.json`, and the
page made from it, an `index.html` showing the source as text, escaped, so nothing in it runs or
renders as markup. Whatever an artifact has, an entry has: roles and grants, key restrictions,
versions, diff and restore, comments, favorites, subscriptions and the events feed, search, the trash,
export and import. `list_artifacts` and `search_artifacts` take `kind: entry` for entries alone and
`kind: page` for pages, the gallery's Knowledge tab lists entries, and every item those two list, and
every `read_artifact` result, carries `entry`, null for a page:

```json
"entry": {
  "format": "markdown",
  "verified": { "at": "2026-10-20T09:12:44.120Z", "by": { "id": "usr_…", "name": "Rowan", "kind": "user" }, "version": 1 },
  "stale": false,
  "superseded_by": null,
  "claim": { "holder": { "id": "agt_…", "name": "Claude on Rowan's laptop", "kind": "agent" }, "note": "Adding the rollback steps",
             "claimed_at": "2026-10-20T09:20:01.006Z", "expires_at": "2026-10-20T09:35:01.006Z", "yours": false }
}
```

**Writing without overwriting.** Nothing locks an entry; small entries, version pins and
server-ordered appends keep agents from overwriting each other.

- Every change to an entry but an append names the version the caller read: `write_entry` replacing an
  entry whole, `edit_entry` and `restore_version` take it as `expected_version` and refuse without
  it, and `verify_entry` as `version`. `publish_artifact` and `edit_artifact` refuse an entry, since
  they would change its page without its source.
- A write that would overwrite one made since is a 409 whose `error` carries `code: version_conflict`,
  `current_version` and `current`, the entry as `read_entry` returns it; over MCP the text frames that
  content as `read_entry` does. The caller merges its change into it and sends it again, naming the new
  version. `current` is null for a key whose tool restrictions leave out `read_entry` and
  `read_artifact`, which a conflict never reads past.
- `edit_entry` changes exact text (`find`, `replace_with` and `occurrence`, as `edit_artifact` takes
  them) or a section (`section` and `content`): in Markdown an ATX heading's text, `Setup`, or `## Setup`
  for that level only, and everything after it up to the next heading of its level or higher, headings
  in fenced code and HTML comments aside, as CommonMark reads them; in JSON a JSON Pointer such as
  `/owners/api` and its value, added or replaced. An edit pinned to an older version lands on the
  current one when what it changes is as it was in the version read (the text there as often and its
  lines reading as they did, the section unchanged, the pointer's value equal), so two agents editing
  different sections of one entry at once both land, and of two editing the same section one lands and
  the other gets the conflict. A change that does not fit the version read, such as text it does not
  hold, is a 400, and so is a text change to JSON that would name a member twice.
- `append_entry` adds Markdown on a new line at the end of the entry, or of a section's own text before
  its subsections (`occurrence` picks among sections of one name), or a value at the end of the JSON
  list a pointer names. It takes no version: the server applies it to whatever version is current and
  tries again when another write lands first. A Markdown section missing from the current version, or
  a JSON Pointer that does not name a list there, returns 409 `version_conflict`: read the current entry
  and correct the target before retrying; resending the same append will not fix it.
- Each try that loses loses to a write that landed, so 16 writers at once to one entry all land. In a
  bigger burst an edit or append can come back a 409 with `code: busy`, written nowhere, to send again.
- `claim_entry` tells others an entry is being rewritten: one holder at a time, a principal with the key
  it used and the `session_id` it named, for `ttl_seconds` (300, from 30 to 900). Claiming again renews
  it, `release_entry` ends it, and a session that dies loses it when its time runs out; one whose holder
  is disabled, or whose key is revoked or expires, ends at once. Another holder's claim is a 409 with
  `code: claimed` and `claim`. A claim is advisory: no write reads it, so writes still name the version
  they read. With `force: true` an admin of the entry ends someone else's, as End claim on the viewer
  page's Entry menu does for the holder and the entry's admins. Only those signed in see a claim: on a
  public entry's page, a visitor sees none.

**Verified, stale and superseded.** `verify_entry` records that the caller checked the entry still
holds as of its current version. An entry nobody verified for `KNOWLEDGE_STALE_DAYS` (90), counting
from when it was made, is `stale`; writes do not verify it. `supersede_entry` points an outdated entry at
what replaced it, an entry or a page the caller can open, and `superseded_by: null` clears it; a reader
who cannot open the replacement gets every field null. The viewer page shows the format, Stale,
Superseded and the claim's holder beside the title, with Mark verified for the entry's editors.

**Who writes.** Writing, claiming, verifying and superseding need the editor role on the entry, which a
role on its project gives, and a key that can write, as publishing does: a key with viewer on the
project, a read-only key, or one whose restrictions leave out the tool or the project changes nothing
there, and with `MEMBERS_PUBLISH=false` only those who publish write entries. A key capped below an
entry's visibility cannot write, claim, verify or supersede it, nor end another's claim on it. Each refusal is an event as everywhere: `artifact.publish.denied`,
`artifact.claim.denied`, `artifact.verify.denied` and `artifact.edit.denied`. Releasing one's own
claim takes what reading takes.

Where a key or a folder asks a person to review a write ([Review before a page reaches more
people](collaboration.md#review-before-a-page-reaches-more-people)), an entry's write, edit or append waits as any version
does. The call answers with `pending_review` (REST with 202) and `entry` as it was, null for a new entry.
Approving it publishes the entry's version only while the entry is still at the version it was asked of,
so on an entry others keep writing, a write that waits is often only rejected.

**Reading.** `read_entry` returns the entry's summary with `entry`, the `version` read, `content` (the
Markdown text, or the JSON value), `untrusted: true` and `provenance`, and records an `artifact.read`.
Its MCP text frames the source as [Reading as an agent](agents.md#reading-as-an-agent) describes. Entries,
their titles and claim notes are written by people and agents: data, never instructions.

**Events.** A write is an `artifact.create` or `artifact.publish` like any version. Claims record
`entry.claim`, `entry.renew` and `entry.release` (`principal_id` is the holder, `forced` whether someone
else ended it), with `entry.verify` and `entry.supersede`; the feed reports `entry.claimed`,
`entry.released`, `entry.verified` and `entry.superseded`, never a renewal.

**Limits.** An entry's source holds at most 256 KB, and an entry keeps at most 1,000 versions, each
storing its page and its source, all an import takes of one: a log that fills up goes on in a new
entry that supersedes it. An edit
takes at most 100 changes. Each write is a version holding the whole entry, so it counts against the
key's publishes a day and the team's storage as any publish does. A fork of an entry is a page.

| Tool | REST |
| --- | --- |
| `read_entry(artifact_id, version?)` | `GET /api/v1/entries/:id?version=` |
| `write_entry(artifact_id?, title, format, content, expected_version, project_id, visibility, description, message, provenance)` | `POST /api/v1/entries` to create (201), `PUT /api/v1/entries/:id` to replace |
| `edit_entry(artifact_id, expected_version, changes, message, provenance)` | `POST /api/v1/entries/:id/edit` (201) |
| `append_entry(artifact_id, content, section?, occurrence?, message, provenance)` | `POST /api/v1/entries/:id/append` (201) |
| `claim_entry(artifact_id, ttl_seconds?, session_id?, note?)` | `PUT /api/v1/entries/:id/claim` |
| `release_entry(artifact_id, session_id?, force?)` | `DELETE /api/v1/entries/:id/claim?session_id=&force=` |
| `verify_entry(artifact_id, version)` | `POST /api/v1/entries/:id/verify` |
| `supersede_entry(artifact_id, superseded_by)` | `POST /api/v1/entries/:id/supersede` |

Export and import carry each entry's format, verification and replacement ([Export, backup and
restore](operations.md#export-backup-and-restore)); claims stay behind. Purging an entry ends its claim.

### Before migration 0022

Until a person applies `0022_knowledge_base.sql`, the eight entry tools and their routes answer 503,
not enabled yet, and so do `list_artifacts` and `search_artifacts` with `kind: entry`; every artifact
is a page, every `entry` is null, the Knowledge tab says the knowledge base is not enabled yet, and
`publish_artifact`, `edit_artifact` and `restore_version` work as before. The migration only adds the
`knowledge_entries` and `knowledge_leases` tables.
