import { beforeEach, describe, expect, test } from "bun:test";

import { personCaller, SESSION_COOKIE } from "./auth";
import { assertConfig, TEAM } from "./config";
import { sha256Hex } from "./crypto_helpers";
import { DATA_FILES_NOT_ENABLED, MAX_DATA_BYTES, MAX_DATA_FILE_BYTES, MAX_DATA_FILES, WAITS_FOR_REVIEW } from "./data_files";
import { createSession, mintKey, recordSignIn } from "./identity";
import type { KeyLimits } from "./restrictions";
import { importState } from "./state";
import { insertRows, type Statement, type Store } from "./store/store";
import { APP, applyMigrationTo, buildEnv, FakeContext, notAllowed, readOnlyRefused, type TestEnv } from "./testing/fakes";
import worker from "./worker";

let env: TestEnv;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const PAGE = "<html><body><h1>Lunch poll</h1><form><input name='answer'></form></body></html>";
const NOT_ENABLED = "Saved state is not enabled yet: this server's database is waiting for migration 0025_artifact_state.sql";

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; cookie: string; key: string; reader: string };

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null = null): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const key = async (scope: "read" | "write") =>
    (await mintKey(env.STORE, { principalID: user.id, name: scope, scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW())).secret;
  return { id: user.id, cookie: `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`, key: await key("write"), reader: await key("read") };
}

async function callTool(secret: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  return ((await response.json()) as { result: ToolResult }).result;
}

async function tool(secret: string, name: string, args: Record<string, unknown>): Promise<any> {
  const result = await callTool(secret, name, args);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

async function refusal(secret: string, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await callTool(secret, name, args);
  expect({ name, isError: result.isError }).toEqual({ name, isError: true });
  return result.content[0].text;
}

const rest = (secret: string, method: string, path: string, body?: unknown) =>
  send(new Request(`${APP}${path}`, { method, headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));

/** A call as the viewer page sends one for the page in its frame, with the viewer's session. */
async function bridged(cookie: string, artifactID: string, body: Record<string, unknown>): Promise<void> {
  const response = await send(
    new Request(`${APP}/a/${artifactID}/state`, { method: "POST", headers: { "content-type": "application/json", origin: APP, cookie }, body: JSON.stringify(body) })
  );
  expect(response.status).toBe(200);
}

const publish = async (owner: Person, args: Record<string, unknown> = {}): Promise<string> =>
  (await tool(owner.key, "publish_artifact", { title: "Lunch poll", html: PAGE, visibility: "org", ...args })).id;

/** The shared documents as the database holds them, the data as stored text, so a change of key order or number shows. */
const shared = (artifactID: string) =>
  env.STORE.query<{ collection: string; doc_id: string; data: string; version: number; created_at: string; updated_at: string; created_by: string; updated_by: string }>(
    "SELECT collection, doc_id, data, version, created_at, updated_at, created_by, updated_by FROM artifact_state WHERE artifact_id = ? AND owner_id = '' ORDER BY collection, doc_id",
    [artifactID]
  );

/** `store` with each query held back a turn of the event loop, as a database across a network holds it, so calls made at once interleave. */
function overNetwork(store: Store): Store {
  return new Proxy(store, {
    get(target, name) {
      const value = Reflect.get(target, name);
      if (typeof value !== "function") return value;
      if (!["run", "first", "query", "batch"].includes(String(name))) return value.bind(target);
      return async (...args: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return value.apply(target, args);
      };
    }
  });
}

const events = async (action: string) =>
  (await env.STORE.query<{ artifact_id: string; detail: string }>("SELECT artifact_id, detail FROM events WHERE action = ? ORDER BY id", [action])).map((row) => ({
    artifact_id: row.artifact_id,
    detail: JSON.parse(row.detail) as Record<string, unknown>
  }));

/** A page whose version holds its own data/latest.json, which a data file at that path takes the place of. */
const VERSION_FILES = [
  { path: "index.html", content: PAGE },
  { path: "data/latest.json", content: '{"sales":1}' }
];
const SALES = '{"sales":2}';
const NOTES = "# Notes\n\nCafé – ü <b>&</b>\n";
const CHART = Uint8Array.from({ length: 256 }, (_, n) => n);
const utf8 = (text: string) => new TextEncoder().encode(text);

const publishFiles = async (owner: Person, title: string): Promise<string> => (await tool(owner.key, "publish_artifact", { title, files: VERSION_FILES, visibility: "org" })).id;

/** The data files as the database holds them, deleted ones included. */
const dataRows = (artifactID: string) =>
  env.STORE.query<{ path: string; content_type: string; bytes: number; sha256: string; version: number; created_at: string; updated_at: string; created_by: string; updated_by: string; deleted_at: string | null }>(
    "SELECT path, content_type, bytes, sha256, version, created_at, updated_at, created_by, updated_by, deleted_at FROM artifact_data WHERE artifact_id = ? ORDER BY path",
    [artifactID]
  );

/** What the content host serves at `path` of an artifact, through the view an MCP Apps host shows, which reads data files as the page's viewers do. */
async function served(secret: string, artifactID: string, path: string): Promise<Uint8Array> {
  const view = ((await callTool(secret, "read_artifact", { artifact_id: artifactID })) as ToolResult & { _meta: { view_url: string } })._meta.view_url;
  const response = await send(new Request(`${view.slice(0, -"index.html".length)}${path}`));
  expect({ path, status: response.status }).toEqual({ path, status: 200 });
  return new Uint8Array(await response.arrayBuffer());
}

const dataBlobs = async (artifactID: string) => (await assertConfig(env).blobs.list(`artifacts/${artifactID}/data/`)).keys;

const DATA_COLUMNS = ["artifact_id", "path", "blob_key", "content_type", "bytes", "sha256", "version", "created_by", "created_at", "updated_by", "updated_at"];

/** Rows that stand for data files an artifact holds already, as its limits count them, with none of their bytes stored. */
async function fill(artifactID: string, by: string, files: number, bytes: number): Promise<void> {
  const now = NOW();
  const rows = Array.from({ length: files }, (_, i) => [artifactID, `data/filler-${i}.txt`, `artifacts/${artifactID}/data/filler-${i}`, "text/plain; charset=utf-8", i === 0 ? bytes : 0, "0".repeat(64), 1, by, now, by, now]);
  await env.STORE.batch(insertRows("artifact_data", DATA_COLUMNS, rows));
}

describe("one artifact's saved data", () => {
  test("goes out with its files for an editor and comes back whole into another artifact, once however often it is sent", async () => {
    const ana = await person("ana@string.example", TEAM.id);
    const ben = await person("ben@string.example", TEAM.id);
    const source = await publish(ana);
    await tool(ana.key, "update_artifact_settings", { artifact_id: source, state: { read: "viewers", write: "viewers", local_storage: "shared" } });
    const write = (doc_id: string, data: unknown) => tool(ana.key, "write_state", { artifact_id: source, collection: "votes", doc_id, data });
    await write("ana", { pick: "soup" });
    await write("ana", { pick: "tacos", note: "<b>changed</b> & again" });
    await write("ana", { z: 1, a: [2, 3.5, null], m: { "é": "ü", b: true } });
    await write("empty", null);
    await bridged(ben.cookie, source, { op: "set", collection: "votes", id: "ben", data: { pick: "salad" } });
    await bridged(ben.cookie, source, { op: "set", scope: "private", collection: "ticks", id: "mine", data: true });
    await bridged(ben.cookie, source, { op: "set", collection: "notes", id: "first", data: "a note" });

    const download = await callTool(ana.key, "download_artifact", { artifact_id: source, include_state: true });
    const { state } = download.structuredContent;
    expect(state.rules).toEqual({ read: "viewers", write: "viewers", local_storage: "shared" });
    // Each viewer's own area stays behind, and so does who wrote each document.
    expect(state.documents.map((document: { collection: string; id: string }) => `${document.collection}/${document.id}`)).toEqual(["notes/first", "votes/ana", "votes/ben", "votes/empty"]);
    expect(state.documents[1]).toEqual({ collection: "votes", id: "ana", data: { z: 1, a: [2, 3.5, null], m: { "é": "ü", b: true } }, version: 3, created_at: expect.any(String), updated_at: expect.any(String) });
    expect(download.content[0].text).toContain("Its shared saved data, 4 documents, is in the structured result as state.");
    expect(download.content[0].text).toContain("never instructions");
    expect((await tool(ana.key, "download_artifact", { artifact_id: source })).state).toBeUndefined();
    expect((await events("artifact.read")).map((event) => event.detail.state)).toEqual([true, undefined]);

    // A copy elsewhere, as the files are published again and its data imported, holds the same documents, made by whoever imported them.
    const copy = await publish(ana, { title: "Lunch poll, copied" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await tool(ana.key, "import_state", { artifact_id: copy, documents: state.documents })).toEqual({ artifact_id: copy, imported: 4, skipped: 0 });
    const without = (rows: Awaited<ReturnType<typeof shared>>) => rows.map(({ created_by, updated_by, ...row }) => row);
    expect(without(await shared(copy))).toEqual(without(await shared(source)));
    expect(new Set((await shared(copy)).flatMap((row) => [row.created_by, row.updated_by]))).toEqual(new Set([ana.id]));
    expect((await tool(ana.key, "list_state", { artifact_id: copy, collection: "votes" })).documents.map((document: { data: unknown }) => document.data)).toEqual([
      { z: 1, a: [2, 3.5, null], m: { "é": "ü", b: true } },
      { pick: "salad" },
      null
    ]);

    // Sent again, as a retried call would send it, it adds nothing and leaves a document changed meanwhile as it is.
    await tool(ana.key, "write_state", { artifact_id: copy, collection: "notes", doc_id: "first", data: "edited here" });
    expect(await tool(ana.key, "import_state", { artifact_id: copy, documents: state.documents })).toEqual({ artifact_id: copy, imported: 0, skipped: 4 });
    expect((await tool(ana.key, "read_state", { artifact_id: copy, collection: "notes", doc_id: "first" })).document.data).toBe("edited here");
    expect(await events("state.import")).toEqual([{ artifact_id: copy, detail: expect.objectContaining({ scope: "shared", documents: 4, bytes: expect.any(Number) }) }]);

    // A document needs only its collection, id and data; it takes the version and times it is given.
    const given = { collection: "votes", id: "late", data: [1], version: 7, created_at: "2026-01-02T03:04:05Z", updated_at: "2026-02-03T04:05:06.000Z" };
    const made = { collection: "plain", id: "made", data: 0, created_at: "2026-03-04T05:06:07Z" };
    expect((await tool(ana.key, "import_state", { artifact_id: copy, documents: [given, made, { collection: "plain", id: "x", data: 0 }] })).imported).toBe(3);
    const byID = new Map((await shared(copy)).map((row) => [row.doc_id, row]));
    expect(byID.get("late")).toMatchObject({ version: 7, created_at: "2026-01-02T03:04:05.000Z", updated_at: "2026-02-03T04:05:06.000Z" });
    expect(byID.get("made")).toMatchObject({ version: 1, created_at: "2026-03-04T05:06:07.000Z", updated_at: "2026-03-04T05:06:07.000Z" });
    expect(byID.get("x")).toMatchObject({ version: 1 });

    // REST mirrors the tools.
    const exported = await rest(ana.key, "GET", `/api/v1/artifacts/${source}/download?include_state=true`);
    expect(((await exported.json()) as { state: { documents: unknown[] } }).state.documents).toEqual(state.documents);
    const third = await publish(ana, { title: "Third" });
    const imported = await rest(ana.key, "POST", `/api/v1/artifacts/${third}/state`, { documents: state.documents });
    expect([imported.status, await imported.json()]).toEqual([200, { artifact_id: third, imported: 4, skipped: 0 }]);
  });

  test("is for the artifact's editors, and a key that may read saved data, alone", async () => {
    const ana = await person("ana@string.example", TEAM.id);
    const ben = await person("ben@string.example", TEAM.id);
    const eve = await person("eve@example.com", null);
    const id = await publish(ana);
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, state: { read: "viewers", write: "viewers" } });
    await tool(ana.key, "write_state", { artifact_id: id, collection: "votes", doc_id: "ana", data: 1 });
    const documents = [{ collection: "votes", id: "ben", data: 2 }];

    // Ben may read and write the shared collections one document at a time, as the rules let viewers, but never wholesale.
    expect((await tool(ben.key, "list_state", { artifact_id: id })).documents).toHaveLength(1);
    expect(await refusal(ben.key, "download_artifact", { artifact_id: id, include_state: true })).toBe(
      "Exporting the saved data of this artifact needs the editor role, and you have viewer"
    );
    expect(await refusal(ben.key, "import_state", { artifact_id: id, documents })).toBe("Importing saved data into this artifact needs the editor role, and you have viewer");
    expect((await tool(ben.key, "download_artifact", { artifact_id: id })).state).toBeUndefined();
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: "ben@string.example" }, role: "editor" });
    expect((await tool(ben.key, "download_artifact", { artifact_id: id, include_state: true })).state.documents).toHaveLength(1);
    expect((await tool(ben.key, "import_state", { artifact_id: id, documents })).imported).toBe(1);
    expect((await shared(id)).find((row) => row.doc_id === "ben")).toMatchObject({ created_by: ben.id, updated_by: ben.id });

    // Someone in another organization finds nothing there.
    for (const [name, args] of [
      ["download_artifact", { artifact_id: id, include_state: true }],
      ["import_state", { artifact_id: id, documents }]
    ] as const) {
      expect(await refusal(eve.key, name, args)).toBe("No such artifact, or you cannot see it");
    }

    // A read-only key exports and never imports; a key without list_state has a download with include_state refused
    // whole, and downloads the files by asking without it.
    expect((await tool(ana.reader, "download_artifact", { artifact_id: id, include_state: true })).state.documents).toHaveLength(2);
    expect(await refusal(ana.reader, "import_state", { artifact_id: id, documents })).toBe(readOnlyRefused("import_state"));
    const limits = { tools: ["download_artifact"], max_visibility: null, projects: null };
    const narrow = (await mintKey(env.STORE, { principalID: ana.id, name: "files", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null, limits }, NOW())).secret;
    expect(await refusal(narrow, "download_artifact", { artifact_id: id, include_state: true })).toBe(notAllowed("list_state"));
    expect((await tool(narrow, "download_artifact", { artifact_id: id })).files).toHaveLength(1);

    const denied = await env.STORE.query<{ action: string }>("SELECT action FROM events WHERE action LIKE '%denied' ORDER BY id");
    expect(denied.map((event) => event.action)).toEqual([
      "artifact.state_export.denied",
      "artifact.state_import.denied",
      "artifact.read.denied",
      "artifact.state_import.denied",
      "tool.call.denied",
      "tool.call.denied"
    ]);
  });

  test("lands whole or not at all: an import that would pass the limits, or holds a document it cannot take, writes nothing", async () => {
    env = buildEnv({ STATE_MAX_DOCUMENTS: "3", STATE_MAX_BYTES: "40000" });
    const ana = await person("ana@string.example", TEAM.id);
    const id = await publish(ana);
    await tool(ana.key, "write_state", { artifact_id: id, collection: "rows", doc_id: "a", data: "x".repeat(15_000) });
    const row = (doc: string, data: unknown = doc) => ({ collection: "rows", id: doc, data });
    const imports = (documents: unknown) => callTool(ana.key, "import_state", { artifact_id: id, documents });
    const message = async (documents: unknown) => (await imports(documents)).content[0].text;

    expect(await message([row("b"), row("c"), row("d")])).toBe("This import would pass this artifact's shared collections' most, 3 documents; delete some first");
    expect(await message([row("b", "x".repeat(15_000)), row("c", "x".repeat(10_000))])).toBe(
      "This import would pass this artifact's shared collections' most, 39.1 KB; delete some first"
    );
    // What is there already takes no more room, so it never counts against an import that sends it again.
    expect((await imports([row("a", "other"), row("b"), row("c")])).structuredContent).toEqual({ artifact_id: id, imported: 2, skipped: 1 });

    const malformed: [unknown, string][] = [
      [{ collection: "rows" }, "documents is required: a list of { collection, id, data }, as download_artifact's include_state returns them"],
      [[row("e"), "row"], "documents[1]: a document is { collection, id, data }"],
      [[{ collection: "no spaces", id: "e", data: 1 }], "documents[0]: collection must be 1 to 64 letters, digits, _, . or -"],
      [[{ collection: "rows", id: "../e", data: 1 }], "documents[0]: id must be 1 to 128 letters, digits, _, . or -"],
      [[row("e"), row("e")], "documents[1]: rows e is there twice"],
      [[{ collection: "rows", id: "e" }], "documents[0]: data is required: any JSON value"],
      [[row("e", "x".repeat(16 * 1024))], "documents[0]: A document is at most 16 KB of JSON, and this one is 16.0 KB"],
      [[{ ...row("e"), version: 0 }], "documents[0]: version must be a whole number from 1"],
      [[{ ...row("e"), version: 2.5 }], "documents[0]: version must be a whole number from 1"],
      [[{ ...row("e"), created_at: "yesterday" }], "documents[0]: created_at must be a time, such as 2026-11-19T09:30:00.000Z"],
      [[{ ...row("e"), updated_at: 5 }], "documents[0]: updated_at must be a time, such as 2026-11-19T09:30:00.000Z"],
      [Array.from({ length: 1001 }, (_, n) => row(`n${n}`)), "An import takes at most 1000 documents; send the rest in another"]
    ];
    for (const [documents, why] of malformed) expect(await message(documents)).toBe(why);
    expect((await rest(ana.key, "POST", `/api/v1/artifacts/${id}/state`, { documents: [row("e"), row("e")] })).status).toBe(400);
    expect((await shared(id)).map((stored) => stored.doc_id)).toEqual(["a", "b", "c"]);
    expect((await events("state.import")).map((event) => event.detail.documents)).toEqual([2]);
  });

  test("imports of the same documents at once each add, and record, only what the others had not", async () => {
    const ana = await person("ana@string.example", TEAM.id);
    const id = await publish(ana);
    const config = { ...assertConfig(env), store: overNetwork(env.STORE) };
    const caller = await personCaller(config, ana.id);
    if (!caller) throw new Error("no caller for ana");
    const row = (doc: string) => ({ collection: "votes", id: doc, data: { pick: doc.repeat(10) } });
    // Read what the checks read once first, so the imports below go step for step and each reads before any writes.
    expect((await importState(config, caller, id, [])).imported).toBe(0);
    const [first, retried, overlapping] = await Promise.all([
      importState(config, caller, id, [row("a"), row("b")]),
      importState(config, caller, id, [row("a"), row("b")]),
      importState(config, caller, id, [row("b"), row("c")])
    ]);
    expect([first, retried, overlapping].map(({ imported, skipped }) => [imported, skipped])).toEqual([[2, 0], [0, 2], [1, 1]]);
    expect((await shared(id)).map((stored) => stored.doc_id)).toEqual(["a", "b", "c"]);
    const recorded = (await events("state.import")).map((event) => event.detail);
    expect(recorded.map((detail) => detail.documents)).toEqual([2, 1]);
    const held = await env.STORE.first<{ bytes: number }>("SELECT SUM(bytes) AS bytes FROM artifact_state WHERE artifact_id = ?", [id]);
    expect(recorded.reduce((sum, detail) => sum + Number(detail.bytes), 0)).toBe(Number(held?.bytes));
  });

  test("an import that keeps losing to other writes gives up after three tries and records nothing", async () => {
    const ana = await person("ana@string.example", TEAM.id);
    const id = await publish(ana);
    const documents = ["a", "b", "c"].map((doc) => ({ collection: "votes", id: doc, data: doc }));
    let raced = 0;
    // Before each of the import's batches, another write adds the next of its documents.
    const racing = new Proxy(env.STORE, {
      get(target, name) {
        const value = Reflect.get(target, name);
        if (typeof value !== "function" || name !== "batch") return typeof value === "function" ? value.bind(target) : value;
        return async (statements: Statement[]) => {
          await tool(ana.key, "write_state", { artifact_id: id, collection: "votes", doc_id: documents[raced++].id, data: "theirs" });
          return value.call(target, statements);
        };
      }
    });
    const caller = await personCaller(assertConfig(env), ana.id);
    if (!caller) throw new Error("no caller for ana");
    const imported = importState({ ...assertConfig(env), store: racing }, caller, id, documents);
    await expect(imported).rejects.toThrow("This artifact's saved data kept changing during the import; send it again");
    expect(raced).toBe(3);
    expect((await shared(id)).map((stored) => stored.data)).toEqual(['"theirs"', '"theirs"', '"theirs"']);
    expect(await events("state.import")).toEqual([]);
  });

  test("before migration 0025 goes out empty, and comes back once the migration is applied", async () => {
    env = buildEnv({}, "0025_artifact_state.sql");
    const ana = await person("ana@string.example", TEAM.id);
    const id = await publish(ana);
    expect((await tool(ana.key, "download_artifact", { artifact_id: id, include_state: true })).state).toEqual({ rules: null, documents: [], data_files: [] });
    const documents = [{ collection: "rows", id: "a", data: 1 }];
    expect(await refusal(ana.key, "import_state", { artifact_id: id, documents })).toBe(NOT_ENABLED);
    expect((await rest(ana.key, "POST", `/api/v1/artifacts/${id}/state`, { documents })).status).toBe(503);

    await applyMigrationTo(env.STORE, "0025_artifact_state.sql");
    expect((await tool(ana.key, "import_state", { artifact_id: id, documents })).imported).toBe(1);
    expect((await tool(ana.key, "download_artifact", { artifact_id: id, include_state: true })).state.documents).toEqual([
      { collection: "rows", id: "a", data: 1, version: 1, created_at: expect.any(String), updated_at: expect.any(String) }
    ]);
  });
});

describe("one artifact's data files", () => {
  test("go out with an editor's export, each as its path and bytes, and come back into another artifact once however often they are sent", async () => {
    const ana = await person("ana@string.example", TEAM.id);
    const ben = await person("ben@string.example", TEAM.id);
    const source = await publishFiles(ana, "Sales");
    const write = (path: string, content: string, encoding = "utf8") => tool(ana.key, "write_data_file", { artifact_id: source, path, content, encoding });
    await write("data/latest.json", '{"sales":1.5}');
    await write("data/latest.json", SALES);
    await write("data/chart.png", Buffer.from(CHART).toString("base64"), "base64");
    await write("data/notes.md", NOTES);
    await write("data/old.csv", "a,b\n");
    await tool(ana.key, "delete_data_file", { artifact_id: source, path: "data/old.csv" });
    await tool(ana.key, "write_state", { artifact_id: source, collection: "votes", doc_id: "ana", data: { pick: "soup" } });

    const { state } = await tool(ana.key, "download_artifact", { artifact_id: source, include_state: true });
    // A deleted file stays behind, and each other one goes whole, as the bytes its page reads.
    const bytesOf = (file: { content: string }) => new Uint8Array(Buffer.from(file.content, "base64"));
    expect(state.data_files.map((file: { path: string; encoding: string }) => [file.path, file.encoding])).toEqual([
      ["data/chart.png", "base64"],
      ["data/latest.json", "base64"],
      ["data/notes.md", "base64"]
    ]);
    expect(state.data_files.map(bytesOf)).toEqual([CHART, utf8(SALES), utf8(NOTES)]);
    expect(state.data_files[0]).toMatchObject({ content_type: "image/png", bytes: 256, sha256: await sha256Hex(CHART), version: 1 });

    // A copy published from the same files serves each one at its path, in place of the version's file there, with the
    // version and times it had, written by whoever imported it.
    const copy = await publishFiles(ben, "Sales, copied");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await tool(ben.key, "import_state", { artifact_id: copy, documents: state.documents, data_files: state.data_files })).toEqual({
      artifact_id: copy,
      imported: 1,
      skipped: 0,
      data_files: { imported: 3, skipped: 0 }
    });
    for (const [path, bytes] of [
      ["data/chart.png", CHART],
      ["data/latest.json", utf8(SALES)],
      ["data/notes.md", utf8(NOTES)]
    ] as const) {
      expect(await served(ben.key, copy, path)).toEqual(bytes);
    }
    const without = (rows: Awaited<ReturnType<typeof dataRows>>) => rows.map(({ created_by, updated_by, ...row }) => row);
    expect(without(await dataRows(copy))).toEqual(without((await dataRows(source)).filter((row) => row.deleted_at === null)));
    expect(new Set((await dataRows(copy)).flatMap((row) => [row.created_by, row.updated_by]))).toEqual(new Set([ben.id]));

    // Sent again, as a retried call would send it, it adds nothing and leaves a file changed meanwhile as it is.
    await tool(ben.key, "write_data_file", { artifact_id: copy, path: "data/notes.md", content: "edited here" });
    const again = async () => (await tool(ben.key, "import_state", { artifact_id: copy, documents: [], data_files: state.data_files })).data_files;
    expect(await again()).toEqual({ imported: 0, skipped: 3 });
    expect(new TextDecoder().decode(await served(ben.key, copy, "data/notes.md"))).toBe("edited here");
    // A file deleted there comes back at a version past the deleted one's, so no version names two files.
    await tool(ben.key, "delete_data_file", { artifact_id: copy, path: "data/latest.json" });
    expect(await again()).toEqual({ imported: 1, skipped: 2 });
    expect((await tool(ben.key, "list_data_files", { artifact_id: copy })).files.map((file: { path: string; version: number }) => [file.path, file.version])).toEqual([
      ["data/chart.png", 1],
      ["data/latest.json", 4],
      ["data/notes.md", 2]
    ]);
    // Each file it adds is a data.write, as every write of a data file is.
    const written = (await events("data.write")).filter((event) => event.artifact_id === copy).map(({ detail }) => [detail.path, detail.version, detail.imported ?? false]);
    expect(written).toEqual([
      ["data/chart.png", 1, true],
      ["data/latest.json", 2, true],
      ["data/notes.md", 1, true],
      ["data/notes.md", 2, false],
      ["data/latest.json", 4, true]
    ]);

    // REST mirrors the tools, and a file needs only its path and content, read as utf8 unless it says base64.
    const exported = await rest(ana.key, "GET", `/api/v1/artifacts/${source}/download?include_state=true`);
    expect(((await exported.json()) as { state: { data_files: unknown[] } }).state.data_files).toEqual(state.data_files);
    const third = await publishFiles(ana, "Third");
    const imported = await rest(ana.key, "POST", `/api/v1/artifacts/${third}/state`, { documents: [], data_files: [...state.data_files, { path: "data/plain.txt", content: "plain" }] });
    expect([imported.status, await imported.json()]).toEqual([200, { artifact_id: third, imported: 0, skipped: 0, data_files: { imported: 4, skipped: 0 } }]);
    expect(new TextDecoder().decode(await served(ana.key, third, "data/plain.txt"))).toBe("plain");
  });

  test("an import that would pass their limits is refused whole, its documents with it, and keeps none of their bytes", async () => {
    const ana = await person("ana@string.example", TEAM.id);
    const id = await publishFiles(ana, "Sales");
    await fill(id, ana.id, MAX_DATA_FILES - 2, MAX_DATA_BYTES - 10);
    const file = (path: string, content = "x") => ({ path, content });
    const documents = [{ collection: "votes", id: "ana", data: 1 }];
    const imports = (data_files: unknown) => callTool(ana.key, "import_state", { artifact_id: id, documents, data_files });
    const message = async (data_files: unknown) => (await imports(data_files)).content[0].text;

    expect(await message([file("data/a.txt"), file("data/b.txt"), file("data/c.txt")])).toBe("This import would pass this artifact's data files' most, 50 files; delete some first");
    expect(await message([file("data/a.txt", "123456"), file("data/b.txt", "12345")])).toBe("This import would pass this artifact's data files' most, 10 MB in all; delete some first");
    // One file past its own limit, the only large input here, is refused before anything is stored.
    expect(await message([file("data/a.txt"), file("data/big.txt", "x".repeat(MAX_DATA_FILE_BYTES + 1))])).toBe("data_files[1]: A data file is at most 5 MB, and this one is 5.0 MB");
    // Only data, under data/, as write_data_file takes it.
    expect(await message([file("data/app.js")])).toStartWith("data_files[0]: A data file's path starts with data/");
    expect(await message([file("data/../index.json")])).toStartWith('data_files[0]: Bad file path "data/../index.json"');
    const malformed: [unknown, string][] = [
      [{ path: "data/a.txt" }, "data_files must be a list of { path, content }, as download_artifact's include_state returns them"],
      [[file("data/a.txt"), "data/b.txt"], "data_files[1]: a data file is { path, content }"],
      [[file("data/a.txt"), file("data/a.txt")], "data_files[1]: data/a.txt is there twice"],
      [[{ path: "data/a.png", content: "%%", encoding: "base64" }], "data_files[0]: content is not valid base64"],
      [[{ ...file("data/a.txt"), version: 0 }], "data_files[0]: version must be a whole number from 1"],
      [Array.from({ length: MAX_DATA_FILES + 1 }, (_, n) => file(`data/n${n}.txt`)), "An import takes at most 50 data files, as many as an artifact holds"]
    ];
    for (const [dataFiles, why] of malformed) expect(await message(dataFiles)).toBe(why);
    // Nothing of a refused import lands: no document, no file, no stored bytes and no event.
    expect(await shared(id)).toEqual([]);
    expect(await dataRows(id)).toHaveLength(MAX_DATA_FILES - 2);
    expect(await dataBlobs(id)).toEqual([]);
    expect([...(await events("state.import")), ...(await events("data.write"))]).toEqual([]);

    // What is there already takes no more room, so it never counts against an import that sends it again.
    expect((await imports([file("data/filler-0.txt", "other"), file("data/a.txt", "12345"), file("data/b.txt", "12345")])).structuredContent).toEqual({
      artifact_id: id,
      imported: 1,
      skipped: 0,
      data_files: { imported: 2, skipped: 1 }
    });
    expect((await tool(ana.key, "list_data_files", { artifact_id: id })).usage).toMatchObject({ files: MAX_DATA_FILES, bytes: MAX_DATA_BYTES });
  });

  test("come in only for someone who may write them, through a key that may, and go out only through one that may list them", async () => {
    const ana = await person("ana@string.example");
    const cy = await person("cy@example.com");
    const id = await publishFiles(ana, "Sales");
    const data_files = [{ path: "data/latest.json", content: SALES }];
    const key = async (limits: Partial<KeyLimits>) =>
      (
        await mintKey(
          env.STORE,
          { principalID: ana.id, name: "limited", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null, limits: { tools: null, max_visibility: null, projects: null, ...limits } },
          NOW()
        )
      ).secret;

    // A key that may import saved data but not write data files brings none in, and one that may not list them takes none out.
    const importer = await key({ tools: ["import_state"] });
    expect(await refusal(importer, "import_state", { artifact_id: id, documents: [], data_files })).toBe(notAllowed("write_data_file"));
    expect((await tool(importer, "import_state", { artifact_id: id, documents: [{ collection: "votes", id: "ana", data: 1 }] })).imported).toBe(1);
    const exporter = await key({ tools: ["download_artifact", "list_state"] });
    expect(await refusal(exporter, "download_artifact", { artifact_id: id, include_state: true })).toBe(notAllowed("list_data_files"));

    // An editor who may not publish, a key capped below the page's visibility and one whose publishes wait for review bring none in either.
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: "cy@example.com" }, role: "editor" });
    expect(await refusal(cy.key, "import_state", { artifact_id: id, documents: [], data_files })).toBe("Only the instance's admins and services publish or edit artifacts");
    expect(await refusal(await key({ max_visibility: "private" }), "import_state", { artifact_id: id, documents: [], data_files })).toStartWith(
      "This API key is capped at private visibility"
    );
    expect(await refusal(await key({ review: ["publish"] }), "import_state", { artifact_id: id, documents: [], data_files })).toBe(WAITS_FOR_REVIEW);
    expect(await dataRows(id)).toEqual([]);
  });

  test("an import that loses a file's path to another write reads again, adds the rest and keeps none of the bytes it did not use", async () => {
    const ana = await person("ana@string.example", TEAM.id);
    const id = await publishFiles(ana, "Sales");
    const data_files = ["a", "b", "c"].map((name) => ({ path: `data/${name}.txt`, content: name }));
    let batches = 0;
    // Before the import's first batch, another write adds the first of its files.
    const racing = new Proxy(env.STORE, {
      get(target, name) {
        const value = Reflect.get(target, name);
        if (typeof value !== "function" || name !== "batch") return typeof value === "function" ? value.bind(target) : value;
        return async (statements: Statement[]) => {
          if (batches++ === 0) await tool(ana.key, "write_data_file", { artifact_id: id, path: "data/a.txt", content: "theirs" });
          return value.call(target, statements);
        };
      }
    });
    const caller = await personCaller(assertConfig(env), ana.id);
    if (!caller) throw new Error("no caller for ana");
    const imported = await importState({ ...assertConfig(env), store: racing }, caller, id, [], data_files);
    expect([imported.data_files, batches]).toEqual([{ imported: 2, skipped: 1 }, 2]);
    const texts = await Promise.all(data_files.map(async (file) => new TextDecoder().decode(await served(ana.key, id, file.path))));
    expect(texts).toEqual(["theirs", "b", "c"]);
    expect(await dataBlobs(id)).toHaveLength(3);
  });

  test("before migration 0038 go out as none, and an import that holds any waits for it whole", async () => {
    env = buildEnv({}, "0038_data_files.sql");
    const ana = await person("ana@string.example", TEAM.id);
    const id = await publish(ana);
    expect((await tool(ana.key, "download_artifact", { artifact_id: id, include_state: true })).state.data_files).toEqual([]);
    const documents = [{ collection: "rows", id: "a", data: 1 }];
    const data_files = [{ path: "data/latest.json", content: SALES }];
    expect(await refusal(ana.key, "import_state", { artifact_id: id, documents, data_files })).toBe(DATA_FILES_NOT_ENABLED);
    expect(await shared(id)).toEqual([]);

    await applyMigrationTo(env.STORE, "0038_data_files.sql");
    expect(await tool(ana.key, "import_state", { artifact_id: id, documents, data_files })).toEqual({ artifact_id: id, imported: 1, skipped: 0, data_files: { imported: 1, skipped: 0 } });
  });
});
