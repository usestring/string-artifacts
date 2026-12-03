import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig } from "./config";
import { createSession, mintKey, recordSignIn } from "./identity";
import { runJobs } from "./jobs";
import { migrate } from "./migrate";
import { MAX_ERRORS_PER_ARTIFACT, purgeOldPageErrors, recordPageError, type PageError } from "./page_errors";
import { PostgresStore } from "./store/postgres";
import { statement, type Statement, type Store } from "./store/store";
import { APP, applyMigrationTo, buildEnv, CONTENT, FakeContext, postgresSchema } from "./testing/fakes";
import { DAY_MS } from "./time";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
// WHY: views are written after the response, so a test reads them once the request's deferred work is done.
async function send(request: Request): Promise<Response> {
  const response = await worker.fetch(request, env, ctx);
  await ctx.settle();
  return response;
}
const NOW = () => new Date().toISOString();

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
/** Where PAGE opens: the content host adds its scripts after this. */
const OPENING = "<!doctype html>\n<html><head>";
const PAGE = `${OPENING}<title>Q4</title>\n<script>drawChart()</script>\n</head><body><h1>Q4</h1></body></html>`;
const REPORTER = /<script data-string-artifacts="errors">([\s\S]*?)<\/script>/;
const BEACON = '<script data-string-artifacts="beacon">';

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };
type Listed = { artifact_id: string; errors: PageError[]; untrusted: boolean };

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, email, cookie, key: secret };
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

/** A tool call that has to succeed. */
async function tool(secret: string, name: string, args: Record<string, unknown>): Promise<any> {
  const result = await callTool(secret, name, args);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

const rest = (secret: string, path: string) => send(new Request(`${APP}${path}`, { headers: { authorization: `Bearer ${secret}` } }));

const publish = async (owner: Person, html = PAGE, visibility = "org"): Promise<string> => (await tool(owner.key, "publish_artifact", { title: "Q4", html, visibility })).id;

/** A browser opening a page: a user agent, and a session when signed in. */
function open(url: string, options: { cookie?: string; agent?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  const headers: Record<string, string> = { "user-agent": options.agent ?? CHROME, ...options.headers };
  if (options.cookie) headers.cookie = options.cookie;
  return send(new Request(url.startsWith("http") ? url : `${APP}${url}`, { headers }));
}

/** The frame the viewer page hands the browser. */
async function frameOf(path: string, options: Parameters<typeof open>[1] = {}): Promise<string> {
  const response = await open(path, options);
  expect(response.status).toBe(200);
  const frame = (await response.text()).match(/<iframe class="frame" src="([^"]+)"/)?.[1].replace(/&amp;/g, "&");
  if (!frame) throw new Error(`${path} has no frame`);
  return frame;
}

const tokenOf = (frame: string) => frame.slice(`${CONTENT}/t/`.length).split("/")[0];

/** What a browser's sendBeacon of one report sends. */
const report = (token: string, body: unknown, headers: Record<string, string> = {}) =>
  send(
    new Request(`${CONTENT}/__errors/${token}`, {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body)
    })
  );

/**
 * `store` with each query held back a turn of the event loop, as a database across a network holds it, so calls made at
 * once interleave; each batch it runs goes into `batches`.
 */
function overNetwork(store: Store, batches: unknown[] = []): Store {
  return new Proxy(store, {
    get(target, name) {
      const value = Reflect.get(target, name);
      if (typeof value !== "function") return value;
      if (!["run", "first", "query", "batch"].includes(String(name))) return value.bind(target);
      return async (...args: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (name === "batch") batches.push(args[0]);
        return value.apply(target, args);
      };
    }
  });
}

const messages = (listed: Listed) => listed.errors.map((error) => error.message).sort();
const stored = async () => (await env.STORE.query<{ message: string }>("SELECT message FROM page_errors")).map((row) => row.message).sort();

/** A form field on the page, by its tag and its `type` as the browser gives it. */
type Field = { tag: string; type: string; value: string };

/**
 * The reporter, run against the little of a browser it uses, on a page with `fields`; each sendBeacon is kept as the POST
 * a browser would send.
 */
function runReporter(script: string, fields: Field[] = []) {
  const listeners: Record<string, ((event: unknown) => void)[]> = {};
  const sent: { url: string; body: string }[] = [];
  class ErrorEvent {
    constructor(
      readonly message: string,
      readonly filename: string,
      readonly lineno: number,
      readonly colno: number
    ) {}
  }
  class Element {
    constructor(
      readonly tagName: string,
      readonly src: string
    ) {}
  }
  new Function("addEventListener", "navigator", "ErrorEvent", "Element", "document", script)(
    (type: string, listener: (event: unknown) => void) => (listeners[type] ??= []).push(listener),
    { sendBeacon: (url: string, body: string) => sent.push({ url, body }) > 0 },
    ErrorEvent,
    Element,
    { querySelectorAll: (selector: string) => fields.filter((field) => selector.split(/,\s*/).includes(field.tag)) }
  );
  const fire = (type: string, event: unknown) => listeners[type]?.forEach((listener) => listener(event));
  return {
    sent,
    throws: (message: string, filename: string, line: number, column: number) => fire("error", new ErrorEvent(message, filename, line, column)),
    failsToLoad: (tagName: string, src: string) => fire("error", { target: new Element(tagName, src) }),
    rejects: (reason: unknown) => fire("unhandledrejection", { reason })
  };
}

describe("the error reporter", () => {
  test("a viewed page reports each error once a load and ten at most, and its owner reads them over MCP without the viewer's token", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publish(ana);
    const frame = await frameOf(`/a/${id}`, { cookie: ben.cookie });
    const token = tokenOf(frame);
    const html = await (await open(frame)).text();
    const script = html.match(REPORTER);
    if (!script) throw new Error("no reporter in the page");
    // Where the page opens, before its own scripts, which may throw as they load; nothing added there moves a line.
    expect(html.indexOf(script[0])).toBe(OPENING.length);
    const lines = html.split("\n");
    expect(lines[2]).toBe("<script>drawChart()</script>");
    const added = lines[1].length - PAGE.split("\n")[1].length;

    const own = `${CONTENT}/t/${token}/`;
    const page = runReporter(script[1]);
    page.throws(`Uncaught ReferenceError: drawChart is not defined (${own}index.html)`, `${own}index.html`, 3, 9);
    page.throws(`Uncaught ReferenceError: drawChart is not defined (${own}index.html)`, `${own}index.html`, 3, 9);
    // On the opening's line a column also counts what the content host added there, which comes out again.
    page.throws("Uncaught SyntaxError: Unexpected token '<'", own, 2, "<html><head>".length + added + 8);
    page.throws("Uncaught TypeError: rows.map is not a function", `${own}js/chart%20v2.js?v=3`, 12, 5);
    page.failsToLoad("IMG", `${own}missing.png`);
    page.failsToLoad("SCRIPT", "https://cdn.example.com/lib.js?key=abc#top");
    page.rejects(new TypeError("Failed to fetch"));
    page.rejects(`no data at /t/${token}/data.json`);
    expect(page.sent).toHaveLength(7);
    for (let more = 0; more < 5; more++) page.rejects(`more ${more}`);
    expect(page.sent).toHaveLength(10);
    expect(new Set(page.sent.map((sent) => sent.url.split("?")[0]))).toEqual(new Set([`${CONTENT}/__errors/${token}`]));
    for (const { url, body } of page.sent.slice(0, 7)) expect((await send(new Request(url, { method: "POST", body }))).status).toBe(204);

    // Another view throws the same: without its own token it is the same error, counted again.
    const again = tokenOf(await frameOf(`/a/${id}`, { cookie: ben.cookie }));
    expect(again).not.toBe(token);
    const repeat = `Uncaught ReferenceError: drawChart is not defined (${CONTENT}/t/${again}/index.html)`;
    expect((await report(again, { kind: "error", message: repeat, source: `${CONTENT}/t/${again}/index.html`, line: 3, column: 9 })).status).toBe(204);

    const listed: Listed = await tool(ana.key, "list_page_errors", { artifact_id: id });
    expect(listed.untrusted).toBe(true);
    for (const secret of [token, again, ben.id]) expect(JSON.stringify(listed)).not.toContain(secret);
    expect(listed.errors.map(({ first_at, last_at, ...error }) => error).sort((a, b) => (a.message < b.message ? -1 : 1))).toEqual([
      { version: 1, kind: "resource", message: "Failed to load img", source: "missing.png", line: null, column: null, count: 1 },
      { version: 1, kind: "resource", message: "Failed to load script", source: "https://cdn.example.com", line: null, column: null, count: 1 },
      { version: 1, kind: "unhandledrejection", message: "TypeError: Failed to fetch", source: null, line: null, column: null, count: 1 },
      { version: 1, kind: "error", message: "Uncaught ReferenceError: drawChart is not defined (index.html)", source: "index.html", line: 3, column: 9, count: 2 },
      { version: 1, kind: "error", message: "Uncaught SyntaxError: Unexpected token '<'", source: "index.html", line: 2, column: "<html><head>".length + 8, count: 1 },
      { version: 1, kind: "error", message: "Uncaught TypeError: rows.map is not a function", source: "js/chart v2.js", line: 12, column: 5, count: 1 },
      { version: 1, kind: "unhandledrejection", message: "no data at /t/…/data.json", source: null, line: null, column: null, count: 1 }
    ]);
  });

  test("keeps out what names a viewer: what they typed in the page, an email address and another host's path", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publish(ana);
    const frame = await frameOf(`/a/${id}`, { cookie: ben.cookie });
    const token = tokenOf(frame);
    const own = `${CONTENT}/t/${token}/`;
    const page = runReporter((await (await open(frame)).text()).match(REPORTER)?.[1] ?? "", [
      { tag: "textarea", type: "textarea", value: "my private note" },
      // One value inside another: the longer goes whole, before the shorter could leave part of it.
      { tag: "input", type: "text", value: "lima" },
      { tag: "input", type: "text", value: "benlima" },
      { tag: "select", type: "select-one", value: "Lisbon office" },
      { tag: "input", type: "text", value: "Zoë" },
      // The page's own values, and one too short to take out of words.
      { tag: "input", type: "checkbox", value: "remember" },
      { tag: "input", type: "text", value: "ok" }
    ]);
    page.throws(`Uncaught SyntaxError: Unexpected token 'm', "my private note" is not valid JSON`, `${own}index.html`, 3, 9);
    page.failsToLoad("IMG", `${own}avatars/benlima.png`);
    page.rejects("no desk in Lisbon office for Zoë");
    page.rejects(new Error("remember this: ok"));
    page.rejects("no profile for ben.lima@example.com at https://api.example.com/people/ben.lima?full=1");
    page.rejects("cannot read file:///home/ben/notes.txt");
    page.failsToLoad("IMG", "https://images.example.com/people/ben.lima/photo.jpg");
    expect(page.sent).toHaveLength(7);
    for (const { url, body } of page.sent) expect((await send(new Request(url, { method: "POST", body }))).status).toBe(204);
    // A report the reporter did not write loses the same.
    const forged = { kind: "error", message: "Invalid email ben.lima@example.com from https://%zz/ben", source: `${own}people/ben.lima@example.com.json`, line: 1, column: 1 };
    expect((await report(token, forged)).status).toBe(204);

    const listed: Listed = await tool(ana.key, "list_page_errors", { artifact_id: id });
    for (const viewer of ["private note", "lima", "Lisbon", "Zoë", "/people", "/home"]) expect(JSON.stringify(listed)).not.toContain(viewer);
    expect(listed.errors.map(({ kind, message, source }) => [kind, message, source]).sort()).toEqual([
      ["error", "Invalid email … from …", "people/…"],
      ["error", `Uncaught SyntaxError: Unexpected token 'm', "…" is not valid JSON`, "index.html"],
      ["resource", "Failed to load img", "avatars/….png"],
      ["resource", "Failed to load img", "https://images.example.com"],
      ["unhandledrejection", "Error: remember this: ok", null],
      ["unhandledrejection", "cannot read …", null],
      ["unhandledrejection", "no desk in … for …", null],
      ["unhandledrejection", "no profile for … at https://api.example.com", null]
    ]);
  });
});

describe("list_page_errors", () => {
  test("its editors and admins read the errors, with a read-only key too, of one version or all; a viewer may not, nor anyone outside", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const cy = await person("cy@string.example", "team");
    const bea = await person("bea@example.com", null);
    const id = await publish(ana);
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: ben.email }, role: "editor" });
    expect((await report(tokenOf(await frameOf(`/a/${id}`, { cookie: cy.cookie })), { kind: "error", message: "first" })).status).toBe(204);
    await tool(ana.key, "publish_artifact", { artifact_id: id, html: PAGE.replace("Q4", "Q4, revised") });
    const second = tokenOf(await frameOf(`/a/${id}`, { cookie: cy.cookie }));
    for (const message of ["first", "second"]) expect((await report(second, { kind: "error", message })).status).toBe(204);

    // The same error in another version is that version's own.
    expect(messages(await tool(ben.key, "list_page_errors", { artifact_id: id }))).toEqual(["first", "first", "second"]);
    expect(messages(await tool(ana.key, "list_page_errors", { artifact_id: id, version: 2 }))).toEqual(["first", "second"]);
    const { secret: readOnly } = await mintKey(env.STORE, { principalID: ana.id, name: "read", scope: "read", canActAs: false, createdBy: ana.id, expiresAt: null }, NOW());
    const firstVersion = await rest(readOnly, `/api/v1/artifacts/${id}/errors?version=1`);
    expect(firstVersion.status).toBe(200);
    expect(messages(await firstVersion.json())).toEqual(["first"]);

    expect((await callTool(cy.key, "list_page_errors", { artifact_id: id })).isError).toBe(true);
    expect((await rest(cy.key, `/api/v1/artifacts/${id}/errors`)).status).toBe(403);
    expect((await rest(bea.key, `/api/v1/artifacts/${id}/errors`)).status).toBe(404);
  });
});

describe("what records nothing", () => {
  test("a view nothing records, Do Not Track or Global Privacy Control, and a page that opts out get no reporter, and their reports are not kept", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publish(ana, PAGE, "public");
    const preview = await frameOf(`/a/${id}`, { agent: "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)" });
    expect(await (await open(preview)).text()).not.toMatch(REPORTER);
    expect((await report(tokenOf(preview), { kind: "error", message: "from a preview" })).status).toBe(404);

    const frame = await frameOf(`/a/${id}`, { cookie: ben.cookie });
    for (const headers of [{ "sec-gpc": "1" }, { dnt: "1" }] as Record<string, string>[]) {
      expect(await (await open(frame, { headers })).text()).not.toMatch(REPORTER);
      expect((await report(tokenOf(frame), { kind: "error", message: "not to be kept" }, headers)).status).toBe(204);
    }

    const quiet = await publish(ana, `<!doctype html><html><head><meta name="string-artifacts" content="no-errors"></head><body>quiet</body></html>`);
    const quietPage = await (await open(await frameOf(`/a/${quiet}`, { cookie: ben.cookie }))).text();
    expect(quietPage).not.toMatch(REPORTER);
    expect(quietPage).toContain(BEACON);
    expect(await stored()).toEqual([]);
  });

  test("a malformed, oversized, wrong-method or forged report changes nothing, nor one after the viewer lost the page", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publish(ana);
    const token = tokenOf(await frameOf(`/a/${id}`, { cookie: ben.cookie }));
    expect((await report(token, "not json")).status).toBe(400);
    expect((await report(token, { kind: "warning", message: "x" })).status).toBe(400);
    expect((await report(token, { kind: "error", message: "x".repeat(9_000) })).status).toBe(400);
    expect((await send(new Request(`${CONTENT}/__errors/${token}`))).status).toBe(405);
    const forged = token.replace(/\.vw_[\w-]{22}\./, ".vw_AAAAAAAAAAAAAAAAAAAAAA.");
    expect(forged).not.toBe(token);
    expect((await report(forged, { kind: "error", message: "forged" })).status).toBe(404);
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "private" });
    expect((await report(token, { kind: "error", message: "after the page went private" })).status).toBe(404);
    expect(await stored()).toEqual([]);
  });
});

describe("how much is kept", () => {
  test("an artifact keeps 100 distinct errors at most, and one it has keeps counting", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publish(ana);
    const at = NOW();
    await env.STORE.batch(
      Array.from({ length: MAX_ERRORS_PER_ARTIFACT - 1 }, (_, index) =>
        statement("INSERT INTO page_errors (artifact_id, fingerprint, version, kind, message, count, first_at, last_at) VALUES (?, ?, 1, 'error', ?, 1, ?, ?)", [id, `seeded${index}`, `seeded ${index}`, at, at])
      )
    );
    const token = tokenOf(await frameOf(`/a/${id}`, { cookie: ben.cookie }));
    for (const message of ["the hundredth", "one too many", "the hundredth"]) expect((await report(token, { kind: "error", message })).status).toBe(204);
    expect(await env.STORE.query("SELECT message, count FROM page_errors WHERE artifact_id = ? AND message NOT LIKE 'seeded%'", [id])).toEqual([{ message: "the hundredth", count: 2 }]);
  });

  test("views adding new errors at once at 99 take the last place between them, and each report of one kept counts", async () => {
    const ana = await person("ana@string.example", "team");
    const id = await publish(ana);
    const at = NOW();
    await env.STORE.batch(
      Array.from({ length: MAX_ERRORS_PER_ARTIFACT - 2 }, (_, index) =>
        statement("INSERT INTO page_errors (artifact_id, fingerprint, version, kind, message, count, first_at, last_at) VALUES (?, ?, 1, 'error', ?, 1, ?, ?)", [id, `seeded${index}`, `seeded ${index}`, at, at])
      )
    );
    const batches: unknown[] = [];
    const config = { ...assertConfig(env), store: overNetwork(env.STORE, batches) };
    const view = { artifactID: id, version: 1, token: "unused", at: null };
    const record = (message: string) => recordPageError(config, view, { kind: "error", message, source: null, line: null, column: null });
    await record("known");
    await Promise.all(["new one", "new two", "known", "new one"].map(record));
    const held = await env.STORE.query<{ message: string; count: number }>("SELECT message, count FROM page_errors WHERE artifact_id = ? AND message NOT LIKE 'seeded%'", [id]);
    expect(held).toHaveLength(2);
    expect(held).toContainEqual({ message: "known", count: 2 });
    // Whichever got in, both views that reported it are counted.
    const added = held.find((row) => row.message !== "known");
    expect(added?.count).toBe(added?.message === "new one" ? 2 : 1);
    // An error it has counts up alone, without the batch that takes the artifact's row.
    batches.length = 0;
    await record("known");
    expect(batches).toEqual([]);
  });

  test.if(process.env.STORE === "postgres")("on Postgres a view adding a new error at 99 waits for another adding one, so the cap holds", async () => {
    const schema = postgresSchema();
    const first = await schema.store;
    await migrate(first);
    env = buildEnv({ STORE: first });
    const second = PostgresStore.open(schema.url, { schema: schema.name, max: 1, fetchTypes: false });
    const gate = PostgresStore.open(schema.url, { schema: schema.name, max: 1, fetchTypes: false });
    const views: Promise<unknown>[] = [];
    try {
      const id = await publish(await person("ana@string.example", "team"));
      const at = NOW();
      await first.batch(
        Array.from({ length: MAX_ERRORS_PER_ARTIFACT - 1 }, (_, index) =>
          statement("INSERT INTO page_errors (artifact_id, fingerprint, version, kind, message, count, first_at, last_at) VALUES (?, ?, 1, 'error', ?, 1, ?, ?)", [id, `seeded${index}`, `seeded ${index}`, at, at])
        )
      );
      // The first view's batch adds the hundredth error, then stays open behind the gate, however slow the runner.
      const holding = new Proxy(first, {
        get(target, name) {
          const value = Reflect.get(target, name);
          if (name === "batch") return (statements: Statement[]) => target.batch([...statements, statement("SELECT pg_advisory_xact_lock_shared(4243)")]);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
      const config = assertConfig(env);
      const view = { artifactID: id, version: 1, token: "unused", at: null };
      // Each wait below also ends once its view settles, so a view that throws fails the test instead of hanging it.
      const record = (store: Store, message: string) => {
        let settled = false;
        views.push(recordPageError({ ...config, store }, view, { kind: "error", message, source: null, line: null, column: null }).finally(() => (settled = true)));
        return () => settled;
      };
      await gate.run("SELECT pg_advisory_lock(4243)");
      const firstSettled = record(holding, "the first view's");
      while (!firstSettled() && !(await gate.first("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 4243 AND NOT granted")));
      // The second view's waits on the artifact's row until the first commits; without that wait it adds its error now.
      const [{ pid }] = await second.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const secondSettled = record(second, "the second view's");
      while (!secondSettled() && !(await gate.first("SELECT 1 FROM pg_stat_activity WHERE pid = ? AND wait_event_type = 'Lock'", [pid])));
      await gate.run("SELECT pg_advisory_unlock(4243)");
      await Promise.all(views);
      const held = await gate.query<{ message: string }>("SELECT message FROM page_errors WHERE artifact_id = ? AND message NOT LIKE 'seeded%'", [id]);
      expect(held.map((row) => row.message)).toEqual(["the first view's"]);
      expect(Number((await gate.first<{ n: number }>("SELECT COUNT(*) AS n FROM page_errors WHERE artifact_id = ?", [id]))?.n)).toBe(MAX_ERRORS_PER_ARTIFACT);
    } finally {
      await gate.run("SELECT pg_advisory_unlock_all()");
      await Promise.allSettled(views);
      await Promise.all([second.close(), gate.close()]);
    }
  });

  test("within the hour the errors of an artifact purged by a worker from before 0037 go, but not while a purge is under way", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const [live, purged, purging] = [await publish(ana), await publish(ana), await publish(ana)];
    for (const id of [live, purged, purging]) expect((await report(tokenOf(await frameOf(`/a/${id}`, { cookie: ben.cookie })), { kind: "error", message: id })).status).toBe(204);
    // What that worker's purge leaves: the artifact marked purged, its errors where they were.
    const at = NOW();
    const purge = "UPDATE artifacts SET deleted_at = ?, purge_after = ?, purged_at = ? WHERE id = ?";
    await env.STORE.batch([statement(purge, [at, at, at, purged]), statement(purge, [at, at, `claiming:${at}:${crypto.randomUUID()}`, purging])]);
    const hour = new Date();
    hour.setUTCMinutes(0);
    expect(await purgeOldPageErrors(assertConfig(env), new Date(hour.getTime() + 60_000))).toEqual({ deleted: 0 });
    expect(await stored()).toEqual([live, purged, purging].sort());
    expect(await purgeOldPageErrors(assertConfig(env), hour)).toEqual({ deleted: 1 });
    expect(await stored()).toEqual([live, purging].sort());
  });

  test("an error goes 30 days after it was last reported, and a purged page's errors go with it", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const kept = await publish(ana);
    const purged = await publish(ana);
    const token = tokenOf(await frameOf(`/a/${kept}`, { cookie: ben.cookie }));
    for (const message of ["31 days old", "29 days old"]) expect((await report(token, { kind: "error", message })).status).toBe(204);
    expect((await report(tokenOf(await frameOf(`/a/${purged}`, { cookie: ben.cookie })), { kind: "error", message: "on the purged page" })).status).toBe(204);
    for (const days of [31, 29]) await env.STORE.run("UPDATE page_errors SET last_at = ? WHERE message = ?", [new Date(Date.now() - days * DAY_MS).toISOString(), `${days} days old`]);

    await tool(ana.key, "purge_artifact", { artifact_id: purged });
    const jobs = await runJobs(assertConfig(env), new Date());
    expect(jobs["purge-trash"]).toMatchObject({ purged: 1 });
    expect(jobs["purge-page-errors"]).toEqual({ deleted: 1 });
    expect(await stored()).toEqual(["29 days old"]);
  });
});

describe("before migration 0037", () => {
  test("pages get no reporter, reports and list_page_errors are refused and the purge skips, until it is applied", async () => {
    env = buildEnv({}, "0037_page_errors.sql");
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publish(ana);
    const frame = await frameOf(`/a/${id}`, { cookie: ben.cookie });
    const html = await (await open(frame)).text();
    expect(html).not.toMatch(REPORTER);
    expect(html).toContain(BEACON);
    expect((await report(tokenOf(frame), { kind: "error", message: "too early" })).status).toBe(404);
    expect((await callTool(ana.key, "list_page_errors", { artifact_id: id })).isError).toBe(true);
    expect((await rest(ana.key, `/api/v1/artifacts/${id}/errors`)).status).toBe(503);
    expect((await runJobs(assertConfig(env), new Date()))["purge-page-errors"]).toHaveProperty("skipped");

    await applyMigrationTo(env.STORE, "0037_page_errors.sql");
    expect(await (await open(frame)).text()).toMatch(REPORTER);
    expect((await report(tokenOf(frame), { kind: "error", message: "once applied" })).status).toBe(204);
    expect(messages(await tool(ana.key, "list_page_errors", { artifact_id: id }))).toEqual(["once applied"]);
  });
});
