import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { ArtifactsClient } from "../sdks/ts/src/index.js";

import { SESSION_COOKIE } from "./auth";
import { assertConfig } from "./config";
import { sha256Hex } from "./crypto_helpers";
import { DATA_FILES_NOT_ENABLED, DATA_LIMITS, MAX_DATA_BYTES, MAX_DATA_FILE_BYTES, MAX_DATA_FILES, WAITS_FOR_REVIEW } from "./data_files";
import { createSession, mintKey, recordSignIn } from "./identity";
import { runJobs } from "./jobs";
import type { KeyLimits } from "./restrictions";
import { insertRows, type Value } from "./store/store";
import { APP, applyMigrationTo, buildEnv, FakeContext, type TestEnv } from "./testing/fakes";
import { withoutStorage } from "./testing/pages";
import worker from "./worker";

let env: TestEnv;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const NO_SUCH_ARTIFACT = "No such artifact, or you cannot see it";
const PAGE = "<html><body><h1>Sales</h1><script>fetch('data/latest.json')</script></body></html>";
// WHY a literal: the security scan reads a computed value published beside PAGE's <script> as unknown input and blocks the PR.
const FIRST = '{"sales":1}';

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string; reader: string };

let quiet: ReturnType<typeof spyOn>;
beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
  quiet = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => quiet.mockRestore());

async function keyFor(holderID: string, scope: "read" | "write", limits?: Partial<KeyLimits>): Promise<string> {
  const all: KeyLimits = { tools: null, max_visibility: null, projects: null };
  return (await mintKey(env.STORE, { principalID: holderID, name: scope, scope, canActAs: false, createdBy: holderID, expiresAt: null, limits: limits && { ...all, ...limits } }, NOW())).secret;
}

async function person(email: string): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], null, NOW());
  return { id: user.id, email, cookie: `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`, key: await keyFor(user.id, "write"), reader: await keyFor(user.id, "read") };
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

/** A REST call; a body that is not JSON is sent as the raw bytes it is. */
const rest = (secret: string, method: string, path: string, body?: string | Uint8Array<ArrayBuffer>) =>
  send(new Request(`${APP}${path}`, { method, headers: { authorization: `Bearer ${secret}`, "content-type": "application/octet-stream" }, body }));

const publish = async (owner: Person, args: Record<string, unknown> = {}): Promise<string> =>
  (
    await tool(owner.key, "publish_artifact", {
      title: "Sales",
      files: [
        { path: "index.html", content: PAGE },
        { path: "data/latest.json", content: FIRST }
      ],
      visibility: "org",
      ...args
    })
  ).id;

/** The link the viewer page frames the artifact through for `who`, pointed at `path` instead of the entry page. */
async function linkFor(artifactID: string, cookie: string, path: string): Promise<string> {
  const response = await send(new Request(`${APP}/a/${artifactID}`, { headers: { cookie } }));
  expect(response.status).toBe(200);
  const frame = (await response.text()).match(/<iframe class="frame" src="([^"]+)"/)?.[1].replace(/&amp;/g, "&") ?? "";
  expect(frame).toEndWith("/index.html");
  return `${frame.slice(0, -"index.html".length)}${path}`;
}

async function served(url: string): Promise<{ status: number; body: string; type: string | null; cache: string | null }> {
  const response = await send(new Request(url));
  return { status: response.status, body: await response.text(), type: response.headers.get("content-type"), cache: response.headers.get("cache-control") };
}

const write = (secret: string, artifactID: string, path: string, content: string, extra: Record<string, unknown> = {}) =>
  tool(secret, "write_data_file", { artifact_id: artifactID, path, content, ...extra });

async function events(): Promise<{ action: string; detail: Record<string, unknown> }[]> {
  const rows = await env.STORE.query<{ action: string; detail: string }>("SELECT action, detail FROM events WHERE action LIKE 'data.%' ORDER BY id");
  return rows.map((row) => ({ action: row.action, detail: JSON.parse(row.detail) as Record<string, unknown> }));
}

const dataBlobs = async (artifactID: string) => (await assertConfig(env).blobs.list(`artifacts/${artifactID}/data/`)).keys;

const DATA_COLUMNS = ["artifact_id", "path", "blob_key", "content_type", "bytes", "sha256", "version", "created_by", "created_at", "updated_by", "updated_at"];

/** Rows that stand for data files an artifact holds already, as its limits count them, with none of their bytes stored. */
async function fill(artifactID: string, by: string, files: number, bytes: number): Promise<void> {
  const now = NOW();
  const rows = Array.from({ length: files }, (_, i) => [artifactID, `data/filler-${i}.txt`, `artifacts/${artifactID}/data/filler-${i}`, "text/plain; charset=utf-8", i === 0 ? bytes : 0, "0".repeat(64), 1, by, now, by, now]);
  await env.STORE.batch(insertRows("artifact_data", DATA_COLUMNS, rows));
}

describe("an artifact's data files", () => {
  let ana: Person;
  let ben: Person;
  let id: string;

  beforeEach(async () => {
    ana = await person("ana@string.example");
    ben = await person("ben@string.example");
    id = await publish(ana);
  });

  test("an agent replaces data/latest.json and the same link shows the new data, with no new version", async () => {
    const link = await linkFor(id, ben.cookie, "data/latest.json");
    // Where a data file may come to sit, the version's own file is never kept by the browser either.
    expect(await served(link)).toEqual({ status: 200, body: FIRST, type: "application/json; charset=utf-8", cache: "no-store" });

    const written = await write(ana.key, id, "data/latest.json", JSON.stringify({ sales: 2 }));
    expect(written).toMatchObject({ artifact_id: id, created: true, file: { path: "data/latest.json", content_type: "application/json; charset=utf-8", bytes: 11, version: 1 } });
    expect(await served(link)).toEqual({ status: 200, body: JSON.stringify({ sales: 2 }), type: "application/json; charset=utf-8", cache: "no-store" });

    // A scheduled job sends the file itself over REST.
    const put = await rest(ana.key, "PUT", `/api/v1/artifacts/${id}/data-files/data/latest.json`, JSON.stringify({ sales: 3 }));
    expect(put.status).toBe(200);
    expect(((await put.json()) as any).file).toMatchObject({ version: 2, bytes: 11 });
    expect((await served(link)).body).toBe(JSON.stringify({ sales: 3 }));

    // A file the version does not have is served as well, and the page itself is still the one people reviewed.
    await write(ana.key, id, "data/regions.csv", "region,sales\nnorth,3\n");
    expect(await served(await linkFor(id, ben.cookie, "data/regions.csv"))).toMatchObject({ status: 200, body: "region,sales\nnorth,3\n", type: "text/csv; charset=utf-8" });
    expect(withoutStorage((await served(await linkFor(id, ben.cookie, "index.html"))).body)).toStartWith(PAGE);
    expect((await tool(ana.key, "list_versions", { artifact_id: id })).versions).toHaveLength(1);

    const listing = await tool(ben.key, "list_data_files", { artifact_id: id });
    expect(listing.files.map((file: { path: string; version: number }) => [file.path, file.version])).toEqual([
      ["data/latest.json", 2],
      ["data/regions.csv", 1]
    ]);
    expect(listing.usage).toEqual({ files: 2, bytes: 11 + 21, limits: DATA_LIMITS });

    // Replaced and deleted files leave no bytes behind, and deleting one shows the version's file again.
    expect(await dataBlobs(id)).toHaveLength(2);
    expect(await tool(ana.key, "delete_data_file", { artifact_id: id, path: "data/latest.json" })).toEqual({ artifact_id: id, path: "data/latest.json", deleted: true });
    expect((await served(link)).body).toBe(FIRST);
    expect(await dataBlobs(id)).toHaveLength(1);

    // Every change is an event with the file's size and digest, never its bytes.
    expect((await events()).map(({ action, detail }) => [action, detail.path, detail.version, detail.bytes])).toEqual([
      ["data.write", "data/latest.json", 1, 11],
      ["data.write", "data/latest.json", 2, 11],
      ["data.write", "data/regions.csv", 1, 21],
      ["data.delete", "data/latest.json", 2, undefined]
    ]);
    const recorded = await events();
    expect(recorded.filter((event) => event.action === "data.write").every((event) => /^[0-9a-f]{64}$/.test(String(event.detail.sha256)))).toBe(true);
    expect(JSON.stringify(recorded)).not.toContain("sales");
  });

  test("a write that names a version refuses to overwrite one made meanwhile", async () => {
    await write(ana.key, id, "data/latest.json", "{}", { expected_version: 0 });
    expect(await refusal(ana.key, "write_data_file", { artifact_id: id, path: "data/latest.json", content: "[]", expected_version: 0 })).toBe(
      "This data file is at version 1; list it again before writing"
    );
    expect((await write(ana.key, id, "data/latest.json", "[]", { expected_version: 1 })).file.version).toBe(2);
    expect((await rest(ana.key, "DELETE", `/api/v1/artifacts/${id}/data-files/data/latest.json?expected_version=1`)).status).toBe(409);
  });

  test("a version of a deleted file never matches the file written at its path after it", async () => {
    expect((await write(ana.key, id, "data/notes.json", "[1]")).file.version).toBe(1);
    await tool(ana.key, "delete_data_file", { artifact_id: id, path: "data/notes.json" });
    // Its version goes on from the deleted file's, so a write or delete that read version 1 is refused.
    expect((await write(ana.key, id, "data/notes.json", "[2]", { expected_version: 0 })).file.version).toBe(3);
    expect(await refusal(ana.key, "write_data_file", { artifact_id: id, path: "data/notes.json", content: "[3]", expected_version: 1 })).toBe(
      "This data file is at version 3; list it again before writing"
    );
    expect((await rest(ana.key, "DELETE", `/api/v1/artifacts/${id}/data-files/data/notes.json?expected_version=1`)).status).toBe(409);
    expect((await tool(ana.key, "list_data_files", { artifact_id: id })).files.map((file: { path: string; version: number }) => [file.path, file.version])).toEqual([
      ["data/notes.json", 3]
    ]);
  });

  test("a write that read the file before it was deleted and written again replaces the new file and frees its bytes", async () => {
    await write(ana.key, id, "data/notes.json", "[1]");
    const store = env.STORE;
    let meanwhile = true;
    // The next write reads the file, and before it saves, the file is deleted and written again.
    env.STORE = new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "first") return typeof value === "function" ? value.bind(target) : value;
        return async (sql: string, params?: Value[]) => {
          const row = await target.first(sql, params);
          if (meanwhile && sql.startsWith("SELECT version, bytes, blob_key")) {
            meanwhile = false;
            await tool(ana.key, "delete_data_file", { artifact_id: id, path: "data/notes.json" });
            await write(ana.key, id, "data/notes.json", "[22]");
          }
          return row;
        };
      }
    });
    expect((await write(ana.key, id, "data/notes.json", "[333]")).file).toMatchObject({ version: 4, bytes: 5 });
    expect(meanwhile).toBe(false);
    expect((await tool(ana.key, "list_data_files", { artifact_id: id })).usage).toMatchObject({ files: 1, bytes: 5 });
    expect(await dataBlobs(id)).toHaveLength(1);
  });

  test("holds data and never a page, a script or a style, under data/, within its limits", async () => {
    for (const path of ["data/page.html", "data/app.js", "data/style.css", "data/chart.svg", "data/feed.xml", "index.html", "assets/latest.json", "data"]) {
      expect(await refusal(ana.key, "write_data_file", { artifact_id: id, path, content: "x" })).toStartWith("A data file's path starts with data/");
    }
    expect(await refusal(ana.key, "write_data_file", { artifact_id: id, path: "data/../index.json", content: "x" })).toStartWith('Bad file path "data/../index.json"');
    const image = await write(ana.key, id, "data/chart.png", btoa("\x89PNG"), { encoding: "base64" });
    expect(image.file).toMatchObject({ content_type: "image/png", bytes: 4 });

    // A file over its own limit is refused before anything is stored.
    expect((await rest(ana.key, "PUT", `/api/v1/artifacts/${id}/data-files/data/big.txt`, new Uint8Array(MAX_DATA_FILE_BYTES + 1))).status).toBe(413);

    await fill(id, ana.id, MAX_DATA_FILES - 2, MAX_DATA_BYTES - 10);
    expect(await refusal(ana.key, "write_data_file", { artifact_id: id, path: "data/a.txt", content: "1234567" })).toBe(
      "This artifact's data files would pass their most, 10 MB in all; delete some first"
    );
    await write(ana.key, id, "data/a.txt", "12345");
    expect(await refusal(ana.key, "write_data_file", { artifact_id: id, path: "data/b.txt", content: "x" })).toBe(
      "This artifact holds its most data files, 50; delete some first"
    );
    // A replacement needs room only for what it adds.
    expect((await write(ana.key, id, "data/a.txt", "abcdef")).file.version).toBe(2);
    expect((await tool(ana.key, "list_data_files", { artifact_id: id })).usage).toMatchObject({ files: MAX_DATA_FILES, bytes: MAX_DATA_BYTES });
    // Nothing a refused or replaced write stored stays behind.
    expect(await dataBlobs(id)).toHaveLength(2);
  });

  test("needs the editor role, a key that writes and someone who may publish; a viewer only lists them", async () => {
    expect(await refusal(ben.key, "write_data_file", { artifact_id: id, path: "data/latest.json", content: "{}" })).toBe(
      "Changing the data files of this artifact needs the editor role, and you have viewer"
    );
    expect(await refusal(ana.reader, "write_data_file", { artifact_id: id, path: "data/latest.json", content: "{}" })).toStartWith("This API key is read-only");
    expect(await refusal(ana.key, "delete_data_file", { artifact_id: "art_missing", path: "data/latest.json" })).toBe(NO_SUCH_ARTIFACT);
    // MEMBERS_PUBLISH is off here, so an editor who may not host pages may not host their data either.
    const cy = await person("cy@example.com");
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: cy.email }, role: "editor" });
    expect(await refusal(cy.key, "write_data_file", { artifact_id: id, path: "data/latest.json", content: "{}" })).toBe(
      "Only the instance's admins and services publish or edit artifacts"
    );
    expect((await tool(ben.reader, "list_data_files", { artifact_id: id })).files).toEqual([]);
  });

  test("a key capped below the page's visibility, or whose publishes wait for review, writes none of its data", async () => {
    await write(ana.key, id, "data/latest.json", "{}");
    const capped = await keyFor(ana.id, "write", { max_visibility: "private" });
    expect(await refusal(capped, "write_data_file", { artifact_id: id, path: "data/latest.json", content: "[]" })).toStartWith("This API key is capped at private visibility");
    const reviewed = await keyFor(ana.id, "write", { review: ["publish"] });
    expect(await refusal(reviewed, "write_data_file", { artifact_id: id, path: "data/latest.json", content: "[]" })).toBe(WAITS_FOR_REVIEW);
    // Deleting one only brings back the version's file, which needs no review.
    expect((await tool(reviewed, "delete_data_file", { artifact_id: id, path: "data/latest.json" })).deleted).toBe(true);
  });

  test("a download link serves the version's files as its manifest lists them, and an MCP Apps view shows the data file", async () => {
    await write(ana.key, id, "data/latest.json", JSON.stringify({ sales: 2 }));
    const download = await tool(ana.key, "download_artifact", { artifact_id: id });
    const listed = download.files.find((file: { path: string }) => file.path === "data/latest.json");
    const bytes = new Uint8Array(await (await send(new Request(`${download.url}data/latest.json`))).arrayBuffer());
    expect({ bytes: bytes.length, sha256: await sha256Hex(bytes) }).toEqual({ bytes: listed.bytes, sha256: listed.sha256 });
    // A page view that reads as the key, as an MCP Apps host shows it, reads the data file as the page's viewers do.
    const view = ((await callTool(ana.key, "read_artifact", { artifact_id: id })) as ToolResult & { _meta: { view_url: string } })._meta.view_url;
    expect(view).toEndWith("/index.html");
    expect((await served(`${view.slice(0, -"index.html".length)}data/latest.json`)).body).toBe(JSON.stringify({ sales: 2 }));
  });

  test("the content host checks every request for a data file as it does the page's own files", async () => {
    await write(ana.key, id, "data/latest.json", "{}");
    const link = await linkFor(id, ben.cookie, "data/latest.json");
    expect((await served(link)).body).toBe("{}");
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "private" });
    expect((await served(link)).status).toBe(404);
  });

  test("leaves with the artifact when it is purged", async () => {
    await write(ana.key, id, "data/latest.json", "{}");
    await tool(ana.key, "delete_artifact", { artifact_id: id });
    expect(await refusal(ana.key, "list_data_files", { artifact_id: id })).toStartWith("This artifact was deleted on");
    await tool(ana.key, "purge_artifact", { artifact_id: id });
    await runJobs(assertConfig(env), new Date());
    expect(await env.STORE.query("SELECT path FROM artifact_data")).toEqual([]);
    expect(await dataBlobs(id)).toEqual([]);
  });

  test("the purge job removes the rows a purge by code from before data files left", async () => {
    await write(ana.key, id, "data/latest.json", "{}");
    await tool(ana.key, "delete_artifact", { artifact_id: id });
    // During a rollback, an older worker purges the artifact: its blobs go and the purge is recorded, but not these rows.
    await assertConfig(env).blobs.delete(await dataBlobs(id));
    await env.STORE.run("UPDATE artifacts SET purged_at = ? WHERE id = ?", [NOW(), id]);
    await runJobs(assertConfig(env), new Date());
    expect(await env.STORE.query("SELECT path FROM artifact_data")).toEqual([]);
  });
});

describe("a key limited to one artifact", () => {
  test("writes that artifact's data files and reaches nothing else", async () => {
    const ana = await person("ana@string.example");
    const mine = await publish(ana);
    const other = await publish(ana, { title: "Costs" });
    const job = await keyFor(ana.id, "write", { artifacts: [mine] });

    expect((await write(job, mine, "data/latest.json", "{}")).file.version).toBe(1);
    expect(await refusal(job, "write_data_file", { artifact_id: other, path: "data/latest.json", content: "{}" })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(job, "list_data_files", { artifact_id: other })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(job, "read_artifact", { artifact_id: other })).toBe(NO_SUCH_ARTIFACT);
    expect((await tool(job, "list_artifacts", {})).artifacts.map((artifact: { id: string }) => artifact.id)).toEqual([mine]);
    expect((await tool(job, "list_projects", {})).projects).toEqual([]);
    expect(await refusal(job, "list_webhooks", {})).toBe("This API key reaches only the artifacts it is limited to (whoami lists them)");
    expect(await refusal(job, "publish_artifact", { title: "New", html: "x" })).toBe(
      "This API key reaches only the artifacts it is limited to, so it publishes no new ones (whoami lists them)"
    );
    expect((await rest(job, "PUT", `/api/v1/artifacts/${other}/data-files/data/latest.json`, "{}")).status).toBe(404);
    expect((await tool(job, "whoami", {})).restrictions).toMatchObject({ artifacts: [mine] });
  });

  test("create_key makes one, for artifacts its maker can open and only as its maker", async () => {
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const mine = await publish(ana);
    const hidden = await publish(ben, { visibility: "private" });
    const maker = await keyFor(ana.id, "write", { tools: ["create_key", "write_data_file", "list_data_files"] });

    const made = await tool(maker, "create_key", { name: "Nightly sales", scope: "write", tools: ["write_data_file"], artifacts: [mine] });
    expect(made.key.restrictions).toMatchObject({ tools: ["write_data_file"], artifacts: [mine] });
    expect((await write(made.secret, mine, "data/latest.json", "{}")).created).toBe(true);
    expect(await refusal(made.secret, "list_data_files", { artifact_id: mine })).toStartWith("This API key may not call list_data_files");

    expect(await refusal(maker, "create_key", { name: "Peek", scope: "write", artifacts: [hidden] })).toBe(NO_SUCH_ARTIFACT);
    // An empty list is refused rather than read as no limit, which would reach everything its maker can.
    expect(await refusal(maker, "create_key", { name: "Everything", scope: "write", artifacts: [] })).toContain("artifacts");
    expect((await tool(ana.key, "list_keys", {})).keys.map((key: { name: string }) => key.name)).not.toContain("Everything");
    const agent = await tool(ana.key, "create_agent", { name: "Nightly", agent_type: "claude" });
    expect(await refusal(maker, "create_key", { name: "Agent's", scope: "write", artifacts: [mine], agent_id: agent.id })).toBe(
      "artifacts limits only a key that acts as you; an agent's roles are its limit"
    );
  });
});

describe("the TypeScript SDK", () => {
  test("reaches the data file routes with data/latest.json, its slashes kept and its bytes as they are, and the tools over MCP", async () => {
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const id = await publish(ana);
    const fetch = ((input: string | URL | Request, init?: RequestInit) => send(new Request(input, init))) as typeof globalThis.fetch;
    const rest = new ArtifactsClient({ baseURL: APP, apiKey: ana.key, fetch });
    expect((await rest.writeDataFile(id, "data/latest.json", '{"sales":5}', { expected_version: 0 })).file).toMatchObject({ path: "data/latest.json", version: 1 });
    expect((await served(await linkFor(id, ben.cookie, "data/latest.json"))).body).toBe('{"sales":5}');

    const mcp = new ArtifactsClient({ baseURL: APP, apiKey: ana.key, transport: "mcp", fetch });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff]);
    expect((await mcp.writeDataFile(id, "data/chart.png", png)).created).toBe(true);
    expect(new Uint8Array(await (await send(new Request(await linkFor(id, ben.cookie, "data/chart.png")))).arrayBuffer())).toEqual(png);

    expect((await rest.listDataFiles(id)).files.map((file) => [file.path, file.bytes])).toEqual([
      ["data/chart.png", 5],
      ["data/latest.json", 11]
    ]);
    expect((await rest.deleteDataFile(id, "data/latest.json", { expected_version: 1 })).deleted).toBe(true);
    expect((await served(await linkFor(id, ben.cookie, "data/latest.json"))).body).toBe(FIRST);
  });
});

describe("before migration 0038", () => {
  test("the data file tools wait for it and pages serve their version's files as before", async () => {
    env = buildEnv({}, "0038_data_files.sql");
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const id = await publish(ana);
    expect(await refusal(ana.key, "write_data_file", { artifact_id: id, path: "data/latest.json", content: "{}" })).toBe(DATA_FILES_NOT_ENABLED);
    expect(await refusal(ana.key, "list_data_files", { artifact_id: id })).toBe(DATA_FILES_NOT_ENABLED);
    const link = await linkFor(id, ben.cookie, "data/latest.json");
    expect(await served(link)).toMatchObject({ status: 200, body: FIRST, cache: "private, max-age=3600" });

    await applyMigrationTo(env.STORE, "0038_data_files.sql");
    await write(ana.key, id, "data/latest.json", "{}");
    expect(await served(link)).toMatchObject({ status: 200, body: "{}", cache: "no-store" });
  });
});
