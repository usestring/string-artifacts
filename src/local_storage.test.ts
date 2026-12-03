import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createContext, runInContext, runInNewContext } from "node:vm";

import { SESSION_COOKIE } from "./auth";
import { buildBrowserScripts } from "./browser/build";
import { createSession, mintKey, recordSignIn } from "./identity";
import STORAGE_SCRIPT from "./storage_script";
import { APP, applyMigrationTo, buildEnv, FakeContext, type TestEnv } from "./testing/fakes";
import worker from "./worker";

let env: TestEnv;
let ctx: FakeContext;
let viewerScript = "";
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();
const PAGE = "<!doctype html><html lang='en'><head><title>Counter</title></head><body><p>Count</p></body></html>";
const OPENED = "<!doctype html><html lang='en'><head>";

type Person = { id: string; cookie: string; key: string };

beforeAll(async () => {
  viewerScript = (await buildBrowserScripts()).get("public/ui/viewer.js") ?? "";
});

let quiet: ReturnType<typeof spyOn>;
beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
  quiet = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => quiet.mockRestore());

async function person(email: string): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], null, NOW());
  const key = await mintKey(env.STORE, { principalID: user.id, name: "write", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, cookie: `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`, key: key.secret };
}

async function callTool(secret: string, name: string, args: Record<string, unknown>) {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  return ((await response.json()) as { result: { isError?: boolean; structuredContent?: any; content: { text: string }[] } }).result;
}

async function tool(secret: string, name: string, args: Record<string, unknown>): Promise<any> {
  const result = await callTool(secret, name, args);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

const publish = async (owner: Person, args: Record<string, unknown> = {}): Promise<string> =>
  (await tool(owner.key, "publish_artifact", { title: "Counter", html: PAGE, visibility: "org", ...args })).id;
const setState = (owner: Person, id: string, state: Record<string, unknown>) => tool(owner.key, "update_artifact_settings", { artifact_id: id, state });

const unescape = (value: string) => value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** The viewer page's frame as `who` gets it: the page's address, and the bridge viewer.js carries its calls through. */
async function viewerOf(id: string, who: Person): Promise<{ frame: string; full: string; bridge: { endpoint: string; key: string } | null }> {
  const html = await (await send(new Request(`${APP}/a/${id}`, { headers: { cookie: who.cookie } }))).text();
  const bridge = html.match(/<iframe class="frame"[^>]* data-state="([^"]+)" data-state-key="([^"]+)"/);
  return {
    frame: unescape(html.match(/<iframe class="frame" src="([^"]+)"/)?.[1] ?? ""),
    full: unescape(html.match(/<a class="button icon" href="([^"]+)"[^>]*aria-label="Open full page"/)?.[1] ?? ""),
    bridge: bridge ? { endpoint: bridge[1], key: bridge[2] } : null
  };
}

type Served = { text: string; cacheControl: string | null; dataset: Record<string, string> | null };

/** A page from the content host, and what its storage script carries; null for a page with none. */
async function served(url: string): Promise<Served> {
  const response = await send(new Request(url));
  expect(response.status).toBe(200);
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await response.arrayBuffer());
  const tag = text.match(/<script data-string-artifacts="storage"([^>]*)>/);
  const dataset = tag ? Object.fromEntries([...tag[1].matchAll(/ data-([a-z]+)="([^"]*)"/g)].map(([, name, value]) => [name, unescape(value)])) : null;
  return { text, cacheControl: response.headers.get("cache-control"), dataset };
}

const snapshotOf = (page: Served) => JSON.parse(page.dataset?.snapshot ?? "null") as { items: [string, string][]; writable: boolean } | null;

/**
 * The page's frame as a browser runs it: the storage script first, in a window whose own storage throws as a sandboxed
 * page's does, under viewer.js carrying its saved-state calls with `who`'s session. Timers run when the test says.
 */
function openFrame(page: Served, who: Person | null, bridge: { endpoint: string; key: string } | null) {
  const timers: { run: () => void; delay: number; cleared: boolean }[] = [];
  const listeners = new Map<string, (() => void)[]>();
  const listen = (type: string, listener: () => void) => listeners.set(type, [...(listeners.get(type) ?? []), listener]);
  const requests: Promise<Response>[] = [];
  const warnings: string[] = [];
  const events: { key: string | null; oldValue: string | null; newValue: string | null; storageArea: unknown }[] = [];
  const frame: Record<string, any> = {
    document: { currentScript: { dataset: page.dataset ?? {}, remove: () => {} }, addEventListener: listen, visibilityState: "visible" },
    addEventListener: listen,
    setTimeout: (run: () => void, delay = 0) => timers.push({ run, delay, cleared: false }),
    clearTimeout: (id: number | undefined) => {
      if (id !== undefined && timers[id - 1]) timers[id - 1].cleared = true;
    },
    console: { warn: (text: string) => warnings.push(text) },
    crypto,
    MessageChannel,
    TextEncoder,
    btoa,
    Storage: class Storage {},
    StorageEvent: class StorageEvent {
      constructor(
        readonly type: string,
        init: Record<string, unknown>
      ) {
        Object.assign(this, init);
      }
    },
    location: { href: "https://artifacts-content.test/t/token/index.html" },
    dispatchEvent: (event: (typeof events)[number]) => events.push(event)
  };
  frame.window = frame;
  for (const name of ["localStorage", "sessionStorage"]) {
    Object.defineProperty(frame, name, {
      configurable: true,
      get: () => {
        throw new DOMException("The document is sandboxed and lacks the 'allow-same-origin' flag", "SecurityError");
      }
    });
  }
  let older = false;
  frame.parent = frame;
  if (who && bridge) {
    let receive: (event: unknown) => void = () => {};
    const element = { contentWindow: frame, src: "", dataset: { state: bridge.endpoint, stateKey: bridge.key } };
    const fetch = (url: string, init: RequestInit) => {
      const request =
        older && JSON.parse(String(init.body)).op === "changes"
          ? Promise.resolve(Response.json({ error: { message: "op must be one of info, list, get, set, add, delete" } }, { status: 400 }))
          : send(new Request(`${APP}${url}`, { ...init, headers: { ...(init.headers as Record<string, string>), origin: APP, cookie: who.cookie } }));
      requests.push(request);
      return request;
    };
    runInNewContext(viewerScript, {
      document: { querySelector: (selector: string) => (selector === "iframe.frame" ? element : null), querySelectorAll: () => [], getElementById: () => null },
      window: { addEventListener: (type: string, handler: typeof receive) => type === "message" && (receive = handler) },
      fetch,
      URL
    });
    frame.parent = { postMessage: (data: unknown, _: string, ports: unknown[]) => receive({ data, ports, source: frame, origin: "null" }) };
  }
  createContext(frame);
  runInContext(STORAGE_SCRIPT, frame);
  const answered = async () => {
    await Promise.all(requests.splice(0));
    // WHY: the viewer page answers on a MessagePort, whose messages arrive on a later turn of the event loop.
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
  };
  const shown = (visibility: "hidden" | "visible") => {
    frame.document.visibilityState = visibility;
    for (const listener of listeners.get("visibilitychange") ?? []) listener();
  };
  return {
    run: (code: string) => runInContext(code, frame),
    warnings,
    events,
    /** Runs the waiting saves, never a call's 30-second timeout, and waits for the server to take what they sent. */
    async settle() {
      for (const timer of timers.filter((timer) => !timer.cleared && timer.delay < 30_000)) {
        timer.cleared = true;
        timer.run();
      }
      await answered();
    },
    /** The viewer looking at another tab and back: what still waits is posted at once and answered, and no poll runs meanwhile. */
    async hide() {
      shown("hidden");
      await answered();
      shown("visible");
    },
    /** Whether this page's calls reach a server from before the `changes` call, as some do while a deploy rolls out or back. */
    olderServer(on: boolean) {
      older = on;
    },
    /** The page going away, as a reload does: what is still waiting is posted at once. */
    async leave() {
      for (const listener of listeners.get("pagehide") ?? []) listener();
      await Promise.all(requests.splice(0));
    }
  };
}

describe("a page's localStorage", () => {
  let ana: Person;
  let ben: Person;
  let id: string;

  beforeEach(async () => {
    ana = await person("ana@string.example");
    ben = await person("ben@string.example");
    id = await publish(ana);
  });

  test("keeps each signed-in viewer's own data across reloads through the viewer page, and nobody else's", async () => {
    await setState(ana, id, { read: "editors", write: "editors" });
    const view = await viewerOf(id, ben);
    const first = await served(view.frame);
    // The script runs before anything of the page's, and the doctype still opens it.
    expect(first.text.startsWith(`${OPENED}<script data-string-artifacts="storage" data-app="${APP}"`)).toBe(true);
    expect(first.cacheControl).toBe("no-store");
    expect(first.dataset?.scope).toBe("private");
    expect(snapshotOf(first)).toMatchObject({ items: [], writable: true });

    const long = "k".repeat(200);
    const page = openFrame(first, ben, view.bridge);
    page.run(`localStorage.setItem("count", "1"); localStorage.theme = "dark"; localStorage["ключ"] = "значение"; localStorage.setItem(${JSON.stringify(long)}, "long")`);
    expect(page.run(`[localStorage.length, localStorage.getItem("count"), localStorage instanceof Storage]`)).toEqual([4, "1", true]);
    await page.settle();
    page.run(`localStorage.removeItem("theme"); localStorage.setItem("count", "2")`);
    await page.leave();

    const reloaded = await viewerOf(id, ben);
    const again = await served(reloaded.frame);
    expect(Object.fromEntries(snapshotOf(again)?.items ?? [])).toEqual({ count: "2", ключ: "значение", [long]: "long" });
    const next = openFrame(again, ben, reloaded.bridge);
    expect(next.run(`[localStorage.getItem("count"), localStorage.theme, localStorage.getItem("ключ"), Object.keys(localStorage).length]`)).toEqual(["2", undefined, "значение", 3]);

    // Ben's localStorage is his own area: Ana, its owner, starts from nothing, and agents read his through his key only.
    const anas = await served((await viewerOf(id, ana)).frame);
    expect(snapshotOf(anas)?.items).toEqual([]);
    const listing = await tool(ben.key, "list_state", { artifact_id: id, scope: "private", collection: "localStorage" });
    expect(listing.documents.map((document: { data: unknown }) => document.data)).toContainEqual({ key: "count", value: "2" });
    expect((await tool(ana.key, "list_state", { artifact_id: id, scope: "private", collection: "localStorage" })).documents).toEqual([]);
  });

  test("shared localStorage follows the shared rules: viewers start from what editors saved and cannot save over it", async () => {
    await setState(ana, id, { read: "viewers", write: "editors", local_storage: "shared" });
    const anaView = await viewerOf(id, ana);
    const owner = openFrame(await served(anaView.frame), ana, anaView.bridge);
    owner.run(`localStorage.setItem("notice", "Lunch at noon")`);
    await owner.settle();

    const benView = await viewerOf(id, ben);
    const bens = await served(benView.frame);
    expect(bens.dataset?.scope).toBe("shared");
    expect(snapshotOf(bens)).toMatchObject({ items: [["notice", "Lunch at noon"]], writable: false });
    const viewer = openFrame(bens, ben, benView.bridge);
    viewer.run(`localStorage.setItem("notice", "Lunch is cancelled")`);
    await viewer.leave();
    expect(viewer.run(`localStorage.getItem("notice")`)).toBe("Lunch is cancelled");
    expect(viewer.warnings).toHaveLength(1);
    expect(snapshotOf(await served((await viewerOf(id, ana)).frame))?.items).toEqual([["notice", "Lunch at noon"]]);
  });

  test("works while the page is open wherever saved state is out of reach, and a key's files stay as published", async () => {
    const files = [
      { path: "index.html", content: PAGE },
      { path: "plain.html", content: "<p>No doctype</p>" },
      { path: "quoted.html", content: `﻿<!-- note --><!DOCTYPE html>\n<html data-note="a > b"><head data-x='>'><meta charset="utf-8">` }
    ];
    const multi = await publish(ana, { html: undefined, files });
    const view = await viewerOf(multi, ben);
    expect(view.bridge).toBeNull();
    const full = await served(view.full);
    expect(full.dataset).toEqual({});
    expect(full.cacheControl).toBe("private, max-age=3600");
    expect(full.text.startsWith(`${OPENED}<script data-string-artifacts="storage">`)).toBe(true);
    expect((await served(view.frame.replace("/index.html", "/plain.html"))).text.startsWith('<script data-string-artifacts="storage">')).toBe(true);
    const quoted = await served(view.frame.replace("/index.html", "/quoted.html"));
    expect(quoted.text.startsWith(`﻿<!-- note --><!DOCTYPE html>\n<html data-note="a > b"><head data-x='>'><script data-string-artifacts="storage">`)).toBe(true);

    const page = openFrame(full, null, null);
    page.run(`localStorage.setItem("count", "1"); sessionStorage.step = "two"`);
    expect(page.run(`[localStorage.getItem("count"), sessionStorage.getItem("step"), JSON.stringify(localStorage)]`)).toEqual(["1", "two", '{"count":"1"}']);

    const download = await tool(ana.key, "download_artifact", { artifact_id: multi });
    for (const file of files) {
      const bytes = new Uint8Array(await (await send(new Request(`${download.url}${file.path}`))).arrayBuffer());
      expect(bytes).toEqual(new TextEncoder().encode(file.content));
    }
  });
});

/** One call as viewer.js sends it for the page in `who`'s frame. */
async function bridged(who: Person, id: string, body: Record<string, unknown>): Promise<any> {
  const response = await send(
    new Request(`${APP}/a/${id}/state`, { method: "POST", headers: { "content-type": "application/json", origin: APP, cookie: who.cookie }, body: JSON.stringify(body) })
  );
  expect(response.status).toBe(200);
  return response.json();
}

describe("changes reaching an open page", () => {
  let ana: Person;
  let ben: Person;
  let id: string;

  beforeEach(async () => {
    ana = await person("ana@string.example");
    ben = await person("ben@string.example");
    id = await publish(ana);
    await setState(ana, id, { read: "viewers", write: "viewers" });
  });

  test("a poll tells a viewer what anyone saves in what they may read, each viewer's own area only to them", async () => {
    const { cursor } = await bridged(ben, id, { op: "changes" });
    await bridged(ana, id, { op: "set", collection: "notes", id: "plan", data: { text: "Tacos" } });
    await bridged(ana, id, { op: "set", scope: "private", collection: "notes", id: "diary", data: { text: "mine" } });
    await tool(ana.key, "write_state", { artifact_id: id, collection: "notes", doc_id: "agenda", data: { text: "from an agent" } });
    await bridged(ben, id, { op: "set", scope: "private", collection: "notes", id: "todo", data: { text: "his" } });

    const seen = await bridged(ben, id, { op: "changes", cursor });
    expect(seen.changes.map((change: any) => [change.scope, change.id, change.document?.data.text, change.document?.mine])).toEqual([
      ["shared", "plan", "Tacos", false],
      ["shared", "agenda", "from an agent", false],
      ["private", "todo", "his", true]
    ]);
    // Changes this recent come again on the next poll, in case one with a lower id is still to commit; deleted ones come as null.
    expect(seen.cursor).toBe(cursor);
    await bridged(ana, id, { op: "delete", collection: "notes", id: "plan" });
    const again = await bridged(ben, id, { op: "changes", cursor: seen.cursor, collection: "notes" });
    expect(again.changes.find((change: any) => change.id === "plan")).toMatchObject({ scope: "shared", document: null });
    expect(again.changes.some((change: any) => change.id === "diary")).toBe(false);

    // Once the rules shut a viewer out of the shared collections, their poll carries only their own area.
    await setState(ana, id, { read: "editors" });
    const own = await bridged(ben, id, { op: "changes", cursor });
    expect(own.changes.map((change: any) => change.id)).toEqual(["todo"]);
  });

  test("another viewer's localStorage write reaches an open page as a storage event, once", async () => {
    await setState(ana, id, { local_storage: "shared" });
    const benView = await viewerOf(id, ben);
    const viewer = openFrame(await served(benView.frame), ben, benView.bridge);
    expect(viewer.run(`localStorage.getItem("notice")`)).toBeNull();

    const anaView = await viewerOf(id, ana);
    const owner = openFrame(await served(anaView.frame), ana, anaView.bridge);
    owner.run(`localStorage.setItem("notice", "Lunch at noon")`);
    await owner.settle();

    await viewer.settle();
    await viewer.settle();
    expect(viewer.events.map(({ key, oldValue, newValue }) => [key, oldValue, newValue])).toEqual([["notice", null, "Lunch at noon"]]);
    expect(viewer.run(`[localStorage.getItem("notice"), localStorage === ${"window"}.localStorage]`)).toEqual(["Lunch at noon", true]);
    expect(viewer.events[0].storageArea).toBe(viewer.run("localStorage"));
    // The writer's own page hears nothing of its own write.
    await owner.settle();
    await owner.settle();
    expect(owner.events).toEqual([]);
  });

  test("a document deleted and written again between two polls reaches an open page, though its version starts at 1 again", async () => {
    await setState(ana, id, { local_storage: "shared" });
    const benView = await viewerOf(id, ben);
    const viewer = openFrame(await served(benView.frame), ben, benView.bridge);
    viewer.run(`localStorage.getItem("notice")`);
    const anaView = await viewerOf(id, ana);
    const owner = openFrame(await served(anaView.frame), ana, anaView.bridge);
    owner.run(`localStorage.setItem("notice", "Lunch at noon")`);
    await owner.settle();
    await viewer.settle();

    owner.run(`localStorage.removeItem("notice")`);
    await owner.settle();
    owner.run(`localStorage.setItem("notice", "Lunch at one")`);
    await owner.settle();
    await viewer.settle();
    await viewer.settle();
    expect(viewer.events.map(({ key, oldValue, newValue }) => [key, oldValue, newValue])).toEqual([
      ["notice", null, "Lunch at noon"],
      ["notice", "Lunch at noon", "Lunch at one"]
    ]);
  });

  test("an item too large to save stays in the tab that set it, while the viewer's other tab loses the saved copy", async () => {
    const view = await viewerOf(id, ben);
    const writer = openFrame(await served(view.frame), ben, view.bridge);
    writer.run(`localStorage.setItem("draft", "short")`);
    await writer.hide();
    const otherView = await viewerOf(id, ben);
    const other = openFrame(await served(otherView.frame), ben, otherView.bridge);
    expect(other.run(`localStorage.getItem("draft")`)).toBe("short");

    writer.run(`localStorage.setItem("draft", "x".repeat(17 * 1024))`);
    await writer.hide();
    await writer.settle();
    await other.settle();
    expect(writer.run(`localStorage.getItem("draft")?.length`)).toBe(17 * 1024);
    expect(writer.events).toEqual([]);
    expect(other.events.map(({ key, oldValue, newValue }) => [key, oldValue, newValue])).toEqual([["draft", "short", null]]);
  });

  test("an item the full area refuses stays as the page set it, not as the page saved it before", async () => {
    for (const doc of ["a", "b", "c", "d"]) await tool(ben.key, "write_state", { artifact_id: id, scope: "private", collection: "notes", doc_id: doc, data: "x".repeat(15_000) });
    const view = await viewerOf(id, ben);
    const page = openFrame(await served(view.frame), ben, view.bridge);
    page.run(`localStorage.setItem("draft", "short")`);
    await page.hide();
    page.run(`localStorage.setItem("draft", "y".repeat(6000))`);
    await page.hide();
    await page.settle();
    expect(page.run(`localStorage.getItem("draft")?.length`)).toBe(6000);
    expect(page.events).toEqual([]);
  });

  test("a poll that a server from before `changes` refuses comes again, and then hears what was saved meanwhile", async () => {
    await setState(ana, id, { local_storage: "shared" });
    const benView = await viewerOf(id, ben);
    const viewer = openFrame(await served(benView.frame), ben, benView.bridge);
    viewer.run(`localStorage.getItem("notice")`);
    viewer.olderServer(true);
    await viewer.settle();
    const anaView = await viewerOf(id, ana);
    const owner = openFrame(await served(anaView.frame), ana, anaView.bridge);
    owner.run(`localStorage.setItem("notice", "Lunch at noon")`);
    await owner.settle();
    await viewer.settle();
    expect(viewer.events).toEqual([]);

    viewer.olderServer(false);
    await viewer.settle();
    expect(viewer.events.map(({ key, oldValue, newValue }) => [key, oldValue, newValue])).toEqual([["notice", null, "Lunch at noon"]]);
  });
});

describe("a database a person has not migrated to 0036 yet", () => {
  test("keeps each viewer's localStorage their own, refuses shared, and shares it once migrated", async () => {
    env = buildEnv({}, "0036_local_storage.sql");
    const ana = await person("ana@string.example");
    const id = await publish(ana);
    const refused = await callTool(ana.key, "update_artifact_settings", { artifact_id: id, state: { read: "viewers", local_storage: "shared" } });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("0036_local_storage.sql");
    expect((await setState(ana, id, { read: "viewers", write: "editors" })).state).toEqual({ read: "viewers", write: "editors", local_storage: "private" });
    expect((await served((await viewerOf(id, ana)).frame)).dataset?.scope).toBe("private");

    await applyMigrationTo(env.STORE, "0036_local_storage.sql");
    expect((await setState(ana, id, { local_storage: "shared" })).state).toEqual({ read: "viewers", write: "editors", local_storage: "shared" });
    expect((await served((await viewerOf(id, ana)).frame)).dataset?.scope).toBe("shared");
  });
});
