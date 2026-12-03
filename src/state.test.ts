import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SESSION_COOKIE } from "./auth";
import { assertConfig, type Env, TEAM } from "./config";
import { contentURL, LINKS_TAG, mintViewToken, stateBridgeKey, stateTag } from "./content";
import { createSession, mintAgentKey, mintKey, recordSignIn } from "./identity";
import { runJobs } from "./jobs";
import type { Manifest } from "./manifest";
import type { KeyLimits } from "./restrictions";
import { insertRows } from "./store/store";
import { APP, applyMigrationTo, buildEnv, CONTENT, FakeContext, notAllowed, readOnlyRefused, type TestEnv } from "./testing/fakes";
import { asServed, withoutStorage } from "./testing/pages";
import { exportOrganization, importOrganization, type Transfer } from "./transfer";
import worker from "./worker";

let env: TestEnv;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const NO_SUCH_ARTIFACT = "No such artifact, or you cannot see it";
const NOT_ENABLED = "Saved state is not enabled yet: this server's database is waiting for migration 0025_artifact_state.sql";
const OFF = "Saved state is off on this artifact";
const NO_WRITE = "Saving data to this artifact needs the editor role, and you have viewer";
const NO_READ = "Reading the saved data of this artifact needs the editor role, and you have viewer";
const PAGE = "<html><body><h1>Lunch poll</h1><form><input name='answer'></form></body></html>";
const stateTagOf = async (frame: string) => {
  const config = assertConfig(env);
  return stateTag(config, await stateBridgeKey(config, frame.split("/t/")[1].split("/")[0]));
};
const ANNOTATE_TAG = `<script defer src="/__annotate.js" data-app="${APP}"></script>`;

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string; reader: string };

let quiet: ReturnType<typeof spyOn>;
beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
  quiet = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => quiet.mockRestore());

async function person(email: string, organizationID: string | null): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const key = async (scope: "read" | "write") =>
    (await mintKey(env.STORE, { principalID: user.id, name: scope, scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW())).secret;
  return { id: user.id, email, cookie: `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`, key: await key("write"), reader: await key("read") };
}

async function callTool(secret: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  expect(response.status).toBe(200);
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

const page = (path: string, cookie?: string) => send(new Request(`${APP}${path}`, { headers: cookie ? { cookie } : {} }));
const post = (path: string, cookie: string, fields: Record<string, string>) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { origin: APP, cookie }, body: new URLSearchParams(fields) }));

/** A call as viewer.js sends one for the page in its frame: JSON, from the app's origin, with the viewer's session. */
const bridge = (cookie: string | undefined, artifactID: string, body: Record<string, unknown>, origin: string | null = APP) =>
  send(
    new Request(`${APP}/a/${artifactID}/state`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(origin ? { origin } : {}), ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body)
    })
  );

async function bridged(cookie: string, artifactID: string, body: Record<string, unknown>): Promise<any> {
  const response = await bridge(cookie, artifactID, body);
  const answer = await response.json();
  expect({ status: response.status, answer }).toMatchObject({ status: 200 });
  return answer;
}

async function bridgeRefusal(cookie: string | undefined, artifactID: string, body: Record<string, unknown>): Promise<{ status: number; message: string }> {
  const response = await bridge(cookie, artifactID, body);
  const answer = (await response.json()) as { error: { status: number; message: string } };
  expect(answer.error.status).toBe(response.status);
  return { status: response.status, message: answer.error.message };
}

const publish = async (owner: Person, args: Record<string, unknown> = {}): Promise<string> =>
  (await tool(owner.key, "publish_artifact", { title: "Lunch poll", html: PAGE, visibility: "org", ...args })).id;
const setState = (owner: Person, artifactID: string, state: Record<string, unknown>) => tool(owner.key, "update_artifact_settings", { artifact_id: artifactID, state });

/** The iframe's src on the viewer page, its bridge address and the Open full page link, as `who` gets them. */
async function viewerOf(artifactID: string, cookie?: string): Promise<{ html: string; frame: string; bridge: string | null; full: string }> {
  const response = await page(`/a/${artifactID}`, cookie);
  expect(response.status).toBe(200);
  const html = await response.text();
  const unescape = (value: string | undefined) => (value ?? "").replace(/&amp;/g, "&");
  return {
    html,
    frame: unescape(html.match(/<iframe class="frame" src="([^"]+)"/)?.[1]),
    bridge: html.match(/<iframe class="frame"[^>]* data-state="([^"]+)"/)?.[1] ?? null,
    full: unescape(html.match(/<a class="button icon" href="([^"]+)" target="_blank" rel="noopener noreferrer" aria-label="Open full page"/)?.[1])
  };
}

async function events(prefix: string): Promise<{ action: string; detail: Record<string, unknown> }[]> {
  const rows = await env.STORE.query<{ action: string; detail: string }>("SELECT action, detail FROM events WHERE action LIKE ? ORDER BY id", [`${prefix}%`]);
  return rows.map((row) => ({ action: row.action, detail: JSON.parse(row.detail) as Record<string, unknown> }));
}

const stored = () => env.STORE.query<{ owner_id: string; collection: string; doc_id: string; data: string }>("SELECT owner_id, collection, doc_id, data FROM artifact_state ORDER BY collection, doc_id, owner_id");

describe("a page's saved state", () => {
  let ana: Person;
  let ben: Person;
  let id: string;

  beforeEach(async () => {
    ana = await person("ana@string.example", null);
    ben = await person("ben@string.example", null);
    id = await publish(ana);
  });

  test("REST, MCP, bridge and stored documents retain exact source values", async () => {
    await setState(ana, id, { read: "viewers", write: "viewers" });
    const source = '{"id":9007199254740993,"decimal":0.123456789012345678901,"ordinary":42,"fraction":0.1}';
    const expected = { id: "9007199254740993", decimal: "0.123456789012345678901", ordinary: 42, fraction: 0.1 };
    const request = (path: string, body: string, method = "POST", bridge = false) => send(new Request(`${APP}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(bridge ? { origin: APP, cookie: ana.cookie } : { authorization: `Bearer ${ana.key}` }) },
      body
    }));
    const rest = await request(`/api/v1/artifacts/${id}/state/rows/rest`, `{"data":${source}}`, "PUT");
    expect(rest.status).toBe(200);
    expect(((await rest.json()) as any).document.data).toEqual(expected);
    const mcp = await request("/mcp", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"write_state","arguments":{"artifact_id":"${id}","collection":"rows","doc_id":"mcp","data":${source}}}}`);
    expect(mcp.status).toBe(200);
    expect(((await mcp.json()) as any).result.structuredContent.document.data).toEqual(expected);
    const bridge = await request(`/a/${id}/state`, `{"op":"set","collection":"rows","id":"bridge","data":${source}}`, "POST", true);
    expect(bridge.status).toBe(200);
    expect(((await bridge.json()) as any).data).toEqual(expected);
    for (const doc of ["rest", "mcp", "bridge"]) {
      expect((await tool(ana.key, "read_state", { artifact_id: id, collection: "rows", doc_id: doc })).document.data).toEqual(expected);
    }
    expect((await stored()).map((row) => JSON.parse(row.data))).toEqual([expected, expected, expected]);
    // Legacy unrounded JSON stored as numeric tokens is exact on read as well.
    await env.STORE.run("UPDATE artifact_state SET data = ? WHERE doc_id = ?", [source, "rest"]);
    expect((await tool(ana.key, "read_state", { artifact_id: id, collection: "rows", doc_id: "rest" })).document.data).toEqual(expected);
  });

  // WHY: Postgres keeps the version in a 32-bit INTEGER, which stops well short of the range this guard is for.
  test.skipIf(process.env.STORE === "postgres")("saved state refuses revisions that a numeric client cannot distinguish", async () => {
    await setState(ana, id, { read: "viewers", write: "viewers" });
    await tool(ana.key, "write_state", { artifact_id: id, collection: "rows", doc_id: "versioned", data: 1 });
    await env.STORE.run("UPDATE artifact_state SET version = ? WHERE doc_id = ?", [Number.MAX_SAFE_INTEGER, "versioned"]);
    expect((await tool(ana.key, "read_state", { artifact_id: id, collection: "rows", doc_id: "versioned" })).document.version).toBe(Number.MAX_SAFE_INTEGER);
    expect(await refusal(ana.key, "write_state", { artifact_id: id, collection: "rows", doc_id: "versioned", data: 2 })).toBe("Saved state version exceeds the safe integer range");
    await env.STORE.run("UPDATE artifact_state SET version = ? WHERE doc_id = ?", [9007199254740992, "versioned"]);
    expect(await refusal(ana.key, "read_state", { artifact_id: id, collection: "rows", doc_id: "versioned" })).toBe("Saved state version exceeds the safe integer range");
  });

  test("a page saves data through the viewer's bridge and shows it again after reload; a second viewer sees the shared data, never the first one's own area", async () => {
    expect((await setState(ana, id, { read: "viewers", write: "viewers" })).state).toEqual({ read: "viewers", write: "viewers", local_storage: "private" });
    const viewer = await viewerOf(id, ben.cookie);
    expect(viewer.bridge).toBe(`/a/${id}/state`);
    expect(viewer.html.match(/<script[^>]*>/g)).toEqual(['<script src="/ui/theme.js">', '<script defer src="/ui/viewer.js">']);
    // The content host appends the state script to the entry page, after the comments one, and Open full page only the links script.
    const framed = await send(new Request(viewer.frame));
    expect(withoutStorage(await framed.text())).toBe(`${PAGE}${LINKS_TAG}${ANNOTATE_TAG}${await stateTagOf(viewer.frame)}`);
    expect(await (await send(new Request(viewer.full))).text()).toBe(asServed(PAGE));

    const info = await bridged(ben.cookie, id, { op: "info" });
    expect(info).toMatchObject({ artifact_id: id, state: { read: "viewers", write: "viewers" }, can_read: true, can_write: true, limits: { document_bytes: 16 * 1024 } });
    const saved = await bridged(ben.cookie, id, { op: "set", collection: "answers", id: "ben", data: { answer: "Tacos" } });
    expect(saved).toMatchObject({ collection: "answers", id: "ben", scope: "shared", data: { answer: "Tacos" }, version: 1, mine: true });
    // The page's own scripts never learn who anyone is.
    expect(Object.keys(saved)).not.toContain("created_by");
    expect(Object.keys(saved)).not.toContain("updated_by");
    await bridged(ben.cookie, id, { op: "set", scope: "private", collection: "ticks", id: "salad", data: true });

    // A reload is a new page and a new bridge: what was saved is still there.
    expect((await viewerOf(id, ben.cookie)).bridge).toBe(`/a/${id}/state`);
    expect((await bridged(ben.cookie, id, { op: "get", collection: "answers", id: "ben" })).data).toEqual({ answer: "Tacos" });
    expect((await bridged(ben.cookie, id, { op: "list", collection: "answers" })).documents.map((document: { id: string }) => document.id)).toEqual(["ben"]);
    expect((await bridged(ben.cookie, id, { op: "get", scope: "private", collection: "ticks", id: "salad" })).data).toBe(true);

    // A second viewer sees the shared answer, not as theirs, and nothing of the first viewer's own area.
    const anas = await bridged(ana.cookie, id, { op: "list", collection: "answers" });
    expect(anas.documents).toMatchObject([{ id: "ben", data: { answer: "Tacos" }, mine: false }]);
    expect((await bridged(ana.cookie, id, { op: "list", scope: "private", collection: "ticks" })).documents).toEqual([]);
    expect(await bridged(ana.cookie, id, { op: "get", scope: "private", collection: "ticks", id: "salad" })).toBeNull();
    expect((await tool(ana.key, "list_state", { artifact_id: id, scope: "private" })).documents).toEqual([]);

    // Agents read the same data over MCP, with who wrote it.
    const listing = await tool(ana.key, "list_state", { artifact_id: id });
    expect(listing).toMatchObject({
      artifact_id: id,
      scope: "shared",
      state: { read: "viewers", write: "viewers" },
      collections: [{ name: "answers", documents: 1 }],
      documents: [{ collection: "answers", id: "ben", data: { answer: "Tacos" }, version: 1, created_by: { id: ben.id, name: "ben", kind: "user" } }],
      usage: { documents: 1, limits: { documents: 1000, bytes: 1024 * 1024 } },
      untrusted: true
    });
    const writes = await events("state.");
    expect(writes.map((event) => [event.action, event.detail.collection, event.detail.scope, event.detail.surface])).toEqual([
      ["state.write", "answers", "shared", "browser"],
      ["state.write", "ticks", "private", "browser"]
    ]);
    expect(JSON.stringify(writes)).not.toContain("Tacos");
  });

  test("the bridge answers the signed-in viewer of the page only, from the app's own origin, and always in JSON", async () => {
    await setState(ana, id, { read: "viewers", write: "viewers" });
    expect(await bridgeRefusal(undefined, id, { op: "info" })).toEqual({ status: 401, message: "Sign in to save" });
    // A post from anywhere but the app is refused before it reaches the bridge, the content host's pages included.
    for (const origin of [CONTENT, null]) {
      const response = await bridge(ben.cookie, id, { op: "set", collection: "answers", id: "x", data: 1 }, origin);
      expect(response.status).toBe(403);
    }
    const bad: [Record<string, unknown>, number, string][] = [
      [{ op: "drop" }, 400, "op must be one of info, list, get, set, add, delete, changes"],
      [{ op: "list", collection: "../x" }, 400, "collection must be 1 to 64 letters, digits, _, . or -"],
      [{ op: "get", collection: "answers", id: ".." }, 400, "doc_id must be 1 to 128 letters, digits, _, . or -"],
      [{ op: "set", collection: "answers", id: "x" }, 400, "data is required: any JSON value"],
      [{ op: "set", collection: "answers", id: "x", data: 1, scope: "everyone" }, 400, "scope must be one of shared, private"],
      [{ op: "list", collection: "answers", limit: 500 }, 400, "limit must be a whole number from 1 to 100"]
    ];
    for (const [body, status, message] of bad) expect(await bridgeRefusal(ben.cookie, id, body)).toEqual({ status, message });
    const notJSON = await send(new Request(`${APP}/a/${id}/state`, { method: "POST", headers: { origin: APP, cookie: ben.cookie }, body: "{nope" }));
    expect([notJSON.status, ((await notJSON.json()) as { error: { message: string } }).error.message]).toEqual([400, "Body is not JSON"]);
    const hidden = await publish(ana, { title: "Hidden", visibility: "private" });
    expect(await bridgeRefusal(ben.cookie, hidden, { op: "info" })).toEqual({ status: 404, message: NO_SUCH_ARTIFACT });
    expect(await stored()).toEqual([]);
  });
});

describe("who reads and writes", () => {
  test("a viewer without write permission cannot write by calling the bridge directly, and each refusal is recorded", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const id = await publish(ana);
    await setState(ana, id, { read: "viewers", write: "editors" });
    expect(await bridged(ben.cookie, id, { op: "info" })).toMatchObject({ can_read: true, can_write: false });
    for (const body of [
      { op: "set", collection: "answers", id: "ben", data: { answer: "Tacos" } },
      { op: "add", collection: "answers", data: { answer: "Tacos" } },
      { op: "delete", collection: "answers", id: "ana" }
    ]) {
      expect(await bridgeRefusal(ben.cookie, id, body)).toEqual({ status: 403, message: NO_WRITE });
    }
    expect(await refusal(ben.key, "write_state", { artifact_id: id, collection: "answers", doc_id: "ben", data: 1 })).toBe(NO_WRITE);
    expect((await rest(ben.key, "PUT", `/api/v1/artifacts/${id}/state/answers/ben`, { data: 1 })).status).toBe(403);
    const denied = await events("artifact.state_write.denied");
    expect(denied).toHaveLength(5);
    expect(denied[0].detail).toMatchObject({ result: "denied", deny_reason: NO_WRITE, needs: "viewer", role: "viewer", surface: "browser" });
    expect(await stored()).toEqual([]);

    // The editors write, and the viewer reads what they wrote and keeps an area of their own.
    await bridged(ana.cookie, id, { op: "set", collection: "answers", id: "ana", data: { answer: "Soup" } });
    expect((await bridged(ben.cookie, id, { op: "get", collection: "answers", id: "ana" })).data).toEqual({ answer: "Soup" });
    expect((await bridged(ben.cookie, id, { op: "set", scope: "private", collection: "draft", id: "mine", data: "Tac" })).scope).toBe("private");

    await setState(ana, id, { read: "editors" });
    expect(await bridgeRefusal(ben.cookie, id, { op: "list", collection: "answers" })).toEqual({ status: 403, message: NO_READ });
    expect(await refusal(ben.key, "read_state", { artifact_id: id, collection: "answers", doc_id: "ana" })).toBe(NO_READ);
    expect((await bridged(ben.cookie, id, { op: "get", scope: "private", collection: "draft", id: "mine" })).data).toBe("Tac");
    expect(await events("artifact.state_read.denied")).toHaveLength(2);
    // Who reads and saves is the page admins' to set.
    expect(await refusal(ben.key, "update_artifact_settings", { artifact_id: id, state: { write: "viewers" } })).toBe(
      "Changing who reads and saves data on this artifact needs the admin role, and you have viewer"
    );
  });

  test("org lets the organization's members in, viewers everyone signed in who can open it, editors only that role, and off nobody but the editors", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const cara = await person("cara@example.com", null);
    const id = await publish(ana);
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: cara.email }, role: "viewer" });
    const writes = async (who: Person) => (await bridge(who.cookie, id, { op: "set", collection: "rows", id: who.id, data: 1 })).status;

    await setState(ana, id, { read: "org", write: "org" });
    expect([await writes(ben), await writes(cara)]).toEqual([200, 403]);
    expect((await bridgeRefusal(cara.cookie, id, { op: "set", collection: "rows", id: "x", data: 1 })).message).toBe(
      "Saving data to this artifact needs the editor role or membership of its team, and you have viewer"
    );
    await setState(ana, id, { read: "viewers", write: "viewers" });
    expect([await writes(ben), await writes(cara)]).toEqual([200, 200]);
    await setState(ana, id, { read: "editors", write: "editors" });
    expect([await writes(ben), await writes(cara)]).toEqual([403, 403]);
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: cara.email }, role: "editor" });
    expect(await writes(cara)).toBe(200);

    // Off: the page gets no bridge, and only the editors read or write, over MCP and REST.
    expect((await setState(ana, id, { enabled: false })).state).toBeNull();
    const off = await viewerOf(id, ben.cookie);
    expect(off.bridge).toBeNull();
    expect(await (await send(new Request(off.frame))).text()).not.toContain("__state.js");
    expect(await bridgeRefusal(ben.cookie, id, { op: "list", collection: "rows" })).toEqual({ status: 403, message: OFF });
    expect(await refusal(ben.key, "write_state", { artifact_id: id, scope: "private", collection: "rows", doc_id: "x", data: 1 })).toBe(OFF);
    expect((await tool(ana.key, "list_state", { artifact_id: id })).documents).toHaveLength(2);
    expect((await tool(cara.key, "write_state", { artifact_id: id, collection: "rows", doc_id: "seed", data: 2 })).created).toBe(true);
    // Turned on again, with what was saved still there; a rule left out is editors.
    expect((await setState(ana, id, { write: "viewers" })).state).toEqual({ read: "editors", write: "viewers", local_storage: "private" });
    expect((await tool(ana.key, "list_state", { artifact_id: id, collection: "rows" })).documents).toHaveLength(3);

    const bad: [Record<string, unknown>, string][] = [
      [{ read: "everyone" }, "state.read must be one of editors, org, viewers"],
      [{ write: "viewers", mode: "x" }, "state takes enabled, read, write and local_storage, not mode"],
      [{ enabled: false, read: "org" }, "Turning saved state off takes no rules"]
    ];
    for (const [state, message] of bad) expect(await refusal(ana.key, "update_artifact_settings", { artifact_id: id, state })).toBe(message);
    // With no organization there are no members to let in, whether org is asked for now or would be kept.
    const loose = await publish(ana, { title: "Loose", visibility: "private" });
    await setState(ana, loose, { read: "org" });
    await env.STORE.run("UPDATE artifacts SET organization_id = NULL, project_id = NULL WHERE id = ?", [loose]);
    const noOrganization = "Without a team, this artifact's saved state takes editors or viewers, not org";
    expect(await refusal(ana.key, "update_artifact_settings", { artifact_id: loose, state: { write: "org" } })).toBe(noOrganization);
    expect(await refusal(ana.key, "update_artifact_settings", { artifact_id: loose, title: "Renamed" })).toBe(noOrganization);
    expect((await setState(ana, loose, { read: "viewers" })).state).toEqual({ read: "viewers", write: "editors", local_storage: "private" });
  });

  test("revoking access stops reads and writes on the next call, through the bridge and over MCP", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const id = await publish(ana, { visibility: "private" });
    await setState(ana, id, { read: "viewers", write: "viewers" });
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: ben.email }, role: "viewer" });
    await bridged(ben.cookie, id, { op: "set", collection: "rows", id: "one", data: 1 });
    expect((await tool(ben.key, "read_state", { artifact_id: id, collection: "rows", doc_id: "one" })).document.data).toBe(1);

    await tool(ana.key, "unshare_resource", { resource_type: "artifact", resource_id: id, principal: { email: ben.email } });
    expect(await bridgeRefusal(ben.cookie, id, { op: "get", collection: "rows", id: "one" })).toEqual({ status: 404, message: NO_SUCH_ARTIFACT });
    expect(await bridgeRefusal(ben.cookie, id, { op: "set", collection: "rows", id: "two", data: 2 })).toEqual({ status: 404, message: NO_SUCH_ARTIFACT });
    expect(await refusal(ben.key, "write_state", { artifact_id: id, collection: "rows", doc_id: "two", data: 2 })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(ben.key, "list_state", { artifact_id: id })).toBe(NO_SUCH_ARTIFACT);

    // Narrowing who can see the page does the same.
    const shared = await publish(ana);
    await setState(ana, shared, { read: "org", write: "org" });
    await bridged(ben.cookie, shared, { op: "add", collection: "rows", data: 1 });
    await tool(ana.key, "update_artifact_settings", { artifact_id: shared, visibility: "private" });
    expect((await bridgeRefusal(ben.cookie, shared, { op: "list", collection: "rows" })).status).toBe(404);

    // And so does disabling the person: their session and their keys stop at once.
    await tool(ana.key, "update_artifact_settings", { artifact_id: shared, visibility: "org" });
    expect((await post(`/admin/principals/${ben.id}/disable`, ana.cookie, {})).status).toBe(303);
    expect(await bridgeRefusal(ben.cookie, shared, { op: "list", collection: "rows" })).toEqual({ status: 401, message: "Sign in to save" });
    expect((await rest(ben.key, "GET", `/api/v1/artifacts/${shared}/state`)).status).toBe(401);
    expect((await stored()).map((row) => row.doc_id)).toHaveLength(2);
  });
});

describe("a restricted key and an agent", () => {
  const limited = async (holder: Person, scope: "read" | "write", limits: Partial<KeyLimits>) =>
    (
      await mintKey(
        env.STORE,
        { principalID: holder.id, name: "limited", scope, canActAs: false, createdBy: holder.id, expiresAt: null, limits: { tools: null, max_visibility: null, projects: null, ...limits } },
        NOW()
      )
    ).secret;

  test("bind the state tools: a read-only key reads, an allowlist names each tool, a key limited to folders finds nothing outside them, and an agent never passes its sponsor", async () => {
    const ana = await person("ana@string.example", null);
    const team = await tool(ana.key, "create_project", { name: "Team" });
    const inside = await publish(ana, { project_id: team.id });
    const outside = await publish(ana);
    for (const id of [inside, outside]) await setState(ana, id, { read: "viewers", write: "viewers" });
    await tool(ana.key, "write_state", { artifact_id: inside, collection: "rows", doc_id: "one", data: 1 });

    expect((await tool(ana.reader, "list_state", { artifact_id: inside })).documents).toHaveLength(1);
    expect((await tool(ana.reader, "read_state", { artifact_id: inside, collection: "rows", doc_id: "one" })).document.data).toBe(1);
    for (const name of ["write_state", "delete_state"]) {
      expect(await refusal(ana.reader, name, { artifact_id: inside, collection: "rows", doc_id: "one", data: 2 })).toBe(readOnlyRefused(name));
    }
    expect((await rest(ana.reader, "DELETE", `/api/v1/artifacts/${inside}/state/rows/one`)).status).toBe(403);

    const reading = await limited(ana, "write", { tools: ["list_state", "read_state"] });
    expect(await refusal(reading, "write_state", { artifact_id: inside, collection: "rows", data: 2 })).toBe(notAllowed("write_state"));
    expect((await tool(reading, "list_state", { artifact_id: inside })).documents).toHaveLength(1);

    const scoped = await limited(ana, "write", { projects: [team.id] });
    expect((await tool(scoped, "write_state", { artifact_id: inside, collection: "rows", data: 3 })).created).toBe(true);
    expect(await refusal(scoped, "list_state", { artifact_id: outside })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(scoped, "write_state", { artifact_id: outside, collection: "rows", data: 3 })).toBe(NO_SUCH_ARTIFACT);

    // An agent holds only its grants: a viewer of the folder writes where viewers may, and is no member for org.
    const agent = await tool(ana.key, "create_agent", { name: "Claude", agent_type: "claude" });
    const key = (await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null }, NOW()))?.secret ?? "";
    await tool(ana.key, "share_resource", { resource_type: "project", resource_id: team.id, principal: { principal_id: agent.id }, role: "viewer" });
    expect((await tool(key, "write_state", { artifact_id: inside, collection: "rows", doc_id: "agent", data: 4 })).document.created_by).toMatchObject({ kind: "agent", name: "Claude" });
    await setState(ana, inside, { write: "org" });
    expect(await refusal(key, "write_state", { artifact_id: inside, collection: "rows", doc_id: "agent", data: 5 })).toBe(
      `Saving data to this artifact needs the editor role or membership of its team, and you have viewer. The person who made this agent can give it a role on artifact ${inside} at https://artifacts.test/agents/${agent.id}`
    );
    expect(await refusal(key, "list_state", { artifact_id: outside })).toBe(
      `${NO_SUCH_ARTIFACT}. The person who made this agent can give it a role on artifact ${outside} at https://artifacts.test/agents/${agent.id}`
    );
  });
});

describe("documents", () => {
  test("write_state creates, replaces and adds, expected_version refuses to overwrite, a delete of nothing changes nothing, and REST mirrors the tools", async () => {
    const ana = await person("ana@string.example", null);
    const id = await publish(ana);
    await setState(ana, id, { read: "org", write: "org" });
    const write = (args: Record<string, unknown>) => tool(ana.key, "write_state", { artifact_id: id, collection: "rows", ...args });

    expect(await write({ doc_id: "a", data: { n: 1 } })).toMatchObject({ artifact_id: id, created: true, document: { id: "a", version: 1, data: { n: 1 } } });
    expect(await write({ doc_id: "a", data: { n: 2 } })).toMatchObject({ created: false, document: { version: 2, data: { n: 2 }, bytes: 7 } });
    expect(await refusal(ana.key, "write_state", { artifact_id: id, collection: "rows", doc_id: "a", data: 3, expected_version: 1 })).toBe(
      "This document is at version 2; read it again before writing"
    );
    expect(await refusal(ana.key, "write_state", { artifact_id: id, collection: "rows", doc_id: "a", data: 3, expected_version: 0 })).toBe(
      "This document is at version 2; read it again before writing"
    );
    expect((await write({ doc_id: "a", data: 3, expected_version: 2 })).document.version).toBe(3);
    expect((await write({ doc_id: "b", data: null, expected_version: 0 })).document).toMatchObject({ id: "b", data: null });
    const first = (await write({ data: "first" })).document.id as string;
    const second = (await write({ data: "second" })).document.id as string;
    expect(second > first).toBe(true);
    expect((await tool(ana.key, "read_state", { artifact_id: id, collection: "rows", doc_id: "missing" })).document).toBeNull();

    expect(await refusal(ana.key, "delete_state", { artifact_id: id, collection: "rows", doc_id: "a", expected_version: 2 })).toBe(
      "This document is at version 3; read it again before writing"
    );
    expect((await tool(ana.key, "delete_state", { artifact_id: id, collection: "rows", doc_id: "a", expected_version: 3 })).deleted).toBe(true);
    expect((await tool(ana.key, "delete_state", { artifact_id: id, collection: "rows", doc_id: "a" })).deleted).toBe(false);

    const paged = await tool(ana.key, "list_state", { artifact_id: id, collection: "rows", limit: 2 });
    expect(paged.documents.map((document: { id: string }) => document.id)).toEqual([first, second]);
    const rest2 = await tool(ana.key, "list_state", { artifact_id: id, collection: "rows", limit: 2, cursor: paged.next_cursor });
    expect([rest2.documents.map((document: { id: string }) => document.id), rest2.next_cursor]).toEqual([["b"], null]);
    await publish(ana, { title: "Another" });
    const artifactsCursor = (await tool(ana.key, "list_artifacts", { limit: 1 })).next_cursor;
    expect(await refusal(ana.key, "list_state", { artifact_id: id, cursor: artifactsCursor })).toBe(
      "cursor is from a listing in another order: send the sort it came with, or leave cursor out to start again"
    );

    const created = await rest(ana.key, "POST", `/api/v1/artifacts/${id}/state/notes`, { data: { text: "hi" } });
    expect(created.status).toBe(201);
    const note = ((await created.json()) as { document: { id: string } }).document.id;
    expect(((await (await rest(ana.key, "GET", `/api/v1/artifacts/${id}/state/notes/${note}`)).json()) as any).document.data).toEqual({ text: "hi" });
    const put = await rest(ana.key, "PUT", `/api/v1/artifacts/${id}/state/notes/fixed?scope=private`, { data: [1, 2] });
    expect([put.status, ((await put.json()) as any).document.scope]).toEqual([200, "private"]);
    expect(((await (await rest(ana.key, "GET", `/api/v1/artifacts/${id}/state/notes?scope=private`)).json()) as any).documents).toHaveLength(1);
    expect(((await (await rest(ana.key, "GET", `/api/v1/artifacts/${id}/state?collection=notes`)).json()) as any).documents).toHaveLength(1);
    expect((await rest(ana.key, "DELETE", `/api/v1/artifacts/${id}/state/notes/fixed?scope=private&expected_version=1`)).status).toBe(200);
    expect((await rest(ana.key, "PATCH", `/api/v1/artifacts/${id}/state/notes/fixed`, {})).status).toBe(405);
    expect((await rest(ana.key, "PUT", `/api/v1/artifacts/${id}/state/notes/fixed`)).status).toBe(400);

    const recorded = await events("state.");
    expect(recorded.map((event) => event.action)).toEqual([
      "state.write",
      "state.write",
      "state.write",
      "state.write",
      "state.write",
      "state.write",
      "state.delete",
      "state.write",
      "state.write",
      "state.delete"
    ]);
    expect(recorded[0].detail).toMatchObject({ collection: "rows", doc_id: "a", scope: "shared", version: 1, bytes: 7, surface: "mcp", key_id: expect.any(String) });
    const audited = await env.STORE.first<Record<string, unknown>>("SELECT organization_id, result FROM events WHERE action = 'state.write' LIMIT 1");
    expect(audited).toEqual({ organization_id: TEAM.id, result: "ok" });
  });

  test("limits a document's size, the artifact's documents and bytes, each viewer's own area, and the calls a minute", async () => {
    env = buildEnv({ STATE_MAX_DOCUMENTS: "3", STATE_MAX_BYTES: "40000", STATE_WRITES_PER_MINUTE: "1000" });
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const id = await publish(ana);
    await setState(ana, id, { read: "viewers", write: "viewers" });
    const write = (who: Person, args: Record<string, unknown>) => callTool(who.key, "write_state", { artifact_id: id, collection: "rows", ...args });
    const big = (size: number) => "x".repeat(size);

    const huge = await write(ana, { doc_id: "huge", data: big(16 * 1024) });
    expect(huge.content[0].text).toBe("A document is at most 16 KB of JSON, and this one is 16.0 KB");
    for (const doc of ["a", "b"]) expect((await write(ana, { doc_id: doc, data: big(15_000) })).isError).toBeUndefined();
    expect((await write(ana, { doc_id: "c", data: big(15_000) })).content[0].text).toBe("This artifact's shared collections would pass their most, 39.1 KB; delete some first");
    // A replacement needs room only for what it adds.
    expect((await write(ana, { doc_id: "a", data: big(9_000) })).isError).toBeUndefined();
    expect((await write(ana, { doc_id: "c", data: "small" })).isError).toBeUndefined();
    expect((await write(ana, { doc_id: "d", data: "small" })).content[0].text).toBe("This artifact's shared collections hold their most, 3 documents; delete some first");
    expect((await write(ana, { doc_id: "c", data: "replaced" })).isError).toBeUndefined();
    expect((await bridgeRefusal(ben.cookie, id, { op: "add", collection: "rows", data: 1 })).status).toBe(413);
    // Viewers' own areas have a budget of their own, so filling them never takes the shared collections' room.
    expect((await write(ben, { scope: "private", data: 1 })).isError).toBeUndefined();
    for (const who of [ana, ben]) expect((await write(who, { scope: "private", data: 2 })).isError).toBeUndefined();
    expect((await write(ana, { scope: "private", data: 3 })).content[0].text).toBe("Its viewers' own areas on this artifact hold their most, 3 documents in all");
    await tool(ana.key, "delete_state", { artifact_id: id, collection: "rows", doc_id: "c" });
    expect((await write(ana, { doc_id: "c", data: "back" })).isError).toBeUndefined();

    // A viewer's own area holds at most 64 KB and 100 documents on any page.
    env = buildEnv({ STATE_WRITES_PER_MINUTE: "1000", KEY_WRITES_PER_MINUTE: "1000" });
    const cy = await person("cy@string.example", null);
    const cid = await publish(cy, { title: "Own" });
    await setState(cy, cid, { read: "viewers", write: "viewers" });
    const dee = await person("dee@string.example", null);
    const own = (args: Record<string, unknown>) => callTool(dee.key, "write_state", { artifact_id: cid, scope: "private", collection: "notes", ...args });
    for (const doc of ["1", "2", "3", "4"]) expect((await own({ doc_id: doc, data: big(16_000) })).isError).toBeUndefined();
    expect((await own({ doc_id: "5", data: big(2_000) })).content[0].text).toBe("Your own area on this artifact would pass its most, 64.0 KB");
    for (const doc of ["1", "2", "3", "4"]) await tool(dee.key, "delete_state", { artifact_id: cid, scope: "private", collection: "notes", doc_id: doc });
    const columns = ["artifact_id", "owner_id", "collection", "doc_id", "data", "bytes", "version", "created_by", "created_at", "updated_by", "updated_at"];
    const seeded = Array.from({ length: 99 }, (_, n) => [cid, dee.id, "notes", `n${n}`, String(n), String(n).length, 1, dee.id, NOW(), dee.id, NOW()]);
    await env.STORE.batch(insertRows("artifact_state", columns, seeded));
    expect((await own({ data: 99 })).isError).toBeUndefined();
    expect((await own({ data: 100 })).content[0].text).toBe("Your own area on this artifact holds its most, 100 documents");
    // Another viewer's area, and the shared collections, are not theirs to fill.
    expect((await tool(cy.key, "write_state", { artifact_id: cid, scope: "private", collection: "notes", data: 1 })).created).toBe(true);

    env = buildEnv({ STATE_WRITES_PER_MINUTE: "2", STATE_READS_PER_MINUTE: "2" });
    const eve = await person("eve@string.example", null);
    const limited = await publish(eve);
    await setState(eve, limited, { read: "viewers", write: "viewers" });
    for (let n = 0; n < 2; n++) await bridged(eve.cookie, limited, { op: "add", collection: "rows", data: n });
    expect(await bridgeRefusal(eve.cookie, limited, { op: "add", collection: "rows", data: 3 })).toEqual({
      status: 429,
      message: "This artifact's saved state is over its per-minute limit for writes; wait a minute and try again"
    });
    for (let n = 0; n < 2; n++) await bridged(eve.cookie, limited, { op: "list", collection: "rows" });
    expect((await bridgeRefusal(eve.cookie, limited, { op: "list", collection: "rows" })).message).toBe(
      "This artifact's saved state is over its per-minute limit for reads; wait a minute and try again"
    );
    // A busy page never locks out the agents acting on it: their calls count against their keys.
    expect((await tool(eve.key, "write_state", { artifact_id: limited, collection: "rows", data: 4 })).created).toBe(true);
    expect((await tool(eve.key, "list_state", { artifact_id: limited })).documents).toHaveLength(3);
  }, 30_000);
});

describe("the viewer page", () => {
  test("lets the page's admins turn saved state on and off, says how much it holds, and gives signed-out visitors no bridge", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const id = await publish(ana, { visibility: "public" });
    const off = (await viewerOf(id, ana.cookie)).html;
    expect(off).toContain('<summary class="button">Saved data</summary>');
    expect(off).toContain("Off: the page saves nothing.");
    expect(off).toContain(">Turn on</button>");
    expect((await viewerOf(id, ben.cookie)).html).not.toContain("Saved data");

    expect((await post(`/a/${id}/state/settings`, ana.cookie, { read: "org", write: "viewers" })).status).toBe(303);
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).state).toEqual({ read: "org", write: "viewers", local_storage: "private" });
    await bridged(ben.cookie, id, { op: "set", collection: "votes", id: "ben", data: "tacos" });
    const on = (await viewerOf(id, ana.cookie)).html;
    expect(on).toContain('<option value="org" selected>Members of its team</option>');
    expect(on).toContain('<option value="viewers" selected>Everyone signed in who can open it</option>');
    expect(on).toContain("1 document, 7 B of 1.0 MB");
    expect(on).toContain('<button name="enabled" value="false" type="submit">Turn off</button>');
    expect((await post(`/a/${id}/state/settings`, ben.cookie, { read: "viewers", write: "viewers" })).status).toBe(403);

    // A signed-out visitor of the public page gets it as published, with no bridge, and viewer.js for Copy contents alone.
    const visitor = await viewerOf(id);
    expect(visitor.bridge).toBeNull();
    expect([visitor.html.includes('aria-label="Copy contents"'), visitor.html.match(/<script[^>]*>/g)]).toEqual([true, ['<script src="/ui/theme.js">', '<script defer src="/ui/viewer.js">']]);
    expect(await (await send(new Request(visitor.frame))).text()).toBe(asServed(PAGE));

    expect((await post(`/a/${id}/state/settings`, ana.cookie, { enabled: "false", read: "org", write: "org" })).status).toBe(303);
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).state).toBeNull();
    expect((await viewerOf(id, ben.cookie)).bridge).toBeNull();
  });

  test("the state flag rides in the view token's signature, and the content host adds the script to the entry page only", async () => {
    const ana = await person("ana@string.example", null);
    const id = (await tool(ana.key, "publish_artifact", { title: "Two", visibility: "org", files: [{ path: "index.html", content: PAGE }, { path: "more.html", content: "<p>more</p>" }] })).id;
    await setState(ana, id, { read: "viewers", write: "viewers" });
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, comments_mode: "off" });
    const { html, frame, full } = await viewerOf(id, ana.cookie);
    const tag = await stateTagOf(frame);
    const key = tag.match(/data-key="([^"]+)"/)?.[1];
    expect(key).toBeString();
    expect(html).toContain(`data-state-key="${key}"`);
    const ben = await person("ben@string.example", null);
    expect(await stateTagOf((await viewerOf(id, ben.cookie)).frame)).not.toBe(tag);
    const entry = await send(new Request(frame));
    const served = await entry.text();
    expect(withoutStorage(served)).toBe(`${PAGE}${LINKS_TAG}${tag}`);
    expect(entry.headers.get("content-length")).toBe(String(new TextEncoder().encode(served).length));
    expect(await (await send(new Request(frame.replace("index.html", "more.html")))).text()).toBe(asServed("<p>more</p>"));
    const plain = full.split("/t/")[1].split("/")[0].split(".");
    for (const flags of ["s", "as"]) {
      expect((await send(new Request(`${CONTENT}/t/${[...plain.slice(0, 4), flags, plain[4]].join(".")}/index.html`))).status).toBe(404);
    }
    const config = assertConfig(env);
    const both = await mintViewToken(config, { artifactID: id, version: 1, viewerID: ana.id, annotate: true, state: true });
    expect(withoutStorage(await (await send(new Request(contentURL(config, both)))).text())).toBe(`${PAGE}${LINKS_TAG}${ANNOTATE_TAG}${await stateTagOf(contentURL(config, both))}`);
  });
});

describe("the purge", () => {
  test("removes an artifact's saved state with its files, and a deleted page's state answers 410 meanwhile", async () => {
    const ana = await person("ana@string.example", null);
    const id = await publish(ana);
    await setState(ana, id, { read: "org", write: "org" });
    await tool(ana.key, "write_state", { artifact_id: id, collection: "rows", data: 1 });
    await tool(ana.key, "write_state", { artifact_id: id, scope: "private", collection: "rows", data: 2 });
    await tool(ana.key, "delete_artifact", { artifact_id: id });
    expect(await refusal(ana.key, "list_state", { artifact_id: id })).toStartWith("This artifact was deleted on");
    expect((await bridgeRefusal(ana.cookie, id, { op: "list", collection: "rows" })).status).toBe(410);
    expect(await stored()).toHaveLength(2);
    await tool(ana.key, "purge_artifact", { artifact_id: id });
    await runJobs(assertConfig(env), new Date());
    expect(await stored()).toEqual([]);
  });
});

describe("export and import", () => {
  const directory = mkdtempSync(join(tmpdir(), "artifacts-state-"));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));
  let made = 0;

  const fetcherOf = (instanceEnv: TestEnv, instanceCtx: FakeContext) =>
    ((input: string | URL | Request, init?: RequestInit) => worker.fetch(new Request(input, init), instanceEnv, instanceCtx)) as typeof fetch;

  /** A second instance, as an organization moves to one, with Ana as an admin of the staff organization there and her key. */
  async function instance(before?: string) {
    const there = buildEnv({}, before);
    const admin = await recordSignIn(there.STORE, "ana@string.example", "ana", null, NOW());
    await there.STORE.run("INSERT INTO grants (id, principal_id, resource_type, resource_id, role, granted_by, created_at) VALUES ('grt_admin', ?, 'org', ?, 'admin', ?, ?)", [
      admin.id,
      TEAM.id,
      admin.id,
      NOW()
    ]);
    const { secret } = await mintKey(there.STORE, { principalID: admin.id, name: "write", scope: "write", canActAs: false, createdBy: admin.id, expiresAt: null }, NOW());
    return { env: there, fetch: fetcherOf(there, new FakeContext()), key: secret };
  }
  const transfer = (fetcher: typeof fetch, key: string): Transfer => ({ url: APP, key, say: () => {}, fetch: fetcher, pollMs: 0 });

  async function seed() {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const cara = await person("cara@example.com", null);
    await env.STORE.run("INSERT INTO grants (id, principal_id, resource_type, resource_id, role, granted_by, created_at) VALUES ('grt_admin', ?, 'org', ?, 'admin', ?, ?)", [ana.id, TEAM.id, ana.id, NOW()]);
    await env.STORE.run("INSERT INTO organizations (id, name, created_at) VALUES (?, 'Staff', ?) ON CONFLICT (id) DO NOTHING", [TEAM.id, NOW()]);
    for (const who of [ana, ben]) {
      await env.STORE.run("INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES (?, ?, 'member', ?)", [TEAM.id, who.id, NOW()]);
    }
    const id = await publish(ana);
    await setState(ana, id, { read: "viewers", write: "viewers" });
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: cara.email }, role: "viewer" });
    await bridged(ben.cookie, id, { op: "set", collection: "votes", id: "ben", data: { pick: "tacos" } });
    await bridged(ben.cookie, id, { op: "set", scope: "private", collection: "ticks", id: "mine", data: true });
    await bridged(cara.cookie, id, { op: "set", collection: "votes", id: "cara", data: { pick: "soup" } });
    await bridged(cara.cookie, id, { op: "set", scope: "private", collection: "ticks", id: "hers", data: true });
    return { ana, ben, cara, id };
  }

  test("carries the rules, the shared documents and members' own areas, never an outsider's, and the import brings them back once", async () => {
    const { ana, ben, cara, id } = await seed();
    // Legacy documents may still contain unquoted source numbers.
    await env.STORE.run("UPDATE artifact_state SET data = ? WHERE artifact_id = ? AND doc_id = 'ben'", ['{"pick":"tacos","source":9007199254740993,"decimal":0.1234567890123456789}', id]);
    const out = join(directory, String(++made));
    await exportOrganization(transfer(fetcherOf(env, ctx), ana.key), { out });
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as Manifest;
    expect(manifest.artifacts.find((artifact) => artifact.id === id)?.state).toEqual({ read: "viewers", write: "viewers", local_storage: "private" });
    expect((manifest.state ?? []).map((document) => [document.collection, document.doc_id, document.owner_id, document.created_by])).toEqual([
      ["votes", "ben", null, ben.id],
      ["votes", "cara", null, cara.id],
      ["ticks", "mine", ben.id, ben.id]
    ]);
    expect(manifest.state?.find((document) => document.doc_id === "ben")?.data).toEqual({ pick: "tacos", source: "9007199254740993", decimal: "0.1234567890123456789" });
    // Also import an older manifest whose saved data predates exact string boundaries.
    writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest).replace('"source":"9007199254740993"', '"source":9007199254740993').replace('"decimal":"0.1234567890123456789"', '"decimal":0.1234567890123456789'));
    expect(manifest.principals.map((principal) => principal.email)).toContain(cara.email);

    // Every batch of saved state goes twice, as a retried call would send it: the second adds nothing.
    const target = await instance();
    const twice = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname !== "/api/v1/import/manifest") return target.fetch(request);
      const body = await request.text();
      const post = () => target.fetch(new Request(request.url, { method: "POST", headers: request.headers, body }));
      if (body.includes('"state":[')) await post();
      return post();
    }) as typeof fetch;
    const imported = await importOrganization(transfer(twice, target.key), { dir: out });
    expect(imported.summary.state).toEqual({ imported: 3, skipped: 0 });
    const there = await target.env.STORE.query<{ owner: string | null; collection: string; doc_id: string; data: string; writer: string }>(
      `SELECT o.email AS owner, s.collection, s.doc_id, s.data, w.email AS writer FROM artifact_state s LEFT JOIN principals o ON o.id = s.owner_id
       JOIN principals w ON w.id = s.created_by WHERE s.artifact_id = ? ORDER BY s.collection, s.doc_id`,
      [id]
    );
    expect(there).toEqual([
      { owner: ben.email, collection: "ticks", doc_id: "mine", data: "true", writer: ben.email },
      { owner: null, collection: "votes", doc_id: "ben", data: '{"pick":"tacos","source":"9007199254740993","decimal":"0.1234567890123456789"}', writer: ben.email },
      { owner: null, collection: "votes", doc_id: "cara", data: '{"pick":"soup"}', writer: cara.email }
    ]);
    expect(await target.env.STORE.first<Record<string, unknown>>("SELECT state_read, state_write FROM artifacts WHERE id = ?", [id])).toEqual({
      state_read: "viewers",
      state_write: "viewers"
    });

    // An instance a person has not migrated to 0025 yet takes the pages and leaves their saved state out, saying so.
    rmSync(join(out, "import.json"));
    const older = await instance("0025_artifact_state.sql");
    const result = await importOrganization(transfer(older.fetch, older.key), { dir: out });
    expect(result.summary).toMatchObject({ artifacts: { committed: 1 }, state: { imported: 0, skipped: 3 } });
    expect(result.summary.notes).toContain("3 saved documents were left out: this server's database is waiting for migration 0025_artifact_state.sql");
  }, 30_000);
});

describe("a database a person has not migrated to 0025 yet", () => {
  test("answers the state tools and the bridge not enabled yet, offers no saved data, serves pages as published, and saves once migrated", async () => {
    env = buildEnv({}, "0025_artifact_state.sql");
    const ana = await person("ana@string.example", null);
    const id = await publish(ana);
    for (const [name, args] of [
      ["list_state", { artifact_id: id }],
      ["read_state", { artifact_id: id, collection: "rows", doc_id: "a" }],
      ["write_state", { artifact_id: id, collection: "rows", data: 1 }],
      ["delete_state", { artifact_id: id, collection: "rows", doc_id: "a" }],
      ["update_artifact_settings", { artifact_id: id, state: { read: "org" } }]
    ] as const) {
      expect(await refusal(ana.key, name, args)).toBe(NOT_ENABLED);
    }
    expect((await rest(ana.key, "GET", `/api/v1/artifacts/${id}/state`)).status).toBe(503);
    expect(await bridgeRefusal(ana.cookie, id, { op: "info" })).toEqual({ status: 503, message: NOT_ENABLED });
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).state).toBeNull();
    expect((await tool(ana.key, "list_artifacts", {})).artifacts[0].state).toBeNull();
    const viewer = await viewerOf(id, ana.cookie);
    expect(viewer.html).not.toContain("Saved data");
    expect(viewer.bridge).toBeNull();
    expect(await (await send(new Request(viewer.frame))).text()).not.toContain("__state.js");
    expect((await post(`/a/${id}/state/settings`, ana.cookie, { read: "org", write: "org" })).status).toBe(503);

    await applyMigrationTo(env.STORE, "0025_artifact_state.sql");
    expect((await setState(ana, id, { read: "org", write: "org" })).state).toEqual({ read: "org", write: "org", local_storage: "private" });
    expect((await tool(ana.key, "write_state", { artifact_id: id, collection: "rows", data: 1 })).created).toBe(true);
    expect((await viewerOf(id, ana.cookie)).bridge).toBe(`/a/${id}/state`);
  });
});
