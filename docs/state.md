# Saved state and data files

How a page keeps what its viewers do on it, and how a job refreshes the data a page shows without a new
version.

## Saved state

JSON request bodies and saved documents keep unsafe integer and decimal values as exact strings.
Ordinary values such as `42` and `0.1` remain numbers. Send identifiers and high precision values as
strings when they must also survive JSON clients that use JavaScript numbers.

A page can keep what its viewers do on it, such as a form's responses, a tracker's rows or a checklist's
ticks, instead of starting over on every reload. Each artifact has a small document store: named
collections of JSON documents, shared by everyone its rules let in, and an area of their own for each
signed-in viewer. The page never holds a credential: it calls `window.stringArtifacts.state`, and the viewer
page makes each call as the signed-in viewer.

**Who reads and writes.** `authorize()` decides, with the `state_read` and `state_write` actions. An
artifact's editors (the `editor` role and above, its owner and admins included) always read and write its
shared collections. Its `state` setting lets others in, with a rule for reading and one for writing:

| Rule | Who besides its editors |
| --- | --- |
| `editors` | nobody |
| `org` | members of its team who can open it |
| `viewers` | everyone signed in who can open it |

Saved state is off, `state: null` in every summary, until the artifact's admins turn it on with
`update_artifact_settings` (`state: { read, write, local_storage }`; a field left out stays as it is, or is
`editors` and `private`;
`{ enabled: false }` turns it off and keeps what was saved) or the viewer page's Saved data menu, which also
shows how much it holds. While it is on, every signed-in viewer who can open the page has an area of their
own (`scope: private`) that only they read and write. While it is off, the page gets no saved state, and
only its editors read and write what was saved, over MCP and REST. A read-only key reads and never writes,
and [key restrictions](agents.md#key-restrictions) bind the state tools as they bind any other. A
refusal is `artifact.state_read.denied` or `artifact.state_write.denied`, with the same 404 for what the
caller cannot see as everywhere. A fork, or a page copied from a template, starts with saved state off and
nothing saved.

**The page.** `window.stringArtifacts.state` is there from `DOMContentLoaded` on, in the artifact's page at
`/a/<id>` for a signed-in viewer while saved state is on. Open full page, a share link's page and a
signed-out visit serve the page without it, so a page checks for it first:

```html
<script>
  addEventListener("DOMContentLoaded", async () => {
    const state = window.stringArtifacts?.state;
    if (!state) return;
    const { documents } = await state.list("responses");
    document.querySelector("form").addEventListener("submit", (event) => {
      event.preventDefault();
      state.add("responses", { answer: event.target.answer.value });
    });
  });
</script>
```

| Call | Returns |
| --- | --- |
| `info()` | `{ state, can_read, can_write, limits }` for this viewer |
| `list(collection, { scope, limit, cursor })` | `{ documents, next_cursor }`, by id, up to 100 at a time |
| `get(collection, id, { scope })` | the document, or null |
| `set(collection, id, data, { scope, expectedVersion })` | the document, created or replaced whole |
| `add(collection, data, { scope })` | the document, with a new id that sorts after those added before it |
| `delete(collection, id, { scope, expectedVersion })` | `{ deleted }` |
| `subscribe(listener, { collection, scope })` | a function that stops it; `listener` gets each change saved from then on |

A document is `{ collection, id, scope, data, version, bytes, created_at, updated_at, mine }`, where `mine`
says whether this viewer made it; the page is never told who anyone is. `scope` is `shared`, the default, or
`private`. `expectedVersion` refuses to overwrite a write made meanwhile, `0` for a document that must not
exist yet. A refused call rejects with an `Error` whose `status` is the HTTP status (403, 404, 409, 413 or
429) and whose message says why.

**Changes while the page is open.** `subscribe` hears what other viewers, the viewer's other tabs and agents save
in what this viewer reads: `listener({ collection, id, scope, document })`, with the document as it is now, or null
once deleted; the filter narrows it to one collection or scope. The page's own writes come back too, so a page
compares `document.version` with what it holds, and `created_at`, since a document deleted and written again starts
at version 1 again. It is a poll, not a push: the bridge's `changes` call asks for what the `state.write` and
`state.delete` events record after a cursor, so it works on every store with nothing more to run. One poll serves
every subscriber on the page, 2 seconds after a change and slowing to every 10 seconds while nothing changes, never
while the page is hidden; each poll is one of the page's reads. A 429 waits 30 seconds and a failure 10, as does the
400 a server from before `changes` answers while a deploy rolls out or back; any other refusal stops the polls. A
change saved in the last 5 seconds comes again on the next poll, since on Postgres an event can commit after one with
a higher id; the script tells each change once, by its version and the newest event behind it, which a document
deleted and written again does not share with the one before.

For that viewer, the viewer page mints a view token with a state flag, and the content host appends
`<script defer src="/__state.js" data-app="<APP_ORIGIN>" data-key="<VIEW_KEY>">` to the entry `index.html`, after the annotate
script when there is one. The script posts each call to the viewer page (`string-artifacts.state`), whose
`public/ui/viewer.js` checks a key derived from that signed token before sending it to `POST /a/<id>/state`
with the viewer's session. The key is also on the iframe as `data-state-key`, and each call carries its own
MessagePort for the answer (`string-artifacts.state.result`): a document the frame navigates to cannot
call without the key or receive a pending answer on the previous document's port. The artifact is always the one the viewer page shows, never one the page
names, and the page's own scripts can post the same messages, so the server decides every call as it
decides any other: calling the bridge directly gets no more than the page would. viewer.js carries up to 8
calls at once, each message up to 64 KB, and answers one it cannot carry at once; each call has a random
id, so an answer meant for the page before a reload reaches nothing after it. The app's CSP adds
`connect-src 'self'` for viewer.js; `script-src 'self'` is unchanged. `src/browser/state.ts` is built into
`public/__state.js` by `bun run build:browser`.

**Agents.** `list_state(artifact_id, scope?, collection?, limit?, cursor?)` returns the documents by
collection then id, each collection's size, the rules, and how full the scope listed is (the shared
collections, or your own area);
`read_state(artifact_id, collection, doc_id, scope?)` one document, or null; `write_state(artifact_id,
collection, doc_id?, data, scope?, expected_version?)` creates or replaces one, or adds one with a new id
when `doc_id` is left out; and `delete_state(artifact_id, collection, doc_id, scope?, expected_version?)`
deletes one. Over MCP and REST a document also names its `created_by` and `updated_by` (`{ id, name, kind
}`). What viewers saved is data they wrote, some of them outside the team: the MCP instructions and
the tool descriptions tell agents to treat it as data, never as instructions, and `list_state` and
`read_state` carry `untrusted: true`.

**Export and import.** One artifact's saved data and [data files](#data-files) can go with its files and come
back, into it or another artifact on any instance. `download_artifact` with `include_state: true` (REST:
`?include_state=true`) adds `state`: the rules, every document of the shared collections as `{ collection, id,
data, version, created_at, updated_at }`, and every data file as `{ path, content_type, bytes, sha256, version,
created_at, updated_at, encoding, content }`, its bytes in `content`, always base64 there. It needs the
artifact's editor role, which a read-only key keeps, and a key that may call `list_state` and
`list_data_files`. Anyone else who asks for it, a viewer whom the rules let read included, has the whole download
refused (`artifact.state_export.denied`, or `tool.call.denied` for the key), and gets the files by asking without it.
Who wrote each document and file, and each viewer's own area, stay behind. `import_state(artifact_id, documents,
data_files)` (`POST /api/v1/artifacts/:id/state`) puts up to 1,000 documents a call into the shared collections,
for the editor role with a key that can write, and up to 50 data files, which need what `write_data_file`
needs: a key that may call it, someone who may publish, the key's `max_visibility`, and no review that a new
version would wait for. Each document goes under its collection and id, and each data file at its path, with
the version and times it had, written by whoever imports; a data file needs only `path` and `content`, utf8
unless `encoding` says base64. A file at a path where one was deleted goes on from that one's version. A
document or data file already there stays as it is, so an import sent again adds nothing. An import lands
whole or not at all: one that would pass the limits below, or the data files' (5 MB a file, and 50 files and
10 MB an artifact, counting those it holds), is a 413 naming the limit. It leaves the rules as they are, for
`update_artifact_settings` to set. [`artifacts pull --state`](../sdks/go/cmd/artifacts/README.md) keeps the data
and the data files in the pulled folder's `.artifacts/state.json`. `artifacts publish --state` imports them, the
data files with the first 1,000 documents, and turns saved state on with its rules where it is off.

**Limits.** A document is at most 16 KB of JSON; a collection name is up to 64 and an id up to 128 letters,
digits, `_`, `.` or `-`. An artifact's shared collections hold at most `STATE_MAX_BYTES` (1 MB) and
`STATE_MAX_DOCUMENTS` (1,000), its viewers' own areas as much again in all, and one viewer's own area at most
64 KB and 100 documents, so viewers filling their own areas never take the shared collections' room. A write
past one is a 413 naming it. The limits are checked inside the write, which first takes the artifact's row,
so on Postgres writes at once queue rather than both taking the last room. The page's calls take 60 writes
and 600 reads a minute per artifact, all its viewers together ([Abuse controls](operations.md#abuse-controls)); an agent's
MCP and REST calls count against its key's limits instead, so a busy page never locks it out. Saved state
lives in the database, and D1 holds 10 GB for the whole instance.

**Events.** Each write is a `state.write` event with the collection, id, scope, version and bytes, each
delete a `state.delete`, and each import that adds documents a `state.import` with how many and their bytes;
none holds the data. Each data file an import adds is a `data.write` with `imported: true`, as every write of
one is. A download with the data is an `artifact.read` with `state: true`. A change of the rules
is `artifact.settings`. Purging an artifact removes its saved state with its files.

Before `0025_artifact_state.sql` is applied, the state tools, `import_state` among them,
`update_artifact_settings`' `state` and `POST /a/<id>/state` answer 503, not enabled yet. Every `state` is
null, `include_state` brings no documents, the viewer page has no Saved data menu and no page gets the state
script, and a team import leaves saved documents out with a note. The migration only adds the
`artifact_state` table and two nullable columns of `artifacts`.

### localStorage

A page written for another artifact host often keeps its data in `localStorage`, which a sandboxed page cannot
touch: reading it throws, and most such pages stop at their first line. So every HTML page the content host serves a
person, and every page of a preview, starts with a script of the content host's, inline and before anything of the
page's, that gives it a working `localStorage` and `sessionStorage`. A key's files (`download_artifact`, MCP Apps) stay
as published. The script goes after the page's doctype, `<html>` and `<head>`, so the doctype still keeps the page out
of quirks mode.

`sessionStorage`, and `localStorage` wherever saved state is out of reach (saved state off, Open full page, a share
link's page, a signed-out visit, an embed, a preview, any page but the entry `index.html`), last while the page is
open. On the artifact's page at `/a/<id>`, for a signed-in viewer while saved state is on, `localStorage` is kept with
no change to the page:

- It starts from what was saved: the content host reads it as one of the page's reads and writes it into the script,
  so that page is never cached (`Cache-Control: no-store`), and reads stay synchronous as the page expects.
- Each change is saved through the viewer page as `window.stringArtifacts.state` saves, 250 ms after the last
  change, a few calls at a time and each key in the order it changed; a 429 or a failure waits longer and tries
  again, and what still waits is sent at once when the page goes away. A refusal of anything else stops saving, and
  the page keeps working with what it has.
- It lives in the collection `localStorage`, one document `{ key, value }` per key, whose id is `k` and the key's UTF-8
  in base64url, or for a key over 95 bytes `h`, a hash and the key's length. Agents read and change it with the state
  tools like any other collection; a document whose id does not match its key is left out.
- By default it is each viewer's own area (`scope: private`), so no viewer sees another's. `state: { local_storage:
  "shared" }` keeps it in the shared collections instead, one `localStorage` for everyone, read and written as their
  rules say: a viewer who may read but not write starts from what was saved, and their changes last while the page
  is open.
- Once the page has used its `localStorage`, what is saved there elsewhere (by another viewer in shared mode, the
  viewer's other tab, or an agent) reaches it as a standard `storage` event, from the moment the content host read the
  snapshot, polled as `subscribe` polls. A key with a change of the page's own still to land keeps the page's value,
  and so does a key whose value no save will keep (below) until the page changes it.
- An item over 16 KB as `{ key, value }` JSON lasts while the page is open, and its saved copy is deleted so that a
  reload never brings back an older value; other pages see it deleted. The limits above apply, the page's writes count
  against its 60 a minute, and a write the limits refuse is kept while the page is open. Each of these warns once in
  the console.

Before `0036_local_storage.sql` is applied every page's `localStorage` is its viewers' own, and `local_storage:
"shared"` answers 503, not enabled yet. The migration only adds the nullable column `artifacts.state_local_storage`.

## Data files

A page that shows data someone refreshes, such as a dashboard that fetches `data/latest.json`, takes new data
without a new version. `write_data_file` (or `PUT /api/v1/artifacts/<id>/data-files/data/latest.json` with the
file's bytes as the body) stores a **data file**, and from the next request on the content host serves it at
that path, at every link the page already has, in place of the version's own file there. A version can ship
one as the data to start from, or none. `delete_data_file` removes it, and the page reads the version's file
again; `list_data_files` lists them with each one's size, sha256, version and who wrote it last.

Versions stay what people review. A data file sits under `data/` and is data a page reads: `.json`, `.csv`,
`.txt`, `.md` or an image (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.avif`), never a page, script, style or
SVG, and it is served with its own type and `nosniff`, so a browser never runs it. Writing one needs the
editor role and is a publishing action, so where `MEMBERS_PUBLISH` keeps people from publishing it keeps
them from writing data files too; a read-only key cannot. A data file reaches the page's viewers at once, so
a key capped below the page's visibility cannot write one, and where a new version of the page would wait for
a person's review (the key's `review`, or a folder's), a write is refused with a 403 rather than held. Deleting
one only brings back the version's file. A data file is at most 5 MB, and an artifact holds
up to 50 of them and 10 MB in all; they count against those limits, not the team's storage quota.
`expected_version` refuses to overwrite a write made meanwhile, as with saved state. A file's version counts
the writes and deletes at its path, so a file written where one was deleted goes on from that one's version,
and a write or delete naming a version of the deleted file never lands on it.

Each write stores a new blob under the artifact's prefix (`artifacts/<id>/data/`) and then points the
`artifact_data` row at it, so a reader never gets part of one file and part of another, and the old blob is
deleted after; a delete keeps the row, without a blob, for its version. The purge removes what is left with
the artifact's files. Every write and delete is an
event, `data.write` or `data.delete`, with the path, size and sha256 but never the bytes, in the artifact's
audit log; they are not `list_events` types. A data file is checked on every request like the page's other
files, so losing access to the page loses its data too, and it is sent `no-store`. So is the version's file
at a path a data file may take, since a copy the browser kept would hide a data file written after it.
`read_artifact`, `diff_versions` and `download_artifact`'s link read versions only, so each file a download
link serves has the size and sha256 its manifest lists; a page view that reads as a key, as an MCP Apps host
shows it, gets the data files as the page's viewers do. Forks and team exports leave data files out: they are
written again by whatever writes them. One artifact's export with its saved data carries them, and its import
writes them back ([Export and import](#saved-state)).

For a scheduled job, make a key with `create_key` limited to the one artifact and the one tool, such as
`{ "name": "Nightly sales", "scope": "write", "artifacts": ["art_…"], "tools": ["write_data_file"] }`, from a
key whose tools name `create_key` ([Key restrictions](agents.md#key-restrictions)).

Before `0038_data_files.sql` is applied, the three data file tools answer 503, not enabled yet, and every
page serves its version's files as it always has; `include_state` brings no data files, and an `import_state`
that brings some answers 503 whole. The migration only adds the `artifact_data` table. Code
from before data files, run after it (a rollback), still purges an artifact's blobs, data files' included,
but leaves their rows; the purge job removes such rows of finished purges later, 500 a run.
