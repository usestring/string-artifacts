import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { TEAM } from "./config";
import { createSession, mintKey, recordSignIn } from "./identity";
import { NOT_PUBLIC, type Network } from "./network";
import { parseProvenance } from "./provenance";
import { APP, buildEnv, FakeContext, type TestEnv } from "./testing/fakes";
import { MAX_IMPORT_REQUESTS } from "./url_import";
import worker from "./worker";

let env: TestEnv;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; key: string; reader: string; cookie: string };
/** How the fake web answers one address. */
type Served = { status?: number; type?: string; body?: string | Uint8Array<ArrayBuffer>; headers?: Record<string, string> };

/** What each name resolves to; a name it does not hold does not resolve. */
let dns: Record<string, string[]>;
let lookups: string[];
/** Every address the fake web answers, by URL. */
let web: Record<string, Served>;
let sent: { url: string; headers: Headers; address?: string }[];

function answer(url: string): Response {
  const { status = 200, type = "text/html; charset=utf-8", body = "", headers = {} } = web[url] ?? { status: 404, body: "missing" };
  return new Response(body, { status, headers: { "content-type": type, ...headers } });
}

const network: Network = {
  resolve: async (host) => {
    lookups.push(host);
    return dns[host] ?? [];
  },
  fetch: async (url, init) => {
    sent.push({ url, headers: new Headers(init.headers) });
    return answer(url);
  }
};

/** A network like the server's, which sends each request to the address it was handed. */
const pinning: Network = {
  ...network,
  fetchAt: async (url, address, init) => {
    sent.push({ url, headers: new Headers(init.headers), address });
    return answer(url);
  }
};

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

beforeEach(() => {
  dns = { "site.example": ["93.184.216.34"], "www.site.example": ["93.184.216.35"], "internal.example": ["10.1.2.3"] };
  lookups = [];
  web = {};
  sent = [];
  env = buildEnv({ NETWORK: network });
  ctx = new FakeContext();
});

async function person(email: string): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], TEAM.id, NOW());
  const key = async (scope: "read" | "write") =>
    (await mintKey(env.STORE, { principalID: user.id, name: scope, scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW())).secret;
  return { id: user.id, key: await key("write"), reader: await key("read"), cookie: `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}` };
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

/** A refused call's status and message. */
async function refused(secret: string, name: string, args: Record<string, unknown>): Promise<{ status: number; message: string }> {
  const result = await callTool(secret, name, args);
  expect({ name, isError: result.isError }).toEqual({ name, isError: true });
  return result.structuredContent.error;
}

const fileOf = async (secret: string, id: string, path: string): Promise<string> => (await tool(secret, "read_artifact", { artifact_id: id, path })).file.content;

const post = (path: string, cookie: string, fields: [string, string][]) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { cookie, origin: APP }, body: new URLSearchParams(fields) }));

const PAGE = `<!doctype html><html><head><title>Docs &amp; notes</title>
<base href="https://site.example/docs/" target="_top">
<link rel="stylesheet" href="css/site.css" integrity="sha384-abc" crossorigin>
<link rel="icon" href="/favicon.ico">
<script src="//cdn.jsdelivr.net/npm/lib@1.0.0/lib.min.js" integrity="sha384-cdn" crossorigin></script>
<script src="app.js"></script>
<style>.hero{background:url("img/hero.png")}</style>
</head><body>
<img src="img/a.png?v=1&amp;w=2" srcset="img/a.png?v=1&amp;w=2 1x, img/a@2x.png 2x" alt="A">
<div style="background-image:url('img/bg.png')"></div>
<img src="http://plain.example/b.png">
<img src="img/missing.png">
<iframe src="https://video.example/embed/1"></iframe>
<a href="other.html">Other</a> <a href="page.html#part">Part</a>
</body></html>`;

const SITE_CSS = `@import "more.css";
@font-face{font-family:F;src:url(../fonts/f.woff2) format("woff2")}
body{background:url(../img/bg.png)}
.note::before{content:"url(not-a-file.png)"}`;

function serveSite(): void {
  const png = { type: "image/png", body: PNG };
  web = {
    "https://site.example/docs/page.html": { body: PAGE },
    "https://site.example/docs/css/site.css": { type: "text/css", body: SITE_CSS },
    "https://site.example/docs/css/more.css": { type: "text/css", body: "h1{color:red}" },
    // WHY: fonts are often served with no useful type, so the extension decides.
    "https://site.example/docs/fonts/f.woff2": { type: "application/octet-stream", body: new Uint8Array([0x77, 0x4f, 0x46, 0x32]) },
    "https://site.example/docs/img/a.png?v=1&w=2": png,
    "https://site.example/docs/img/a@2x.png": png,
    "https://site.example/docs/img/bg.png": png,
    "https://site.example/docs/img/hero.png": png,
    "https://site.example/favicon.ico": { type: "image/x-icon", body: PNG },
    "https://site.example/docs/app.js": { type: "text/javascript", body: "document.title += '!';" }
  };
}

describe("import_url", () => {
  test("brings in what a page needs to render and points the page at the copies, leaving the rest at its address", async () => {
    const ana = await person("ana@string.example");
    serveSite();
    const result = await tool(ana.key, "import_url", { url: "https://site.example/docs/page.html", visibility: "org" });

    expect(result.title).toBe("Docs & notes");
    const files = (await tool(ana.key, "read_artifact", { artifact_id: result.id })).files.map((file: { path: string }) => file.path).sort();
    expect(files).toEqual([
      "assets/a.png",
      "assets/a@2x.png",
      "assets/app.js",
      "assets/bg.png",
      "assets/f.woff2",
      "assets/favicon.ico",
      "assets/hero.png",
      "assets/more.css",
      "assets/site.css",
      "index.html"
    ]);
    expect(result.import).toMatchObject({ files: 10, content_type: "text/html", fetched_url: "https://site.example/docs/page.html" });

    const html = await fileOf(ana.key, result.id, "index.html");
    expect(html).toContain('<link rel="stylesheet" href="assets/site.css" crossorigin>');
    expect(html).toContain('<link rel="icon" href="assets/favicon.ico">');
    expect(html).toContain('<script src="https://cdn.jsdelivr.net/npm/lib@1.0.0/lib.min.js" integrity="sha384-cdn" crossorigin></script>');
    expect(html).toContain('<script src="assets/app.js"></script>');
    expect(html).toContain('.hero{background:url("assets/hero.png")}');
    expect(html).toContain('<img src="assets/a.png" srcset="assets/a.png 1x, assets/a@2x.png 2x" alt="A">');
    expect(html).toContain('style="background-image:url(&quot;assets/bg.png&quot;)"');
    expect(html).toContain('<img src="http://plain.example/b.png">');
    expect(html).toContain('<img src="https://site.example/docs/img/missing.png">');
    expect(html).toContain('<iframe src="https://video.example/embed/1">');
    expect(html).toContain('<a href="https://site.example/docs/other.html">Other</a> <a href="#part">Part</a>');
    expect(html).toContain('<base target="_top">');

    const css = await fileOf(ana.key, result.id, "assets/site.css");
    expect(css).toContain('@import "more.css";');
    expect(css).toContain('src:url("f.woff2") format("woff2")');
    expect(css).toContain('body{background:url("bg.png")}');
    expect(css).toContain('content:"url(not-a-file.png)"');

    const left = Object.fromEntries(result.import.not_imported.map((entry: { url: string; kind: string }) => [entry.url, entry.kind]));
    expect(left).toEqual({
      "https://cdn.jsdelivr.net/npm/lib@1.0.0/lib.min.js": "script",
      "http://plain.example/b.png": "image",
      "https://site.example/docs/img/missing.png": "image",
      "https://video.example/embed/1": "frame"
    });
    expect(sent.map((request) => new URL(request.url).host).filter((host) => host !== "site.example")).toEqual([]);
    for (const request of sent) {
      expect(request.headers.get("user-agent")).toBe("String-Artifacts-Import/1");
      expect([request.headers.has("cookie"), request.headers.has("authorization")]).toEqual([false, false]);
    }
  });

  test("refuses an address it may not fetch, and sends nothing", async () => {
    const ana = await person("ana@string.example");
    for (const url of [
      "http://site.example/page",
      "https://ana:secret@site.example/page",
      "https://127.0.0.1/",
      "https://[::1]/",
      "https://10.0.0.5/",
      "https://169.254.169.254/latest/meta-data/",
      "https://internal.example/",
      "https://nowhere.example/"
    ]) {
      expect((await refused(ana.key, "import_url", { url })).status, url).toBe(400);
    }
    expect((await refused(ana.key, "import_url", { url: "https://internal.example/" })).message).toContain(NOT_PUBLIC);
    expect(sent).toEqual([]);
  });

  test("checks every redirect before following it, and follows at most five", async () => {
    const ana = await person("ana@string.example");
    web = {
      "https://site.example/inward": { status: 302, headers: { location: "https://internal.example/admin" } },
      "https://site.example/metadata": { status: 301, headers: { location: "http://169.254.169.254/latest/meta-data/" } },
      ...Object.fromEntries(Array.from({ length: 6 }, (_, hop) => [`https://site.example/hop${hop}`, { status: 307, headers: { location: `/hop${hop + 1}` } }])),
      "https://site.example/hop6": { body: "<p>far</p>" }
    };
    for (const path of ["inward", "metadata"]) {
      expect((await refused(ana.key, "import_url", { url: `https://site.example/${path}` })).status).toBe(400);
    }
    expect(sent.map((request) => request.url)).toEqual(["https://site.example/inward", "https://site.example/metadata"]);

    sent = [];
    expect((await refused(ana.key, "import_url", { url: "https://site.example/hop0" })).status).toBe(400);
    expect(sent.map((request) => request.url)).toEqual(Array.from({ length: 6 }, (_, hop) => `https://site.example/hop${hop}`));
    expect((await tool(ana.key, "import_url", { url: "https://site.example/hop1" })).import.fetched_url).toBe("https://site.example/hop6");
  });

  test("sends each request to the address it checked when the network can, looking each name up once", async () => {
    env = buildEnv({ NETWORK: pinning });
    const ana = await person("ana@string.example");
    dns["site.example"] = ["2606:2800:220:1::248", "93.184.216.34"];
    serveSite();
    await tool(ana.key, "import_url", { url: "https://site.example/docs/page.html" });
    expect(sent.length).toBeGreaterThan(5);
    expect(new Set(sent.map((request) => request.address))).toEqual(new Set(["93.184.216.34"]));
    expect(lookups.filter((host) => host === "site.example")).toEqual(["site.example"]);
  });

  test("refuses a page larger than a version may hold and a type it does not import, and reads the rest in linear time", async () => {
    env = buildEnv({ NETWORK: network, MAX_MEGABYTES: "1" });
    const ana = await person("ana@string.example");
    web = {
      "https://site.example/big.html": { body: `<p>${"x".repeat(1024 * 1024)}</p>` },
      "https://site.example/said-big.html": { body: "<p>small</p>", headers: { "content-length": String(2 * 1024 * 1024) } },
      "https://site.example/archive.zip": { type: "application/zip", body: "PK" },
      "https://site.example/site.css": { type: "text/css", body: "p{}" }
    };
    expect((await refused(ana.key, "import_url", { url: "https://site.example/big.html" })).status).toBe(413);
    expect((await refused(ana.key, "import_url", { url: "https://site.example/said-big.html" })).status).toBe(413);
    expect((await refused(ana.key, "import_url", { url: "https://site.example/archive.zip" })).status).toBe(400);
    expect((await refused(ana.key, "import_url", { url: "https://site.example/site.css" })).status).toBe(400);

    // A page within the limit is read in time that grows with its length, whatever its stylesheets and srcsets hold.
    const css = `${'"\\'.repeat(100_000)}\nb{background:url(${" ".repeat(100_000)}`;
    web["https://site.example/long.html"] = { body: `<style>${css}</style><img srcset="a${",".repeat(100_000)}b, c.png 2x">` };
    const started = performance.now();
    const long = await tool(ana.key, "import_url", { url: "https://site.example/long.html" });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(await fileOf(ana.key, long.id, "index.html")).toContain(`<style>${css}</style>`);
  });

  test("reads past a quote escaped in a selector, as minified Tailwind writes one", async () => {
    const ana = await person("ana@string.example");
    const css =
      ".before\\:content-\\[\\'\\'\\]:before{--tw-content:\"\";content:var(--tw-content)}@media (min-width:768px){.md\\:bg-\\[url\\(\\'\\/img\\/wide\\.png\\'\\)\\]{background-image:url(/img/wide.png)}}";
    web = {
      "https://site.example/tw.html": { body: `<style>${css}</style>` },
      "https://site.example/img/wide.png": { type: "image/png", body: PNG }
    };
    const result = await tool(ana.key, "import_url", { url: "https://site.example/tw.html" });
    expect(await fileOf(ana.key, result.id, "index.html")).toContain('{background-image:url("assets/wide.png")}');
  });

  test("brings in no more files than a version may hold, and makes no more requests than an import may", async () => {
    env = buildEnv({ NETWORK: network, MAX_FILES: "3" });
    const ana = await person("ana@string.example");
    const images = (count: number) => Array.from({ length: count }, (_, n) => `<img src="/img/${n}.png">`).join("");
    web = { "https://site.example/five": { body: images(5) } };
    for (let n = 0; n < 130; n++) web[`https://site.example/img/${n}.png`] = { type: "image/png", body: PNG };

    const capped = (await tool(ana.key, "import_url", { url: "https://site.example/five" })).import;
    expect([capped.files, capped.not_imported_total]).toEqual([3, 3]);

    env = buildEnv({ NETWORK: network });
    const bob = await person("bob@string.example");
    web["https://site.example/many"] = { body: images(130) };
    sent = [];
    const many = (await tool(bob.key, "import_url", { url: "https://site.example/many" })).import;
    expect([sent.length, many.requests, many.files, many.not_imported_total]).toEqual([MAX_IMPORT_REQUESTS, MAX_IMPORT_REQUESTS, MAX_IMPORT_REQUESTS, 130 - (MAX_IMPORT_REQUESTS - 1)]);
  });

  test("records where and when it fetched the page, which no publisher can declare", async () => {
    const ana = await person("ana@string.example");
    web = {
      "https://site.example/old": { status: 301, headers: { location: "https://www.site.example/new" } },
      "https://www.site.example/new": { body: "<title>New</title><p>moved</p>" }
    };
    const before = NOW();
    const result = await tool(ana.key, "import_url", { url: "https://site.example/old#top", provenance: { agent: "claude-code", source_url: "https://elsewhere.example/" } });
    const [version] = (await tool(ana.key, "list_versions", { artifact_id: result.id })).versions;
    expect(version.provenance).toEqual({ agent: "claude-code", source_url: "https://site.example/old#top", fetched_url: "https://www.site.example/new", fetched_at: expect.any(String) });
    expect(version.provenance.fetched_at >= before && version.provenance.fetched_at <= NOW()).toBe(true);
    expect((await (await send(new Request(`${APP}/a/${result.id}`, { headers: { cookie: ana.cookie } }))).text())).toContain('href="https://www.site.example/new"');

    // The event names hosts alone: an address may carry a token of its own.
    const events = await env.STORE.query<{ detail: string }>("SELECT detail FROM events WHERE action = 'artifact.import'");
    expect(events.map((event) => JSON.parse(event.detail))).toEqual([expect.objectContaining({ version: 1, host: "site.example", fetched_host: "www.site.example", files: 1 })]);
    expect(events[0].detail).not.toContain("/old");

    expect((await refused(ana.key, "publish_artifact", { title: "Claimed", html: "<p>x</p>", provenance: { fetched_url: "https://site.example/" } })).status).toBe(400);
    expect(() => parseProvenance({ fetched_at: NOW() })).toThrow();
    // An organization import brings back what an import recorded.
    expect(parseProvenance(version.provenance, true)).toEqual(version.provenance);
  });

  test("lets only those who may publish import, and fetches nothing for anyone else", async () => {
    const ana = await person("ana@string.example");
    // A member the admin rule leaves out, who may not publish while MEMBERS_PUBLISH is off.
    const cy = await person("cy@example.com");
    web = { "https://site.example/page": { body: "<title>Page</title>" } };
    const url = "https://site.example/page";

    expect((await refused(ana.reader, "import_url", { url })).status).toBe(403);
    expect((await refused(cy.key, "import_url", { url })).status).toBe(403);
    const keyless = await send(new Request(`${APP}/api/v1/artifacts/import`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url }) }));
    expect(keyless.status).toBe(401);
    env.KEYLESS_PUBLISH = "true";
    const unclaimed = await send(new Request(`${APP}/api/v1/unclaimed`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Page", url }) }));
    expect(unclaimed.status).toBe(400);
    expect(sent).toEqual([]);

    const viaREST = await send(
      new Request(`${APP}/api/v1/artifacts/import`, { method: "POST", headers: { authorization: `Bearer ${ana.key}`, "content-type": "application/json" }, body: JSON.stringify({ url }) })
    );
    expect(viaREST.status).toBe(201);
  });

  test("imports from the gallery for a person signed in, opening the new page, within the write limit", async () => {
    env = buildEnv({ NETWORK: network, KEY_WRITES_PER_MINUTE: "1" });
    const ana = await person("ana@string.example");
    web = { "https://site.example/page": { body: "<title>Page</title>" } };

    const first = await post("/import", ana.cookie, [["url", "https://site.example/page"]]);
    expect(first.status).toBe(303);
    const id = first.headers.get("location")?.match(/^\/a\/([\w-]+)$/)?.[1];
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).version.surface).toBe("browser");
    expect((await post("/import", ana.cookie, [["url", "https://site.example/page"]])).status).toBe(429);
  });

  test("imports a PDF, a picture or a text file beside a page that shows it", async () => {
    const ana = await person("ana@string.example");
    web = {
      "https://site.example/files/Q3%20report.pdf": { type: "application/pdf", body: "%PDF-1.7\n%%EOF\n" },
      "https://site.example/chart": { type: "image/png", body: PNG },
      "https://site.example/raw/README.md": { type: "text/plain; charset=utf-8", body: "# Notes\n<script>alert(1)</script>\n" }
    };
    const paths = async (url: string) => {
      const { id } = await tool(ana.key, "import_url", { url });
      return { id, files: (await tool(ana.key, "read_artifact", { artifact_id: id })).files.map((file: { path: string }) => file.path).sort() };
    };
    expect((await paths("https://site.example/files/Q3%20report.pdf")).files).toEqual(["Q3-report.pdf", "index.html"]);
    expect((await paths("https://site.example/chart")).files).toEqual(["chart.png", "index.html"]);
    const notes = await paths("https://site.example/raw/README.md");
    expect(notes.files).toEqual(["README.md", "index.html"]);
    expect(await fileOf(ana.key, notes.id, "index.html")).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  test("imports a page again as the next version of an artifact", async () => {
    const ana = await person("ana@string.example");
    web = { "https://site.example/page": { body: "<title>First</title><p>one</p>" } };
    const { id } = await tool(ana.key, "import_url", { url: "https://site.example/page" });
    web["https://site.example/page"] = { body: "<title>Second</title><p>two</p>" };
    const again = await tool(ana.key, "import_url", { url: "https://site.example/page", artifact_id: id, expected_version: 1 });
    expect([again.id, again.version, again.title]).toEqual([id, 2, "First"]);
    expect(await fileOf(ana.key, id, "index.html")).toContain("<p>two</p>");
    expect((await refused(ana.key, "import_url", { url: "https://site.example/page", artifact_id: id, expected_version: 1 })).status).toBe(409);
  });
});
