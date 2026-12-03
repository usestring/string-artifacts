import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { browserFamily, optsOutOfBeacon, purgeOldViews } from "./analytics";
import { SESSION_COOKIE } from "./auth";
import { assertConfig } from "./config";
import { contentURL, LINKS_TAG, mintViewToken } from "./content";
import { createSession, mintAgentKey, mintKey, recordSignIn } from "./identity";
import { runJobs } from "./jobs";
import { APP, applyMigrationTo, buildEnv, CONTENT, FakeContext } from "./testing/fakes";
import { asServed, withoutReporter, withoutStorage } from "./testing/pages";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
// WHY: views and beacons are written after the response, so a test reads them once the request's deferred work is done.
async function send(request: Request): Promise<Response> {
  const response = await worker.fetch(request, env, ctx);
  await ctx.settle();
  return response;
}
const NOW = () => new Date().toISOString();
const DAY_MS = 86_400_000;

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0";
const NOT_ENABLED = "Analytics are not enabled yet: this server's database is waiting for migration 0018_views.sql";
const NO_SUCH_ARTIFACT = "No such artifact, or you cannot see it";
const PAGE = `<!doctype html><html><head><title>Q4</title></head><body><h1>Q4</h1>
<a id="docs" href="https://docs.example.com/q4?tab=1">The Q4 docs</a> <a id="local" href="details.html">Details</a>
</body></html>`;

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };
type ViewRow = {
  id: string;
  artifact_id: string;
  version: number;
  viewer_id: string | null;
  anon_hash: string | null;
  at: string;
  referrer_host: string | null;
  ua_family: string | null;
  duration_ms: number | null;
  clicks: number;
  link_clicks: string | null;
};

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null, scope: "read" | "write" = "write"): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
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

/** A tool call that has to fail, returning why. */
async function refusal(secret: string, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await callTool(secret, name, args);
  expect({ name, isError: result.isError }).toEqual({ name, isError: true });
  return result.content[0].text;
}

const rest = (secret: string, path: string) => send(new Request(`${APP}${path}`, { headers: { authorization: `Bearer ${secret}` } }));

/** A browser opening a page: a user agent, and a session or an address. */
function open(url: string, options: { cookie?: string; ip?: string; agent?: string; referrer?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  const headers: Record<string, string> = { "user-agent": options.agent ?? CHROME, ...options.headers };
  if (options.cookie) headers.cookie = options.cookie;
  if (options.ip) headers["cf-connecting-ip"] = options.ip;
  if (options.referrer) headers.referer = options.referrer;
  return send(new Request(url.startsWith("http") ? url : `${APP}${url}`, { headers }));
}

/** The iframe a page hands the browser; null when it has none. */
function frameIn(html: string): string | null {
  return html.match(/<iframe class="frame" src="([^"]+)"/)?.[1].replace(/&amp;/g, "&") ?? null;
}

async function frameOf(url: string, options: Parameters<typeof open>[1] = {}): Promise<string> {
  const response = await open(url, options);
  expect(response.status).toBe(200);
  const frame = frameIn(await response.text());
  if (!frame) throw new Error(`${url} has no frame`);
  return frame;
}

const tokenOf = (frame: string) => frame.slice(`${CONTENT}/t/`.length).split("/")[0];
/** The view a frame's token names: its last segment before the signature, after the comments flag when it has one. */
const viewIDOf = (frame: string) => tokenOf(frame).split(".").slice(4, -1).find((segment) => segment.startsWith("vw_")) ?? null;

const views = () => env.STORE.query<ViewRow>("SELECT * FROM views ORDER BY at, id");
const SCRIPT = /<script data-string-artifacts="beacon">([\s\S]*?)<\/script>/;
/** The page as published, from what the content host served: without the storage script, the error reporter and the beacon, and without the comments script it appends for a viewer who may comment. */
const ANNOTATE_TAG = /<script defer src="\/__annotate\.js"[^>]*><\/script>$/;
const asPublished = (html: string) => withoutReporter(withoutStorage(html)).replace(SCRIPT, "").replace(ANNOTATE_TAG, "").replace(new RegExp(`${LINKS_TAG}$`), "");

async function publishPage(owner: Person, visibility: "private" | "org" | "public", html = PAGE, title = "Q4 numbers"): Promise<string> {
  return (await tool(owner.key, "publish_artifact", { title, html, visibility })).id;
}

type FakeElement = { tag: string; attributes: Record<string, string>; textContent: string; parent: FakeElement | null };

/**
 * The beacon script, run against the little of a browser it uses, with a clock the test moves. Each sendBeacon is
 * kept as the request a browser would send: a POST of the JSON text.
 */
function runBeacon(script: string, baseURI: string) {
  let clock = 1_000_000;
  const window: Record<string, ((event: unknown) => void)[]> = {};
  const document = {
    visibilityState: "visible",
    baseURI,
    listeners: {} as Record<string, (() => void)[]>,
    addEventListener(type: string, listener: () => void) {
      (this.listeners[type] ??= []).push(listener);
    }
  };
  const sent: { url: string; body: string }[] = [];
  class Element {
    constructor(readonly element: FakeElement) {}
    closest(selector: string) {
      expect(selector).toBe("a[href]");
      for (let node: FakeElement | null = this.element; node; node = node.parent) if (node.tag === "a" && "href" in node.attributes) return new Element(node);
      return null;
    }
    getAttribute(name: string) {
      return this.element.attributes[name] ?? null;
    }
    get textContent() {
      return this.element.textContent;
    }
  }
  const navigator = {
    sendBeacon(url: string, body: string) {
      sent.push({ url, body });
      return true;
    }
  };
  new Function("document", "navigator", "addEventListener", "Element", "Date", script)(
    document,
    navigator,
    (type: string, listener: (event: unknown) => void) => (window[type] ??= []).push(listener),
    Element,
    { now: () => clock }
  );
  return {
    sent,
    wait(ms: number) {
      clock += ms;
    },
    click(target: FakeElement, type = "click") {
      for (const listener of window[type] ?? []) listener({ target: new Element(target) });
    },
    hide() {
      document.visibilityState = "hidden";
      for (const listener of document.listeners.visibilitychange ?? []) listener();
    },
    show() {
      document.visibilityState = "visible";
      for (const listener of document.listeners.visibilitychange ?? []) listener();
    },
    leave() {
      for (const listener of window.pagehide ?? []) listener({});
    }
  };
}

const anchor = (href: string, text: string): FakeElement => ({ tag: "a", attributes: { href }, textContent: text, parent: null });

const beacon = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  send(new Request(url, { method: "POST", headers: { "content-type": "text/plain;charset=UTF-8", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }));

describe("opening a page records a view", () => {
  test("the viewer page writes one row naming a signed-in viewer, and its frame's token carries the view's id", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publishPage(ana, "org");

    const frame = await frameOf(`/a/${id}`, { cookie: ben.cookie, referrer: "https://app.slack.com/client/T1/C2" });
    const [view] = await views();
    expect(view).toMatchObject({ artifact_id: id, version: 1, viewer_id: ben.id, anon_hash: null, referrer_host: "app.slack.com", ua_family: "Chrome", duration_ms: null, clicks: 0, link_clicks: null });
    expect(viewIDOf(frame)).toBe(view.id);

    await frameOf(`/a/${id}`, { cookie: ben.cookie, agent: FIREFOX });
    // Views made in the same millisecond have no order between them, so they are compared as a set.
    expect((await views()).map((row) => [row.viewer_id, row.ua_family, row.referrer_host]).sort()).toEqual([
      [ben.id, "Chrome", "app.slack.com"],
      [ben.id, "Firefox", null]
    ]);
  });

  test("an anonymous visitor is a hash that holds for the day and never the address, and a share link's page records too", async () => {
    const ana = await person("ana@string.example", "team");
    const bea = await person("bea@example.com", null);
    const published = await tool(ana.key, "publish_artifact", { title: "Launch", html: PAGE, visibility: "public" });

    await frameOf(`/a/${published.id}`, { ip: "203.0.113.7" });
    await frameOf(`/a/${published.id}`, { ip: "203.0.113.7" });
    const [first, again] = await views();
    expect(first.viewer_id).toBeNull();
    expect(first.anon_hash).toMatch(/^[\w-]{43}$/);
    expect(again.anon_hash).toBe(first.anon_hash);

    await frameOf(`/a/${published.id}`, { ip: "203.0.113.8" });
    await frameOf(`/a/${published.id}`, { ip: "203.0.113.7", agent: FIREFOX });
    await frameOf(published.public_url, { ip: "198.51.100.9" });
    await frameOf(published.public_url, { cookie: bea.cookie });
    const rows = await views();
    expect(rows).toHaveLength(6);
    // Another address, another browser and the link's visitor each hash differently from the first visitor.
    expect(new Set(rows.filter((row) => row.viewer_id === null).map((row) => row.anon_hash)).size).toBe(4);
    expect(rows.filter((row) => row.viewer_id !== null)).toMatchObject([{ viewer_id: bea.id, anon_hash: null }]);
    expect(JSON.stringify(rows)).not.toContain("203.0.113");
  });

  test("the owner's own look is a view, a click within the service names no site, and a write that fails records nothing while the page still opens", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publishPage(ana, "org");
    const own = await frameOf(`/a/${id}`, { cookie: ana.cookie });
    expect(viewIDOf(own)).not.toBeNull();
    expect(asPublished(await (await open(own)).text())).toBe(PAGE);
    await frameOf(`/a/${id}`, { cookie: ben.cookie, referrer: `${APP}/?tab=org` });
    await frameOf(`/a/${id}`, { cookie: ben.cookie, referrer: `${CONTENT}/t/x/index.html` });
    expect((await views()).map((row) => [row.viewer_id, row.referrer_host])).toEqual([
      [ana.id, null],
      [ben.id, null],
      [ben.id, null]
    ]);

    await env.STORE.run("DROP TABLE views");
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const frame = await frameOf(`/a/${id}`, { cookie: ben.cookie });
      expect(asPublished(await (await open(frame)).text())).toBe(PAGE);
      expect(logged.mock.calls.map(([line]) => JSON.parse(String(line)).message)).toContain("views not recorded");
    } finally {
      logged.mockRestore();
    }
  });

  test("a bot, a link preview or a request with no user agent is no view, and its frame gets no beacon", async () => {
    const ana = await person("ana@string.example", "team");
    const id = await publishPage(ana, "public");
    for (const agent of ["Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)", "Mozilla/5.0 (compatible; Googlebot/2.1)", "curl/8.4.0", "Mozilla/5.0 HeadlessChrome/130.0.0.0"]) {
      const frame = await frameOf(`/a/${id}`, { agent });
      expect(viewIDOf(frame)).toBeNull();
      expect(await (await open(frame, { agent })).text()).toBe(asServed(PAGE));
    }
    const bare = await send(new Request(`${APP}/a/${id}`));
    expect(viewIDOf(frameIn(await bare.text()) ?? "")).toBeNull();
    expect(await views()).toEqual([]);
    expect(browserFamily("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1")).toBe("Safari");
    expect(browserFamily(`${CHROME} Edg/130.0.0.0`)).toBe("Edge");
  });
});

describe("the content host's beacon", () => {
  test("a page loaded warm records one view for each opening, its beacons add to that view, and a revoke stops the page and its beacon", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publishPage(ana, "org");
    const first = await frameOf(`/a/${id}`, { cookie: ben.cookie });
    for (let load = 0; load < 3; load++) expect((await open(first)).status).toBe(200);
    for (let sent = 0; sent < 2; sent++) expect((await beacon(`${CONTENT}/__beacon/${tokenOf(first)}`, { duration_ms: 1500, clicks: 2, links: [] })).status).toBe(204);
    expect((await views()).map((row) => [row.id, row.duration_ms, row.clicks])).toEqual([[viewIDOf(first), 3000, 4]]);

    const second = await frameOf(`/a/${id}`, { cookie: ben.cookie });
    expect((await open(second)).status).toBe(200);
    expect((await views()).map((row): string | null => row.id)).toEqual([viewIDOf(first), viewIDOf(second)]);

    await tool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "private" });
    expect((await open(second)).status).toBe(404);
    expect((await beacon(`${CONTENT}/__beacon/${tokenOf(second)}`, { duration_ms: 1500, clicks: 2, links: [] })).status).toBe(404);
    expect((await views()).map((row) => [row.duration_ms, row.clicks])).toEqual([
      [3000, 4],
      [null, 0]
    ]);
  });

  test("a warm file cache keeps each view's beacon separate and honors tracking opt-outs", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publishPage(ana, "org");
    const first = await frameOf(`/a/${id}`, { cookie: ben.cookie });
    let reads = 0;
    const get = env.FILES.get.bind(env.FILES);
    env.FILES.get = (key, range) => (reads++, get(key, range));
    const firstHTML = await (await open(first)).text();
    await ctx.settle();
    const second = await frameOf(`/a/${id}`, { cookie: ben.cookie });
    const secondHTML = await (await open(second)).text();
    expect(viewIDOf(second)).not.toBe(viewIDOf(first));
    expect(firstHTML).toContain(`/__beacon/${tokenOf(first)}`);
    expect(secondHTML).toContain(`/__beacon/${tokenOf(second)}`);
    expect(secondHTML).not.toContain(`/__beacon/${tokenOf(first)}`);
    expect(asPublished(firstHTML)).toBe(PAGE);
    expect(asPublished(secondHTML)).toBe(PAGE);
    const head = await send(new Request(second, { method: "HEAD" }));
    expect(await head.text()).toBe("");
    expect(head.headers.get("content-length")).toBe(String(new TextEncoder().encode(secondHTML).length));
    const optedOut = await (await open(second, { headers: { "sec-gpc": "1" } })).text();
    expect(optedOut).not.toMatch(SCRIPT);
    expect(asPublished(optedOut)).toBe(PAGE);
    expect(reads).toBe(1);
  });

  test("the injected script's beacon reaches the Worker and adds time on page, clicks and outbound links to its view", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publishPage(ana, "org");
    const frame = await frameOf(`/a/${id}`, { cookie: ben.cookie });
    const served = await open(frame);
    expect(served.status).toBe(200);
    const html = await served.text();
    expect(served.headers.get("content-length")).toBe(String(new TextEncoder().encode(html).length));
    const script = html.match(SCRIPT)?.[1];
    if (!script) throw new Error("no beacon in the page");
    // Every byte of the page is as published, with the beacon just before </body> and the comments script after it all.
    expect(asPublished(html)).toBe(PAGE);
    expect(html).toMatch(ANNOTATE_TAG);
    expect(withoutReporter(withoutStorage(html)).indexOf('<script data-string-artifacts="beacon"')).toBe(PAGE.lastIndexOf("</body>"));

    const page = runBeacon(script, frame);
    page.wait(4_000);
    page.click(anchor("https://docs.example.com/q4?tab=1", "  The Q4\n docs "));
    page.click({ tag: "span", attributes: {}, textContent: "Revenue", parent: anchor("https://www.example.org/", "Example") });
    page.click(anchor("details.html", "Details"));
    page.click(anchor("mailto:ana@string.example", "Mail"));
    page.click({ tag: "p", attributes: {}, textContent: "", parent: null });
    page.click(anchor("https://docs.example.com/q4?tab=1", "The Q4 docs"), "auxclick");
    page.wait(6_000);
    page.hide();
    page.leave();

    expect(page.sent).toHaveLength(1);
    const [request] = page.sent;
    expect(request.url).toBe(`${CONTENT}/__beacon/${tokenOf(frame)}`);
    expect(JSON.parse(request.body)).toEqual({
      duration_ms: 10_000,
      clicks: 5,
      links: [
        { href: "https://docs.example.com/q4?tab=1", text: "The Q4 docs" },
        { href: "https://www.example.org/", text: "Example" },
        { href: "https://docs.example.com/q4?tab=1", text: "The Q4 docs" }
      ]
    });
    const answered = await beacon(request.url, request.body);
    expect(answered.status).toBe(204);

    // Shown again and left: only what came after the first beacon is sent.
    page.show();
    page.wait(2_500);
    page.click(anchor("https://www.example.org/", "Example"));
    page.leave();
    expect(page.sent).toHaveLength(2);
    expect((await beacon(page.sent[1].url, page.sent[1].body)).status).toBe(204);

    const [view] = await views();
    expect(view).toMatchObject({ duration_ms: 12_500, clicks: 6 });
    expect(JSON.parse(view.link_clicks ?? "null")).toEqual([
      { href: "https://docs.example.com/q4?tab=1", text: "The Q4 docs", count: 2 },
      { href: "https://www.example.org/", text: "Example", count: 2 }
    ]);
  });

  test("a frame that also anchors comments and reaches saved state carries all three scripts, and a beacon still reaches its view", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publishPage(ana, "org");
    const settings = new Request(`${APP}/a/${id}/state/settings`, { method: "POST", headers: { cookie: ana.cookie, origin: APP }, body: new URLSearchParams({ read: "org", write: "org" }) });
    expect((await send(settings)).status).toBe(303);

    const frame = await frameOf(`/a/${id}`, { cookie: ben.cookie });
    const [view] = await views();
    expect(tokenOf(frame).split(".").slice(4, -1)).toEqual(["as", view.id]);
    const html = await (await open(frame)).text();
    expect(html).toMatch(SCRIPT);
    expect(html).toContain('<script defer src="/__annotate.js"');
    expect(html).toContain('<script defer src="/__state.js"');
    expect(withoutStorage(withoutReporter(html)).split('<script data-string-artifacts="beacon"')[0]).toBe(PAGE.slice(0, PAGE.lastIndexOf("</body>")));
    expect((await beacon(`${CONTENT}/__beacon/${tokenOf(frame)}`, { duration_ms: 1_500, clicks: 2, links: [] })).status).toBe(204);
    expect(await views()).toMatchObject([{ id: view.id, duration_ms: 1_500, clicks: 2 }]);
  });

  test("read_artifact, other files and a page that opts out get no beacon", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const optOut = `<!doctype html><html><head><meta content='no-beacon' NAME=string-artifacts></head><body>quiet</body></html>`;
    const made = await tool(ana.key, "publish_artifact", {
      title: "Two files",
      visibility: "org",
      files: [
        { path: "index.html", content: PAGE },
        { path: "details.html", content: "<body>details</body>" }
      ]
    });
    const frame = await frameOf(`/a/${made.id}`, { cookie: ben.cookie });
    expect(await (await open(frame)).text()).toMatch(SCRIPT);
    expect(await (await open(frame.replace(/index\.html$/, ""))).text()).toMatch(SCRIPT);
    expect(await (await open(frame.replace(/index\.html$/, "details.html"))).text()).toBe(asServed("<body>details</body>"));
    expect((await tool(ana.key, "read_artifact", { artifact_id: made.id })).file.content).toBe(PAGE);

    const shouting = "<HTML><BODY><p>loud</p></BODY ></HTML>";
    const loud = await publishPage(ana, "org", shouting, "Loud");
    const loudPage = await (await open(await frameOf(`/a/${loud}`, { cookie: ben.cookie }))).text();
    expect(asPublished(loudPage)).toBe(shouting);
    expect(withoutReporter(withoutStorage(loudPage)).indexOf('<script data-string-artifacts="beacon"')).toBe(shouting.indexOf("</BODY"));

    const quiet = await publishPage(ana, "org", optOut, "Quiet");
    expect(optsOutOfBeacon(optOut)).toBe(true);
    expect(optsOutOfBeacon(`<meta name="string-artifacts" content="something-else">`)).toBe(false);
    const quietFrame = await frameOf(`/a/${quiet}`, { cookie: ben.cookie });
    expect(viewIDOf(quietFrame)).not.toBeNull();
    expect(asPublished(await (await open(quietFrame)).text())).toBe(optOut);
  });

  test("Global Privacy Control or Do Not Track keeps the beacon out of the page and its reports out of the view", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publishPage(ana, "org");
    const frame = await frameOf(`/a/${id}`, { cookie: ben.cookie });
    for (const headers of [{ "sec-gpc": "1" }, { dnt: "1" }] as Record<string, string>[]) {
      expect(asPublished(await (await open(frame, { headers })).text())).toBe(PAGE);
      expect(await (await open(frame, { headers })).text()).not.toMatch(SCRIPT);
      expect((await beacon(`${CONTENT}/__beacon/${tokenOf(frame)}`, { duration_ms: 500, clicks: 1, links: [] }, headers)).status).toBe(204);
    }
    expect(await views()).toMatchObject([{ duration_ms: null, clicks: 0, link_clicks: null }]);
  });

  test("a five-segment token from before views still opens the page, with no beacon", async () => {
    const ana = await person("ana@string.example", "team");
    const id = await publishPage(ana, "public");
    const config = assertConfig(env);
    const old = await mintViewToken(config, { artifactID: id, version: 1, viewerID: null });
    expect(old.split(".")).toHaveLength(5);
    expect(await (await open(contentURL(config, old))).text()).toBe(asServed(PAGE));
    expect((await beacon(`${CONTENT}/__beacon/${old}`, { clicks: 1 })).status).toBe(404);
  });

  test("every field is capped, and a forged, wrong-method or malformed beacon changes nothing", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publishPage(ana, "org");
    const token = tokenOf(await frameOf(`/a/${id}`, { cookie: ben.cookie }));
    const url = `${CONTENT}/__beacon/${token}`;
    const links = Array.from({ length: 60 }, (_, index) => ({ href: `https://example.com/${index}/${"x".repeat(600)}`, text: "y".repeat(300) }));

    expect((await beacon(url, { duration_ms: 5 * DAY_MS, clicks: 10_000_000, links })).status).toBe(204);
    expect((await beacon(url, { duration_ms: -50, clicks: "many", links: [{ href: "javascript:alert(1)" }, { href: 7 }, "x"] })).status).toBe(204);
    const [view] = await views();
    expect(view).toMatchObject({ duration_ms: DAY_MS, clicks: 100_000 });
    const recorded = JSON.parse(view.link_clicks ?? "[]") as { href: string; text: string; count: number }[];
    expect(recorded).toHaveLength(50);
    expect(recorded.every((link) => link.href.length === 500 && link.text.length === 100 && link.count === 1)).toBe(true);

    expect((await beacon(url, "not json")).status).toBe(400);
    expect((await beacon(url, [1, 2])).status).toBe(400);
    expect((await beacon(url, { clicks: 1, padding: "z".repeat(70_000) })).status).toBe(400);
    expect((await send(new Request(url))).status).toBe(405);
    const segments = token.split(".");
    expect(segments.at(-2)).toBe(view.id);
    const forged = [...segments.slice(0, -2), "vw_AAAAAAAAAAAAAAAAAAAAAA", segments.at(-1)].join(".");
    expect((await beacon(`${CONTENT}/__beacon/${forged}`, { clicks: 1 })).status).toBe(404);
    expect(await views()).toMatchObject([{ duration_ms: DAY_MS, clicks: 100_000 }]);

    await tool(ana.key, "delete_artifact", { artifact_id: id });
    expect((await beacon(url, { clicks: 1 })).status).toBe(410);
    expect(await views()).toMatchObject([{ clicks: 100_000 }]);
  });
});

/** Opens a page as `who` and sends its beacon as if they spent `ms` on it and clicked `links`. */
async function visit(path: string, ms: number, links: string[] = [], options: Parameters<typeof open>[1] = {}): Promise<void> {
  const token = tokenOf(await frameOf(path, options));
  const sent = await beacon(`${CONTENT}/__beacon/${token}`, { duration_ms: ms, clicks: links.length, links: links.map((href) => ({ href, text: href.split("/")[2] })) });
  expect(sent.status).toBe(204);
}

describe("get_artifact_analytics", () => {
  test("adds up views, viewers, versions, time on page and links, and names only people in the artifact's organization", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const bea = await person("bea@example.com", null);
    const id = await publishPage(ana, "public");
    await visit(`/a/${id}`, 10_000, ["https://docs.example.com/a"], { cookie: ben.cookie });
    await visit(`/a/${id}`, 20_000, [], { cookie: ben.cookie });
    await tool(ana.key, "publish_artifact", { artifact_id: id, html: PAGE.replace("Q4", "Q4, revised") });
    await visit(`/a/${id}`, 40_000, ["https://docs.example.com/a", "https://status.example.com/"], { cookie: bea.cookie });
    await visit(`/a/${id}`, 30_000, [], { ip: "203.0.113.7", referrer: "https://news.example.net/item" });
    await frameOf(`/a/${id}`, { ip: "203.0.113.7" });

    const stats = await tool(ana.key, "get_artifact_analytics", { artifact_id: id });
    expect(stats).toMatchObject({
      artifact_id: id,
      title: "Q4 numbers",
      retention_days: 90,
      since: null,
      views: 5,
      unique_viewers: 3,
      signed_in_viewers: 2,
      anonymous_visitors: 1,
      median_duration_ms: 25_000,
      clicks: 3,
      link_clicks: 3,
      versions: [
        { version: 2, views: 3, unique_viewers: 2 },
        { version: 1, views: 2, unique_viewers: 1 }
      ],
      top_links: [
        { href: "https://docs.example.com/a", text: "docs.example.com", clicks: 2 },
        { href: "https://status.example.com/", text: "status.example.com", clicks: 1 }
      ],
      referrers: [{ host: "news.example.net", views: 1 }],
      browsers: [{ family: "Chrome", views: 5 }],
      viewers: [{ name: "ben", email: "ben@string.example", views: 2 }],
      other_signed_in_viewers: 1
    });
    expect(stats.by_day).toEqual([{ date: NOW().slice(0, 10), views: 5 }]);
    expect(JSON.stringify(stats)).not.toContain("bea@example.com");

    const tomorrow = new Date(Date.now() + DAY_MS).toISOString().slice(0, 10);
    const later = await tool(ana.key, "get_artifact_analytics", { artifact_id: id, since: tomorrow, until: tomorrow });
    expect(later).toMatchObject({ views: 0, unique_viewers: 0, median_duration_ms: null, versions: [], viewers: [], top_links: [] });
    expect(await refusal(ana.key, "get_artifact_analytics", { artifact_id: id, since: "yesterday" })).toBe("since must be a date such as 2026-10-19 or a time such as 2026-10-19T12:00:00Z");
    expect(await refusal(ana.key, "get_artifact_analytics", { artifact_id: id, since: "2026-10-19", until: "2026-10-18" })).toBe("since must be before until");

    const viaREST = await rest(ana.key, `/api/v1/artifacts/${id}/analytics?until=${NOW().slice(0, 10)}`);
    expect(viaREST.status).toBe(200);
    expect(await viaREST.json()).toMatchObject({ views: 5, viewers: [{ name: "ben" }] });
  });

  test("until counts a view at that very time, and a date runs to its end", async () => {
    const ana = await person("ana@string.example", "team");
    const id = await publishPage(ana, "org");
    await env.STORE.run("INSERT INTO views (id, artifact_id, version, anon_hash, at) VALUES ('vw_edge', ?, 1, 'h', '2026-10-19T12:00:00.000Z')", [id]);
    const viewsIn = async (range: Record<string, string>) => (await tool(ana.key, "get_artifact_analytics", { artifact_id: id, ...range })).views;
    expect(await viewsIn({})).toBe(1);
    expect(await viewsIn({ until: "2026-10-19T12:00:00.000Z" })).toBe(1);
    expect(await viewsIn({ until: "2026-10-19T11:59:59.999Z" })).toBe(0);
    expect(await viewsIn({ until: "2026-10-19" })).toBe(1);
    expect(await viewsIn({ until: "2026-10-18" })).toBe(0);
    expect(await viewsIn({ since: "2026-10-19T12:00:00.001Z" })).toBe(0);
  });

  test("is refused to everyone but its owner, an admin by grant included, and each refusal is recorded", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const bea = await person("bea@example.com", null);
    const id = await publishPage(ana, "private");
    const agent = await tool(ana.key, "create_agent", { name: "Claude", agent_type: "claude" });
    const minted = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "read", canActAs: false, createdBy: ana.id, expiresAt: null }, NOW());
    if (!minted) throw new Error("no agent key");
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { principal_id: agent.id }, role: "viewer" });
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: ben.email }, role: "editor" });

    expect(await refusal(minted.secret, "get_artifact_analytics", { artifact_id: id })).toBe("Reading the analytics of this artifact is for its owner and whoever they share it with");
    expect(await refusal(ben.key, "get_artifact_analytics", { artifact_id: id })).toBe("Reading the analytics of this artifact is for its owner and whoever they share it with");
    expect(await refusal(bea.key, "get_artifact_analytics", { artifact_id: id })).toBe(NO_SUCH_ARTIFACT);
    expect((await rest(minted.secret, `/api/v1/artifacts/${id}/analytics`)).status).toBe(403);
    expect((await rest(bea.key, `/api/v1/artifacts/${id}/analytics`)).status).toBe(404);
    const denied = await env.STORE.query<{ action: string; actor_id: string }>("SELECT action, actor_id FROM events WHERE action LIKE '%.denied' ORDER BY id");
    expect(denied).toEqual([
      { action: "artifact.analytics.denied", actor_id: agent.id },
      { action: "artifact.analytics.denied", actor_id: ben.id },
      { action: "artifact.analytics.denied", actor_id: bea.id },
      { action: "artifact.analytics.denied", actor_id: agent.id },
      { action: "artifact.analytics.denied", actor_id: bea.id }
    ]);

    // Reading changes nothing, so the owner's read-only key may; an admin by grant may not.
    const reader = await mintKey(env.STORE, { principalID: ana.id, name: "read", scope: "read", canActAs: false, createdBy: ana.id, expiresAt: null }, NOW());
    expect((await tool(reader.secret, "get_artifact_analytics", { artifact_id: id })).views).toBe(0);
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: ben.email }, role: "admin" });
    expect(await refusal(ben.key, "get_artifact_analytics", { artifact_id: id })).toBe("Reading the analytics of this artifact is for its owner and whoever they share it with");
  });
});

describe("get_project_analytics", () => {
  test("rolls up the project and the folders inside it, for its owner only", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const cy = await person("cy@string.example", "team");
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const weekly = await tool(ana.key, "create_project", { name: "Weekly", parent_id: reports.id });
    const top = await tool(ana.key, "publish_artifact", { title: "Overview", html: PAGE, visibility: "org", project_id: reports.id });
    const inner = await tool(ana.key, "publish_artifact", { title: "Week 42", html: PAGE, visibility: "org", project_id: weekly.id });
    const elsewhere = await publishPage(ana, "org", PAGE, "Elsewhere");
    await visit(`/a/${top.id}`, 1_000, [], { cookie: ben.cookie });
    await visit(`/a/${inner.id}`, 3_000, ["https://docs.example.com/a"], { cookie: ben.cookie });
    await visit(`/a/${inner.id}`, 5_000, [], { cookie: cy.cookie });
    await visit(`/a/${elsewhere}`, 9_000, [], { cookie: ben.cookie });

    const rolled = await tool(ana.key, "get_project_analytics", { project_id: reports.id });
    expect(rolled).toMatchObject({ project_id: reports.id, name: "Reports", include_children: true, views: 3, unique_viewers: 2, median_duration_ms: 3_000, link_clicks: 1 });
    expect(rolled.artifacts.map((artifact: any) => [artifact.title, artifact.views, artifact.unique_viewers])).toEqual([
      ["Week 42", 2, 2],
      ["Overview", 1, 1]
    ]);
    expect(rolled).not.toHaveProperty("viewers");
    expect(await tool(ana.key, "get_project_analytics", { project_id: reports.id, include_children: false })).toMatchObject({ views: 1, include_children: false });
    const viaREST = await rest(ana.key, `/api/v1/projects/${weekly.id}/analytics?include_children=true`);
    expect(await viaREST.json()).toMatchObject({ views: 2 });

    // A member sees every project of the organization, as a viewer, and an admin by grant is still not its owner.
    expect(await refusal(ben.key, "get_project_analytics", { project_id: reports.id })).toBe("Reading the analytics of this project is for its owner and whoever they share it with");
    await tool(ana.key, "share_resource", { resource_type: "project", resource_id: reports.id, principal: { email: cy.email }, role: "admin" });
    expect(await refusal(cy.key, "get_project_analytics", { project_id: reports.id })).toBe("Reading the analytics of this project is for its owner and whoever they share it with");
    const bea = await person("bea@example.com", null);
    expect(await refusal(bea.key, "get_project_analytics", { project_id: reports.id })).toBe("No such project, or you cannot see it");
  });
});

describe("share_analytics", () => {
  const post = (who: Person, path: string, fields: Record<string, string>) =>
    send(new Request(`${APP}${path}`, { method: "POST", headers: { cookie: who.cookie, origin: APP }, body: new URLSearchParams(fields) }));

  test("lets the owner choose who else reads an artifact's analytics, and nobody else choose", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const cy = await person("cy@string.example", "team");
    const id = await publishPage(ana, "org");
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: cy.email }, role: "admin" });
    const denied = "Reading the analytics of this artifact is for its owner and whoever they share it with";
    expect(await refusal(ben.key, "get_artifact_analytics", { artifact_id: id })).toBe(denied);

    const shared = await tool(ana.key, "share_analytics", { resource_type: "artifact", resource_id: id, principal: { email: ben.email } });
    expect(shared.readers.map((reader: any) => reader.principal.email)).toEqual([ben.email]);
    expect((await tool(ben.key, "get_artifact_analytics", { artifact_id: id })).artifact_id).toBe(id);
    expect((await tool(ben.key, "list_artifacts", {})).artifacts.find((artifact: any) => artifact.id === id).analytics).toMatchObject({ views: 0 });
    // Reading them gives no say over who else does, nor does the admin role.
    const ownerOnly = "Choosing who sees the analytics of this artifact is for its owner only";
    expect(await refusal(ben.key, "share_analytics", { resource_type: "artifact", resource_id: id, principal: { email: cy.email } })).toBe(ownerOnly);
    expect(await refusal(cy.key, "share_analytics", { resource_type: "artifact", resource_id: id })).toBe(ownerOnly);

    const viaREST = await send(
      new Request(`${APP}/api/v1/artifacts/${id}/analytics/readers`, {
        method: "POST",
        headers: { authorization: `Bearer ${ana.key}`, "content-type": "application/json" },
        body: JSON.stringify({ principal: { email: ben.email }, allowed: false })
      })
    );
    expect(viaREST.status).toBe(200);
    expect((await viaREST.json()).readers).toEqual([]);
    expect(await refusal(ben.key, "get_artifact_analytics", { artifact_id: id })).toBe(denied);
    const events = await env.STORE.query<{ action: string }>("SELECT action FROM events WHERE action LIKE 'analytics.%' ORDER BY id");
    expect(events.map((event) => event.action)).toEqual(["analytics.share", "analytics.unshare"]);
  });

  test("gives a reader nothing on a page they cannot open", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publishPage(ana, "private");
    await tool(ana.key, "share_analytics", { resource_type: "artifact", resource_id: id, principal: { email: ben.email } });
    expect(await refusal(ben.key, "get_artifact_analytics", { artifact_id: id })).toBe(NO_SUCH_ARTIFACT);
  });

  test("lets the owner share a project's analytics", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    expect(await refusal(ben.key, "get_project_analytics", { project_id: reports.id })).toBe("Reading the analytics of this project is for its owner and whoever they share it with");
    await tool(ana.key, "share_analytics", { resource_type: "project", resource_id: reports.id, principal: { email: ben.email } });
    expect((await tool(ben.key, "get_project_analytics", { project_id: reports.id })).project_id).toBe(reports.id);
  });

  test("the panel tells its owner only they see it, and adds and removes readers", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publishPage(ana, "org");
    const panel = async (who: Person) => {
      const page = await (await open(`/a/${id}`, { cookie: who.cookie })).text();
      const start = page.indexOf('<div class="analytics">');
      return start < 0 ? null : page.slice(start, page.indexOf("</details>", start));
    };

    expect(await panel(ana)).toContain("Only you see these analytics.");
    expect(await panel(ben)).toBeNull();
    expect((await post(ana, `/a/${id}/analytics/readers`, { email: ben.email })).status).toBe(303);
    const owner = await panel(ana);
    expect(owner).toContain("You and the people below see these analytics.");
    expect(owner).toContain(`name="principal_id" value="${ben.id}"`);
    expect(await panel(ben)).toContain("Its owner shares these analytics with you.");

    expect((await post(ana, `/a/${id}/analytics/readers`, { principal_id: ben.id, allowed: "false" })).status).toBe(303);
    expect(await panel(ana)).toContain("Only you see these analytics.");
    expect(await panel(ben)).toBeNull();
  });
});

describe("the analytics panels", () => {
  test("the viewer page shows its admins the figures and names, and nobody else a panel", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publishPage(ana, "org");
    await visit(`/a/${id}`, 65_000, ["https://docs.example.com/q4?tab=1"], { cookie: ben.cookie, referrer: "https://app.slack.com/" });

    const own = await (await open(`/a/${id}`, { cookie: ana.cookie })).text();
    expect(await views()).toHaveLength(2);
    expect(own).toContain('<summary class="button icon" aria-label="Analytics"');
    const panel = own.slice(own.indexOf('<div class="analytics">'), own.indexOf("</details>", own.indexOf('<div class="analytics">')));
    expect(panel).toContain("<span>Views</span><b>1</b>");
    expect(panel).toContain("<span>Median time on page</span><b>1m 5s</b>");
    expect(panel).toContain("<span>Link clicks</span><b>1</b>");
    expect(panel).toContain(`title="${NOW().slice(0, 10)}: 1 view"`);
    expect(panel).toMatch(/<span class="fill" style="height: 100\.0%"><\/span>/);
    expect(panel).toContain(">ben</span>");
    expect(panel).toContain("app.slack.com");
    expect(panel).toContain("https://docs.example.com/q4?tab=1");
    expect(panel).not.toContain("<script");

    const theirs = await (await open(`/a/${id}`, { cookie: ben.cookie })).text();
    expect(theirs).not.toContain("Analytics");
  });

  test("a folder's admins get its panel, and Admin its rollup with how long views are kept", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const made = await tool(ana.key, "publish_artifact", { title: "Overview", html: PAGE, visibility: "org", project_id: reports.id });
    const secret = await tool(ben.key, "create_project", { name: "Ben's" });
    expect(secret.id).toBeTruthy();
    await visit(`/a/${made.id}`, 2_000, [], { cookie: ben.cookie });

    const folder = await (await open(`/?project=${reports.id}`, { cookie: ana.cookie })).text();
    expect(folder).toContain('<summary class="button icon" aria-label="Analytics"');
    expect(folder).toContain(`<a href="/a/${made.id}">Overview</a>`);
    expect(await (await open(`/?project=${reports.id}`, { cookie: ben.cookie })).text()).not.toContain("Analytics");

    const org = await (await open("/admin/analytics", { cookie: ana.cookie })).text();
    expect(org).toContain("<h2>Analytics</h2>");
    expect(org).toContain(`<a href="/a/${made.id}">Overview</a>`);
    expect(org).toContain('placeholder="90"');

    const save = (days: string) =>
      send(new Request(`${APP}/org/analytics`, { method: "POST", headers: { cookie: ana.cookie, origin: APP }, body: new URLSearchParams({ analytics_days: days }) }));
    expect((await save("30")).status).toBe(303);
    expect(await (await open("/admin/analytics", { cookie: ana.cookie })).text()).toContain('value="30"');
    expect((await tool(ana.key, "get_artifact_analytics", { artifact_id: made.id })).retention_days).toBe(30);
    expect((await save("0")).status).toBe(400);
    expect((await save("")).status).toBe(303);
    expect((await tool(ana.key, "get_artifact_analytics", { artifact_id: made.id })).retention_days).toBe(90);
    const changes = await env.STORE.query<{ detail: string }>("SELECT detail FROM events WHERE action = 'organization.settings' ORDER BY id");
    expect(changes.map((row) => JSON.parse(row.detail))).toEqual([
      expect.objectContaining({ organization_id: "team", analytics_days: 30, previous_analytics_days: null }),
      expect.objectContaining({ organization_id: "team", analytics_days: null, previous_analytics_days: 30 })
    ]);
    // A member who is no admin of the team changes nothing.
    const bea = await person("bea@example.com", "team");
    const refused = await send(new Request(`${APP}/org/analytics`, { method: "POST", headers: { cookie: bea.cookie, origin: APP }, body: new URLSearchParams({ analytics_days: "7" }) }));
    expect(refused.status).toBe(403);
  });
});

describe("retention", () => {
  async function seedView(artifactID: string, daysAgo: number): Promise<void> {
    const at = new Date(Date.now() - daysAgo * DAY_MS).toISOString();
    await env.STORE.run("INSERT INTO views (id, artifact_id, version, anon_hash, at) VALUES (?, ?, 1, 'h', ?)", [`vw_${artifactID}_${daysAgo}`, artifactID, at]);
  }

  test("the scheduled jobs delete views older than the team keeps them, and a purged artifact's views", async () => {
    env = buildEnv({ ANALYTICS_DAYS: "60" });
    const ana = await person("ana@string.example", "team");
    const ours = await publishPage(ana, "org", PAGE, "Ours");
    // A page of no team, as one whose owner was outside it when it was made, keeps the instance's 60 days.
    const theirs = await publishPage(ana, "private", PAGE, "Theirs");
    await env.STORE.run("UPDATE artifacts SET organization_id = NULL WHERE id = ?", [theirs]);
    await env.STORE.run("INSERT INTO organizations (id, name, settings, created_at) VALUES ('team', 'Staff', ?, ?) ON CONFLICT (id) DO UPDATE SET settings = excluded.settings", [
      JSON.stringify({ members_publish: true, analytics_days: 10 }),
      NOW()
    ]);
    for (const days of [5, 15, 70]) {
      await seedView(ours, days);
      await seedView(theirs, days);
    }

    expect(await purgeOldViews(assertConfig(env), new Date(), Date.now() + 10_000)).toEqual({ deleted: 3 });
    expect((await views()).map((row) => row.id).sort()).toEqual([`vw_${ours}_5`, `vw_${theirs}_15`, `vw_${theirs}_5`].sort());

    await tool(ana.key, "purge_artifact", { artifact_id: ours });
    const jobs = await runJobs(assertConfig(env), new Date());
    expect(jobs["purge-trash"]).toMatchObject({ purged: 1 });
    expect(jobs["purge-views"]).toEqual({ deleted: 0 });
    expect((await views()).filter((row) => row.artifact_id === ours)).toEqual([]);
  });

  test("ANALYTICS_DAYS defaults to 90 and must be a whole number of days from 1 to 3650", () => {
    expect(assertConfig(buildEnv()).analyticsDays).toBe(90);
    expect(assertConfig(buildEnv({ ANALYTICS_DAYS: "400" })).analyticsDays).toBe(400);
    for (const value of ["0", "1.5", "a year", "3651"]) expect(() => assertConfig(buildEnv({ ANALYTICS_DAYS: value }))).toThrow("ANALYTICS_DAYS");
  });
});

describe("before migration 0018", () => {
  test("nothing is recorded, no beacon is injected, the tools say not enabled and the pages show no analytics, until it is applied", async () => {
    env = buildEnv({}, "0018_views.sql");
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const made = await tool(ana.key, "publish_artifact", { title: "Overview", html: PAGE, visibility: "org", project_id: reports.id });

    const frame = await frameOf(`/a/${made.id}`, { cookie: ben.cookie });
    expect(viewIDOf(frame)).toBeNull();
    expect(asPublished(await (await open(frame)).text())).toBe(PAGE);
    expect(await (await open(frame)).text()).not.toMatch(SCRIPT);
    expect(await refusal(ana.key, "get_artifact_analytics", { artifact_id: made.id })).toBe(NOT_ENABLED);
    expect(await refusal(ana.key, "get_project_analytics", { project_id: reports.id })).toBe(NOT_ENABLED);
    expect((await rest(ana.key, `/api/v1/artifacts/${made.id}/analytics`)).status).toBe(503);
    expect(await (await open(`/a/${made.id}`, { cookie: ana.cookie })).text()).not.toContain("Analytics");
    expect(await (await open(`/?project=${reports.id}`, { cookie: ana.cookie })).text()).not.toContain("Analytics");
    expect(await (await open("/org", { cookie: ana.cookie })).text()).not.toContain("Analytics");
    expect((await runJobs(assertConfig(env), new Date()))["purge-views"]).toEqual({ skipped: "migration 0018_views.sql is not applied" });

    await applyMigrationTo(env.STORE, "0018_views.sql");
    await visit(`/a/${made.id}`, 1_000, [], { cookie: ben.cookie });
    expect((await tool(ana.key, "get_artifact_analytics", { artifact_id: made.id })).views).toBe(1);
  });
});
