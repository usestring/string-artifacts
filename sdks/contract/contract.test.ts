// One suite for every SDK. It starts scripts/preview_server.ts behind a proxy that checks each request and reply
// against openapi.yaml, then runs the same tests through each SDK's driver. CONTRACT_SDKS picks the SDKs (default
// ts,go,rust); Go and Rust need their toolchains. sdks/contract/README.md has the driver protocol.
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadSpec } from "../spec";
import { Proxy } from "./proxy";

const ARTIFACTS = join(import.meta.dir, "..", "..");
const SDKS = join(ARTIFACTS, "sdks");
const scratch = mkdtempSync(join(tmpdir(), "artifacts-contract-"));

type DriverSpec = { build?: { command: string[]; cwd: string }; command: string[]; cwd: string };

const DRIVERS: Record<string, DriverSpec> = {
  ts: { command: ["bun", "contract/driver.ts"], cwd: join(SDKS, "ts") },
  go: {
    build: { command: ["go", "build", "-o", join(scratch, "go-driver"), "./internal/contractdriver"], cwd: join(SDKS, "go") },
    command: [join(scratch, "go-driver")],
    cwd: join(SDKS, "go")
  },
  rust: {
    build: { command: ["cargo", "build", "--quiet", "--example", "contract_driver"], cwd: join(SDKS, "rust") },
    command: [join(SDKS, "rust", "target", "debug", "examples", "contract_driver")],
    cwd: join(SDKS, "rust")
  }
};

setDefaultTimeout(60_000);

const SELECTED = (process.env.CONTRACT_SDKS ?? "ts,go,rust").split(",").map((name) => name.trim()).filter(Boolean);

type ClientConfig = {
  base_url?: string;
  api_key?: string;
  access_token?: string;
  transport?: "rest" | "mcp";
  act_as?: { email: string };
  oauth?: { client_id: string; refresh_token: string };
  max_retries?: number;
  limits?: { files?: number; bytes?: number };
};
type Refusal = { kind: string; status: number; message: string; current_version: number | null; client_side: boolean };
type Reply = { id: number; ok: boolean; result?: any; error?: Refusal };

/** Calls `onLine` with each line `stream` sends, to its end. */
async function eachLine(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffered += decoder.decode(value, { stream: true });
    let end: number;
    while ((end = buffered.indexOf("\n")) >= 0) {
      onLine(buffered.slice(0, end));
      buffered = buffered.slice(end + 1);
    }
  }
}

/** A driver process, which answers one request at a time. */
class Driver {
  private readonly process: ReturnType<typeof Bun.spawn<"pipe", "pipe", "inherit">>;
  private readonly waiting = new Map<number, (reply: Reply) => void>();
  private nextID = 1;

  constructor(spec: DriverSpec) {
    this.process = Bun.spawn(spec.command, { cwd: spec.cwd, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    void this.read();
  }

  private async read(): Promise<void> {
    await eachLine(this.process.stdout, (line) => {
      const reply = JSON.parse(line) as Reply;
      this.waiting.get(reply.id)?.(reply);
      this.waiting.delete(reply.id);
    });
  }

  call(client: ClientConfig, op: string, args: Record<string, unknown> = {}): Promise<Reply> {
    const id = this.nextID++;
    const reply = new Promise<Reply>((resolve) => this.waiting.set(id, resolve));
    this.process.stdin.write(`${JSON.stringify({ id, client, op, args })}\n`);
    this.process.stdin.flush();
    return reply;
  }

  stop(): void {
    this.process.stdin.end();
    this.process.kill();
  }
}

let proxy: Proxy;
let preview: ReturnType<typeof Bun.spawn>;
let keys: { admin: string; helpdesk: string; agent: string; reports: string };
let people: { admin: string; teammate: string; customer: string };
let oauth: { client_id: string; access_token: string; expired: Record<string, { access_token: string; refresh_token: string }> };
const drivers = new Map<string, Driver>();

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

async function startPreview(): Promise<string> {
  const port = await freePort();
  const keysFile = join(scratch, "keys.json");
  const env = { ...process.env, PORT: String(port), PREVIEW_KEYS: keysFile, KEY_WRITES_PER_MINUTE: "100000", KEY_READS_PER_MINUTE: "100000" };
  preview = Bun.spawn(["bun", "scripts/preview_server.ts"], { cwd: ARTIFACTS, env, stdout: "pipe", stderr: "inherit" });
  // The preview logs to stdout for as long as it runs, so the stream is read to its end, not left full.
  await new Promise<void>((ready, failed) => {
    eachLine(preview.stdout as ReadableStream<Uint8Array>, (line) => line.startsWith("preview: ") && ready()).then(() => failed(new Error("the preview server exited")), failed);
  });
  ({ keys, people, oauth } = await Bun.file(keysFile).json());
  return `http://localhost:${port}`;
}

beforeAll(async () => {
  for (const name of SELECTED) {
    const build = DRIVERS[name]?.build;
    if (!DRIVERS[name]) throw new Error(`CONTRACT_SDKS names ${name}; the SDKs are ${Object.keys(DRIVERS).join(", ")}`);
    if (!build) continue;
    const made = Bun.spawnSync(build.command, { cwd: build.cwd, stdout: "inherit", stderr: "inherit" });
    if (made.exitCode !== 0) throw new Error(`building the ${name} driver failed`);
  }
  proxy = new Proxy(await loadSpec(), await startPreview());
  for (const name of SELECTED) drivers.set(name, new Driver(DRIVERS[name]));
}, 900_000);

afterAll(() => {
  for (const driver of drivers.values()) driver.stop();
  proxy?.stop();
  preview?.kill();
  rmSync(scratch, { recursive: true, force: true });
});

afterEach(() => {
  const problems = [...proxy.problems];
  proxy.reset();
  expect(problems, "every request and reply matches openapi.yaml").toEqual([]);
});

const unique = () => Math.random().toString(36).slice(2, 10);

describe.each(SELECTED)("the %s SDK", (name) => {
  const driver = () => drivers.get(name) as Driver;
  const as = (key: keyof typeof keys, extra: ClientConfig = {}): ClientConfig => ({ base_url: proxy.url, api_key: keys[key], ...extra });

  async function ok(client: ClientConfig, op: string, args: Record<string, unknown> = {}): Promise<any> {
    const reply = await driver().call(client, op, args);
    if (!reply.ok) throw new Error(`${name} ${op}: ${JSON.stringify(reply.error)}`);
    return reply.result;
  }

  async function refused(client: ClientConfig, op: string, args: Record<string, unknown> = {}): Promise<Refusal> {
    const reply = await driver().call(client, op, args);
    if (reply.ok) throw new Error(`${name} ${op} succeeded: ${JSON.stringify(reply.result).slice(0, 300)}`);
    return reply.error as Refusal;
  }

  const page = (title: string, html = "<h1>one</h1>", extra: Record<string, unknown> = {}) => ({ request: { title, html, ...extra } });

  test("whoami names the key's account, and a delegated key's person", async () => {
    expect(await ok(as("admin"), "whoami")).toMatchObject({ email: people.admin, kind: "user", scope: "write", acting_through: null });
    const helpdesk = await ok(as("helpdesk", { act_as: { email: people.teammate } }), "whoami");
    expect(helpdesk).toMatchObject({ email: people.teammate, acting_through: "helpdesk" });
    const agent = await ok(as("agent"), "whoami");
    expect(agent.kind).toBe("agent");
    expect(agent.restrictions.tools).toContain("publish_artifact");
  });

  test("publishes, reads back and versions, and refuses a stale expected_version with the current one", async () => {
    const title = `${name} page ${unique()}`;
    const created = await ok(as("admin"), "publish", page(title));
    expect(created).toMatchObject({ title, version: 1, visibility: "private", warnings: [] });
    const read = await ok(as("admin"), "read", { artifact_id: created.id });
    expect(read.file).toMatchObject({ path: "index.html", encoding: "utf8", content: "<h1>one</h1>" });
    expect(read.untrusted).toBe(true);
    expect(Buffer.from(read.data_base64, "base64").toString()).toBe("<h1>one</h1>");
    const next = await ok(as("admin"), "publish_version", { artifact_id: created.id, request: { html: "<h1>two</h1>", expected_version: 1, message: "two" } });
    expect(next.version).toBe(2);
    const stale = await refused(as("admin"), "publish_version", { artifact_id: created.id, request: { html: "x", expected_version: 1 } });
    expect(stale).toMatchObject({ kind: "version_conflict", status: 409, current_version: 2, client_side: false });
    const { versions } = await ok(as("admin"), "list_versions", { artifact_id: created.id });
    expect(versions.map((version: { version: number }) => version.version)).toEqual([2, 1]);
    expect((await ok(as("admin"), "read", { artifact_id: created.id, params: { version: 1 } })).file.content).toBe("<h1>one</h1>");
  });

  test("publishes a directory, binary files byte for byte and dot files left out", async () => {
    const directory = join(scratch, `${name}-site-${unique()}`);
    mkdirSync(join(directory, "assets"), { recursive: true });
    const csv = new Uint8Array([239, 187, 191, 97, 44, 98, 10]);
    writeFileSync(join(directory, "data.csv"), csv);
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 255, 128]);
    writeFileSync(join(directory, "index.html"), '<img src="assets/logo.png">');
    writeFileSync(join(directory, "assets", "logo.png"), png);
    writeFileSync(join(directory, ".env"), "SECRET=1");
    const created = await ok(as("admin"), "publish_path", { path: directory, request: { title: `${name} site ${unique()}` } });
    const read = await ok(as("admin"), "read", { artifact_id: created.id, params: { path: "assets/logo.png" } });
    expect(read.files.map((file: { path: string }) => file.path).sort()).toEqual(["assets/logo.png", "data.csv", "index.html"]);
    expect(read.file.encoding).toBe("base64");
    expect(new Uint8Array(Buffer.from(read.data_base64, "base64"))).toEqual(png);
    const text = await ok(as("admin"), "read", { artifact_id: created.id, params: { path: "data.csv" } });
    expect(text.file.bytes).toBe(csv.byteLength);
  });

  test("checks limits before sending, and types the server's own 413", async () => {
    const files = (count: number) => [{ path: "index.html", content: "<p>i</p>" }, ...Array.from({ length: count - 1 }, (_, at) => ({ path: `f${at}.txt`, content: "x" }))];
    const tooMany = await refused(as("admin", { limits: { files: 2 } }), "publish", { request: { title: "T", files: files(3) } });
    expect(tooMany).toMatchObject({ kind: "too_large", client_side: true });
    const badPath = await refused(as("admin"), "publish", { request: { title: "T", files: [{ path: "../index.html", content: "x" }] } });
    expect(badPath).toMatchObject({ kind: "bad_request", client_side: true });
    const noEntry = await refused(as("admin"), "publish", { request: { title: "T", files: [{ path: "page.html", content: "x" }] } });
    expect(noEntry).toMatchObject({ kind: "bad_request", client_side: true });
    expect(proxy.seen).toEqual([]);
    const server = await refused(as("admin", { limits: { files: 1000 } }), "publish", { request: { title: "T", files: files(501) } });
    expect(server).toMatchObject({ kind: "too_large", status: 413, client_side: false });
  });

  test("lists a page at a time and walks every page", async () => {
    const tag = `${name}-list-${unique()}`;
    for (const at of [1, 2, 3]) await ok(as("admin"), "publish", page(`${tag} ${at}`));
    const first = await ok(as("admin"), "list", { params: { query: tag, limit: 2, scope: "mine" } });
    expect(first.artifacts).toHaveLength(2);
    expect(typeof first.next_cursor).toBe("string");
    const all = await ok(as("admin"), "list_all", { params: { query: tag, limit: 2 } });
    expect(all.ids).toHaveLength(3);
  });

  test("lists the most viewed first, each with its views where the caller may read them", async () => {
    const tag = `${name}-viewed-${unique()}`;
    await ok(as("admin"), "publish", page(`${tag} 1`));
    const listed = await ok(as("admin"), "list", { params: { query: tag, sort: "views", scope: "mine" } });
    expect(listed.artifacts.map((artifact: { analytics?: unknown }) => artifact.analytics)).toEqual([{ days: 30, views: 0, unique_viewers: 0 }]);
  });

  test("types not found and forbidden, over REST and MCP alike", async () => {
    for (const transport of ["rest", "mcp"] as const) {
      expect(await refused(as("admin", { transport }), "read", { artifact_id: "art_missing" })).toMatchObject({ kind: "not_found", status: 404 });
      const created = await ok(as("admin", { transport }), "publish", page(`${name} ${transport} ${unique()}`));
      const forbidden = await refused(as("agent", { transport }), "update_settings", { artifact_id: created.id, request: { title: "Mine now" } });
      expect(forbidden).toMatchObject({ kind: "forbidden", status: 403 });
      const stale = await refused(as("admin", { transport }), "publish_version", { artifact_id: created.id, request: { html: "x", expected_version: 7 } });
      expect(stale).toMatchObject({ kind: "version_conflict", status: 409, current_version: 1 });
      const read = await ok(as("admin", { transport }), "read", { artifact_id: created.id });
      expect(read.file.content).toBe("<h1>one</h1>");
    }
  });

  test("changes settings and share links: expiry, password, revoke and reissue", async () => {
    const created = await ok(as("admin"), "publish", page(`${name} links ${unique()}`));
    const shared = await ok(as("admin"), "update_settings", { artifact_id: created.id, request: { visibility: "public", description: "For the partner" } });
    expect(shared).toMatchObject({ visibility: "public", description: "For the partner" });
    expect(shared.public_url).toContain("/s/");
    const { links } = await ok(as("admin"), "list_links", { artifact_id: created.id });
    expect(links).toHaveLength(1);
    expect(await refused(as("admin"), "create_link", { artifact_id: created.id, request: {} })).toMatchObject({ kind: "conflict", status: 409 });
    const guarded = await ok(as("admin"), "update_link", { artifact_id: created.id, link_id: links[0].id, request: { password: "partner-pass", expires_at: "2030-01-01T00:00:00Z" } });
    expect(guarded).toMatchObject({ password: true, expires_at: "2030-01-01T00:00:00.000Z", state: "live" });
    expect(await ok(as("admin"), "update_link", { artifact_id: created.id, link_id: links[0].id, request: { password: "" } })).toMatchObject({ password: false });
    const revoked = await ok(as("admin"), "revoke_link", { artifact_id: created.id, link_id: links[0].id, request: { reissue: true } });
    expect(revoked.revoked.state).toBe("revoked");
    expect(revoked.reissued).toMatchObject({ state: "live", expires_at: "2030-01-01T00:00:00.000Z" });
    const cleared = await ok(as("admin"), "update_settings", { artifact_id: created.id, request: { description: "" } });
    expect(cleared.description).toBe("");
  });

  test("gives a recipient a single-use link with a generated password, then renames, lifts and reissues it", async () => {
    const created = await ok(as("admin"), "publish", page(`${name} recipient ${unique()}`));
    await ok(as("admin"), "update_settings", { artifact_id: created.id, request: { visibility: "public" } });
    const made = await ok(as("admin"), "create_link", { artifact_id: created.id, request: { label: "Reviewer", max_uses: 1, generate_password: true } });
    expect(made).toMatchObject({ label: "Reviewer", max_uses: 1, uses: 0, password: true, state: "live", public_mode: "link" });
    expect(made.generated_password).toMatch(/^[0-9a-z]{4}(-[0-9a-z]{4}){3}$/);
    const lifted = await ok(as("admin"), "update_link", { artifact_id: created.id, link_id: made.id, request: { label: "Second reviewer", max_uses: 0 } });
    expect(lifted).toMatchObject({ label: "Second reviewer", max_uses: null, password: true });
    expect(lifted.generated_password).toBeUndefined();
    const { reissued } = await ok(as("admin"), "revoke_link", { artifact_id: created.id, link_id: made.id, request: { reissue: true } });
    expect(reissued).toMatchObject({ label: "Second reviewer", max_uses: null, password: true, state: "live" });
  });

  test("embeds a public page on the sites it lists, and turns embedding off with an empty list", async () => {
    const created = await ok(as("admin"), "publish", page(`${name} embed ${unique()}`));
    const { embed } = await ok(as("admin"), "update_settings", { artifact_id: created.id, request: { visibility: "public", embed_sites: ["https://docs.example.com"] } });
    expect(embed.sites).toEqual(["https://docs.example.com"]);
    expect(embed.url).toEndWith(`/embed/${created.id}`);
    expect(embed.snippet).toContain(`src="${embed.url}"`);
    const off = await ok(as("admin"), "update_settings", { artifact_id: created.id, request: { embed_sites: [] } });
    expect(off.embed).toBeNull();
  });

  test("shares with a person, lists who it is shared with, and stops sharing", async () => {
    const created = await ok(as("admin"), "publish", page(`${name} share ${unique()}`));
    const resource = { type: "artifact", id: created.id };
    const grant = await ok(as("admin"), "share", { resource, request: { principal: { email: people.teammate }, role: "viewer", expires_at: "2030-01-01T00:00:00Z" } });
    expect(grant).toMatchObject({ role: "viewer", principal: { email: people.teammate } });
    expect((await ok(as("admin"), "list_grants", { resource })).grants.map((each: { id: string }) => each.id)).toEqual([grant.id]);
    expect(await ok(as("admin"), "unshare", { resource, principal: { email: people.teammate } })).toMatchObject({ revoked: true });
    expect((await ok(as("admin"), "list_grants", { resource })).grants).toEqual([]);
  });

  test("deletes to the trash, restores, and purges", async () => {
    const created = await ok(as("admin"), "publish", page(`${name} trash ${unique()}`));
    const deleted = await ok(as("admin"), "delete", { artifact_id: created.id });
    expect(deleted).toMatchObject({ id: created.id, deleted: true });
    expect(typeof deleted.purge_after).toBe("string");
    expect(await refused(as("admin"), "read", { artifact_id: created.id })).toMatchObject({ kind: "gone", status: 410 });
    expect(await ok(as("admin"), "restore", { artifact_id: created.id })).toMatchObject({ id: created.id, version: 1 });
    expect((await ok(as("admin"), "read", { artifact_id: created.id })).id).toBe(created.id);
    expect(await ok(as("admin"), "purge", { artifact_id: created.id })).toMatchObject({ deleted: true });
    expect((await refused(as("admin"), "read", { artifact_id: created.id })).kind).toMatch(/^(gone|not_found)$/);
  });

  test("retries a read after a 503 and a publish after a 429, and never repeats a publish after a 503", async () => {
    const busy = { status: 503, body: { error: { message: "Busy" } } };
    proxy.fail(busy);
    await ok(as("admin"), "whoami");
    expect(proxy.seen.map((each) => each.faulted)).toEqual([true, false]);

    const title = `${name} retried ${unique()}`;
    proxy.reset();
    proxy.fail({ status: 429, body: { error: { message: "Slow down" } }, headers: { "retry-after": "0" } });
    await ok(as("admin"), "publish", page(title));
    expect(proxy.seen.map((each) => each.faulted)).toEqual([true, false]);
    expect((await ok(as("admin"), "list", { params: { query: title } })).artifacts).toHaveLength(1);

    proxy.reset();
    proxy.fail(busy);
    expect(await refused(as("admin"), "publish", page(`${name} not repeated`))).toMatchObject({ kind: "server", status: 503 });
    expect(proxy.seen).toHaveLength(1);

    proxy.reset();
    proxy.fail(busy, busy);
    expect(await refused(as("admin", { max_retries: 1 }), "whoami")).toMatchObject({ kind: "server", status: 503 });
    expect(proxy.seen).toHaveLength(2);
  });

  test("calls MCP with an OAuth access token, as the person who connected it", async () => {
    const token = { base_url: proxy.url, access_token: oauth.access_token };
    expect(await ok(token, "whoami")).toMatchObject({ email: people.admin, kind: "user", scope: "write" });
    const created = await ok(token, "publish", page(`${name} oauth ${unique()}`));
    expect((await ok(token, "read", { artifact_id: created.id })).file.content).toBe("<h1>one</h1>");
    expect(proxy.seen.every((each) => each.path === "/mcp")).toBe(true);
  });

  test("renews an expired access token from its refresh token, then calls again", async () => {
    const pair = oauth.expired[name];
    const client = { base_url: proxy.url, access_token: pair.access_token, oauth: { client_id: oauth.client_id, refresh_token: pair.refresh_token } };
    expect(await ok(client, "whoami")).toMatchObject({ email: people.admin });
    expect(proxy.seen.map((each) => `${each.method} ${each.path}`)).toEqual(["POST /mcp", "POST /oauth/token", "POST /mcp"]);
  });

  test("refuses act-as and REST for an OAuth token before sending anything", async () => {
    const token = { base_url: proxy.url, access_token: "oat_contract" };
    expect(await refused({ ...token, act_as: { email: people.teammate } }, "whoami")).toMatchObject({ kind: "bad_request", client_side: true });
    expect(await refused({ ...token, transport: "rest" }, "whoami")).toMatchObject({ kind: "bad_request", client_side: true });
    expect(proxy.seen).toEqual([]);
    expect(await refused(token, "whoami")).toMatchObject({ kind: "unauthorized", status: 401 });
  });
});
