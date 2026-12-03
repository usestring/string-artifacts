import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { escapeHTML } from "./html";
import { createSession, recordSignIn } from "./identity";
import { APP, buildEnv, CONTENT, FakeContext } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;

beforeEach(() => {
  env = buildEnv();
});

const send = (request: Request) => worker.fetch(request, env, new FakeContext());

/** What a browser sends when someone opens an address. */
const BROWSER = { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };

async function signIn(email: string): Promise<string> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], null, new Date().toISOString());
  return `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
}

/** How each client connects with `key`, as a page shows it. */
function setupFor(origin: string, key: string): string[] {
  return [
    `claude mcp add --transport http artifacts ${origin}/mcp \\\n  --header "Authorization: Bearer ${key}"`,
    `export ARTIFACTS_KEY=${key}\ncodex mcp add artifacts --url ${origin}/mcp --bearer-token-env-var ARTIFACTS_KEY`,
    JSON.stringify({ mcpServers: { artifacts: { url: `${origin}/mcp`, headers: { Authorization: `Bearer ${key}` } } } }, null, 2),
    `${origin}/${key}/mcp`
  ].map((snippet) => `<pre>${escapeHTML(snippet)}</pre>`);
}

/** llms.txt's sections by heading, each the text up to the next. */
function sections(text: string): Record<string, string> {
  return Object.fromEntries(
    text
      .split(/^## /m)
      .slice(1)
      .map((section) => [section.slice(0, section.indexOf("\n")), section.slice(section.indexOf("\n") + 1)])
  );
}

/** What `pattern` finds in each list item of a section, item by item. */
const itemsOf = (section: string, pattern: RegExp) => section.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.match(pattern) ?? []);
/** An address, without the punctuation after it. */
const ADDRESS = /https?:\/\/[^\s,)]*[^\s,.)]/g;
/** A number and its unit. */
const AMOUNT = /\d+(?:\.\d+)? (?:files|MB|KB|documents|days|hours)\b/g;
/** Where a Markdown link goes. */
const LINK = /(?<=\]\()[^)\s]+(?=\))/g;

describe("llms.txt", () => {
  test("tells an agent what the service is, where to connect and what this instance allows, from its settings", async () => {
    env = buildEnv({ MAX_FILES: "70", MAX_MEGABYTES: "3", STATE_MAX_DOCUMENTS: "40", STATE_MAX_BYTES: "50000", TRASH_DAYS: "9", KEYLESS_PUBLISH: "true", KEYLESS_MAX_MEGABYTES: "2" });
    const response = await send(new Request(`${APP}/llms.txt`));
    expect(response.status).toBe(200);
    expect([response.headers.get("content-type"), response.headers.get("cache-control")]).toEqual(["text/plain; charset=utf-8", "public, max-age=3600"]);
    const text = await response.text();
    // The llms.txt format: a title, a one-paragraph summary, then sections; the wording around each fact is free to change.
    expect(text).toMatch(/^# String Artifacts\n\n> \S[^\n]*\n\n## /);
    expect(text.match(/^#{1,2} .*$/gm)).toEqual(["# String Artifacts", "## Connect", "## Limits", "## Docs"]);
    const { Connect, Limits, Docs } = sections(text);
    expect(itemsOf(Connect, ADDRESS)).toEqual([[`${APP}/mcp`], [`${APP}/api/v1`], [`${APP}/agents`], [`${APP}/api/v1/unclaimed`]]);
    expect(Connect).toContain("`Authorization: Bearer <key>`");
    expect(Connect).toContain("OAuth");
    expect(itemsOf(Connect, AMOUNT).flat()).toEqual(["24 hours"]);
    expect(itemsOf(Limits, AMOUNT)).toEqual([["70 files", "3.0 MB"], ["50 files", "2.0 MB"], ["40 documents", "48.8 KB", "16.0 KB"], ["9 days"]]);
    expect(itemsOf(Docs, LINK)).toEqual([[`${APP}/mcp`], [`${APP}/about`]]);
  });

  test("names only what another instance offers, at its own addresses", async () => {
    const app = "https://pages.example.org";
    env = buildEnv({ APP_ORIGIN: app, CONTENT_ORIGIN: "https://usercontent.example.net" }, "0020_oauth.sql");
    const text = await (await send(new Request(`${app}/llms.txt`))).text();
    const { Connect, Limits, Docs } = sections(text);
    // Neither OAuth nor publishing with no key: no unclaimed address, and no limit for it.
    expect(itemsOf(Connect, ADDRESS)).toEqual([[`${app}/mcp`], [`${app}/api/v1`], [`${app}/agents`]]);
    expect(itemsOf(Limits, AMOUNT)).toHaveLength(3);
    expect(itemsOf(Limits, AMOUNT)[1]).toEqual(["1000 documents", "1.0 MB", "16.0 KB"]);
    expect(itemsOf(Docs, LINK)).toEqual([[`${app}/mcp`], [`${app}/about`]]);
    expect(text).not.toContain("OAuth");
    expect(text).not.toContain(APP);
  });

  test("is the app host's alone, and only for reading", async () => {
    const elsewhere = await send(new Request(`${CONTENT}/llms.txt`));
    expect(elsewhere.status).toBe(404);
    // A POST signed out goes to sign in, as any page's does.
    const posted = await send(new Request(`${APP}/llms.txt`, { method: "POST", headers: { origin: APP } }));
    expect(posted.status).toBe(303);
    for (const response of [elsewhere, posted]) expect(await response.text()).not.toContain("# String Artifacts");
  });
});

describe("the MCP URL in a browser", () => {
  test("shows how each client connects, with OAuth or a key from Agents, and never a key", async () => {
    const response = await send(new Request(`${APP}/mcp`, { headers: BROWSER }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("content-security-policy")).toBeTruthy();
    const page = await response.text();
    expect(page).toContain("<title>Connect an MCP client · String Artifacts</title>");
    expect(page).toContain(`Add <code>${APP}/mcp</code> to an agent's MCP client`);
    expect(page).toContain("<h2>With OAuth</h2>");
    expect(page).toContain('Make a key under <a href="/agents">Agents</a>, then put it in place of <code>YOUR_KEY</code>.');
    for (const snippet of setupFor(APP, "YOUR_KEY")) expect(page).toContain(snippet);
    expect(page).toContain(`<pre>${escapeHTML(`curl ${APP}/api/v1/artifacts \\\n  -H "Authorization: Bearer YOUR_KEY"`)}</pre>`);
    expect(page).toContain('<a href="/llms.txt">/llms.txt</a>');
    expect(page).not.toContain("sk_art_");
    expect(page).toContain("/auth/login?return=");

    const signedIn = await (await send(new Request(`${APP}/mcp`, { headers: { ...BROWSER, cookie: await signIn("ana@example.com") } }))).text();
    expect(signedIn).toContain("<span>ana@example.com</span>");
    expect(signedIn).not.toContain("/auth/login?return=");
  });

  test("leaves OAuth out where this instance cannot connect with it yet", async () => {
    env = buildEnv({}, "0020_oauth.sql");
    const page = await (await send(new Request(`${APP}/mcp`, { headers: BROWSER }))).text();
    expect(page).toContain("<h2>With a key</h2>");
    expect(page).not.toContain("OAuth");
  });

  test("an MCP client's GET, and a URL that holds a key, still get 405", async () => {
    for (const request of [
      new Request(`${APP}/mcp`, { headers: { accept: "text/event-stream" } }),
      new Request(`${APP}/mcp`, { method: "DELETE", headers: BROWSER }),
      new Request(`${APP}/sk_art_heldinthepath/mcp`, { headers: BROWSER })
    ]) {
      const response = await send(request);
      expect([response.status, response.headers.get("allow")]).toEqual([405, "POST"]);
      expect(await response.text()).not.toContain("sk_art_heldinthepath");
    }
  });

  test("reads Accept as HTTP does: HTML in any case, unless its quality is 0", async () => {
    const accepts = ["Text/HTML", "text/plain, TEXT/html;q=0.5", "text/event-stream, text/html;q=0", "TEXT/HTML; level=1; Q=0.0", "text/htmlx", "*/*"];
    const statuses: number[] = [];
    for (const accept of accepts) statuses.push((await send(new Request(`${APP}/mcp`, { headers: { accept } }))).status);
    expect(statuses).toEqual([200, 200, 405, 405, 405, 405]);
  });

  test("a key made under Agents shows the same setup with the key in place", async () => {
    // buildEnv's settings, where members do not publish, let only staff make keys.
    const cookie = await signIn("ana@string.example");
    const make = async (scope: string) => {
      const body = new URLSearchParams({ name: "laptop", scope, expires_days: "90" });
      const page = await (await send(new Request(`${APP}/keys`, { method: "POST", headers: { cookie, origin: APP }, body }))).text();
      const secret = page.match(/value="(sk_art_[\w-]+)" aria-label="New API key"/)?.[1];
      expect(secret).toBeDefined();
      for (const snippet of setupFor(APP, secret!)) expect(page).toContain(snippet);
      expect(page).toContain(`<pre>${APP}/${secret}/mcp</pre></div>`);
      return { page, secret: secret! };
    };
    const read = await make("read");
    expect(read.page).toContain(`<pre>${escapeHTML(`curl ${APP}/api/v1/artifacts \\\n  -H "Authorization: Bearer ${read.secret}"`)}</pre>`);
    const write = await make("write");
    expect(write.page).toContain(`<pre>${escapeHTML(`curl -X POST ${APP}/api/v1/artifacts \\\n  -H "Authorization: Bearer ${write.secret}" -H "content-type`)}`);
  });
});
