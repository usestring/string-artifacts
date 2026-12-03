import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig } from "./config";
import { createService, createSession, mintAgentKey, mintKey, recordSignIn } from "./identity";
import { runJobs } from "./jobs";
import { PURGE_TRASH } from "./purge";
import { INDEX_TEXT } from "./search";
import { APP, applyMigrationTo, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const NOT_ENABLED = "Search is not enabled yet: this server's database is waiting for migration 0017_artifact_text.sql";

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };
type Found = { id: string; title: string; snippet: string | null; rank: number };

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

async function callTool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<ToolResult> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
}

async function tool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<any> {
  const result = await callTool(secret, name, args, headers);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

async function refusal(secret: string, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await callTool(secret, name, args);
  expect({ name, isError: result.isError }).toEqual({ name, isError: true });
  return result.content[0].text;
}

const rest = (secret: string, path: string, headers: Record<string, string> = {}) =>
  send(new Request(`${APP}${path}`, { headers: { authorization: `Bearer ${secret}`, ...headers } }));
const page = async (path: string, cookie: string) => (await send(new Request(`${APP}${path}`, { headers: { cookie } }))).text();

const publish = async (secret: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<string> =>
  (await tool(secret, "publish_artifact", args, headers)).id;

async function search(secret: string, query: string, args: Record<string, unknown> = {}): Promise<{ artifacts: Found[]; next_cursor: string | null }> {
  return tool(secret, "search_artifacts", { query, ...args });
}

const found = async (secret: string, query: string, args: Record<string, unknown> = {}) => (await search(secret, query, args)).artifacts.map((artifact) => artifact.id);

/** What a snippet holds besides its <mark> tags: escaped text, with no tag of the page's own. */
const unmarked = (snippet: string | null) => (snippet ?? "").replace(/<\/?mark>/g, "");

describe("search_artifacts", () => {
  test("finds pages by what they say as well as by title, title matches first, each with an escaped snippet and its rank", async () => {
    const ana = await person("ana@string.example", "team");
    const titled = await publish(ana.key, { title: "Quarterly revenue", html: "<p>Numbers for the board.</p>" });
    const inBody = await publish(ana.key, {
      title: "Board notes",
      html: `<html><head><style>.quarterly { color: red }</style><script>const quarterly = "in a script";</script></head>
<body><h1>Notes</h1><!-- quarterly draft --><p>The quarterly &amp; yearly plan for Q3, as "agreed".</p></body></html>`
    });
    await publish(ana.key, { title: "Unrelated", html: "<p>Nothing to see</p>" });

    const result = await search(ana.key, "quarterly");
    expect(result.artifacts.map((artifact) => [artifact.id, artifact.rank])).toEqual([
      [titled, 1],
      [inBody, 2]
    ]);
    expect(result.next_cursor).toBeNull();
    const [first, second] = result.artifacts;
    expect(first).toMatchObject({ title: "Quarterly revenue", url: `${APP}/a/${titled}`, owner: { email: "ana@string.example" }, published_by: { kind: "user" } });
    expect(first.snippet).toBe("Numbers for the board.");
    expect(second.snippet).toContain("<mark>quarterly</mark>");
    expect(second.snippet).toContain("&amp; yearly plan for Q3, as &quot;agreed&quot;.");
    expect(unmarked(second.snippet)).not.toMatch(/[<>]/);
    expect(await found(ana.key, "script")).toEqual([]);
    expect(await found(ana.key, "draft red")).toEqual([]);

    const viaREST = await rest(ana.key, "/api/v1/search?q=Quarterly");
    expect(viaREST.status).toBe(200);
    expect(((await viaREST.json()) as { artifacts: Found[] }).artifacts.map((artifact) => artifact.id)).toEqual([titled, inBody]);
  });

  test("never returns, ranks or quotes a page the caller cannot list, though it holds the words", async () => {
    env = buildEnv({ MEMBERS_PUBLISH: "true" });
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const cara = await person("cara@example.com", null);
    const own = await publish(ana.key, { title: "Mine", html: "<p>zebracorn migration notes</p>" });
    const bens = await publish(ben.key, { title: "Ben's private", html: "<p>zebracorn salary figures</p>" });
    const bensOrg = await publish(ben.key, { title: "Ben's org page", html: "<p>zebracorn for everyone</p>", visibility: "org" });
    const carasPublic = await publish(cara.key, { title: "Cara's public page", html: "<p>zebracorn launch plan</p>", visibility: "public" });
    const trashed = await publish(ana.key, { title: "Gone", html: "<p>zebracorn in the trash</p>" });
    await tool(ana.key, "delete_artifact", { artifact_id: trashed });

    const results = await search(ana.key, "zebracorn");
    expect(results.artifacts.map((artifact) => artifact.id).sort()).toEqual([bensOrg, own].sort());
    expect(results.next_cursor).toBeNull();
    expect(JSON.stringify(results)).not.toMatch(/salary|launch plan|in the trash/);
    expect(await found(ana.key, "salary")).toEqual([]);
    expect(await found(ana.key, "zebracorn", { scope: "mine" })).toEqual([own]);
    expect(await found(ana.key, "zebracorn", { scope: "trash" })).toEqual([trashed]);
    expect((await found(ben.key, "zebracorn")).sort()).toEqual([bens, bensOrg].sort());
    expect(await found(cara.key, "zebracorn")).toEqual([carasPublic]);
    expect(await found(cara.key, "salary")).toEqual([]);
    // Sharing it is what makes it findable.
    await tool(ben.key, "share_resource", { resource_type: "artifact", resource_id: bens, principal: { email: "ana@string.example" }, role: "viewer" });
    expect(await found(ana.key, "salary")).toEqual([bens]);
    expect(await found(ana.key, "salary", { scope: "shared" })).toEqual([bens]);
  });

  test("lets an agent find only what its grants reach, in a project and the ones inside it", async () => {
    const ana = await person("ana@string.example", "team");
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const nested = await tool(ana.key, "create_project", { name: "Weekly", parent_id: reports.id });
    const elsewhere = await tool(ana.key, "create_project", { name: "Elsewhere" });
    const report = await publish(ana.key, { title: "Q3 report", html: "<p>okapi sightings</p>", project_id: reports.id });
    const weekly = await publish(ana.key, { title: "Week 42", html: "<p>okapi count</p>", project_id: nested.id });
    await publish(ana.key, { title: "Hidden", html: "<p>okapi secrets</p>", project_id: elsewhere.id });
    const agent = await tool(ana.key, "create_agent", { name: "Claude", agent_type: "claude" });
    const minted = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "read", canActAs: false, createdBy: ana.id, expiresAt: null }, NOW());
    await tool(ana.key, "share_resource", { resource_type: "project", resource_id: reports.id, principal: { principal_id: agent.id }, role: "viewer" });

    expect((await found(minted!.secret, "okapi")).sort()).toEqual([report, weekly].sort());
    expect(await found(minted!.secret, "secrets")).toEqual([]);
    expect(await found(minted!.secret, "okapi", { project_id: reports.id, include_children: false })).toEqual([report]);
    expect((await callTool(minted!.secret, "search_artifacts", { query: "okapi", project_id: elsewhere.id })).content[0].text).toBe(
      `No such project, or you cannot see it. The person who made this agent can give it a role on project ${elsewhere.id} at ${APP}/agents/${agent.id}`
    );
  });

  test("follows every publish, restore, retitle, delete and purge", async () => {
    const ana = await person("ana@string.example", "team");
    const id = await publish(ana.key, { title: "Draft", html: "<p>alpha version</p>" });
    expect(await found(ana.key, "alpha")).toEqual([id]);

    await publish(ana.key, { artifact_id: id, html: "<p>bravo version</p>" });
    expect(await found(ana.key, "alpha")).toEqual([]);
    expect(await found(ana.key, "bravo")).toEqual([id]);

    await tool(ana.key, "restore_version", { artifact_id: id, version: 1 });
    expect(await found(ana.key, "alpha")).toEqual([id]);
    expect(await found(ana.key, "bravo")).toEqual([]);

    await tool(ana.key, "update_artifact_settings", { artifact_id: id, title: "Charlie plan" });
    expect(await found(ana.key, "charlie")).toEqual([id]);
    expect(await found(ana.key, "draft")).toEqual([]);

    await tool(ana.key, "delete_artifact", { artifact_id: id });
    expect(await found(ana.key, "alpha")).toEqual([]);
    expect(await found(ana.key, "alpha", { scope: "trash" })).toEqual([id]);
    await tool(ana.key, "purge_artifact", { artifact_id: id });
    await runJobs(assertConfig(env), new Date(Date.now() + 60_000), [PURGE_TRASH]);
    expect(await env.STORE.query("SELECT artifact_id FROM artifact_text")).toEqual([]);
  });

  test("reads index.html and the other pages, Markdown, text and CSV files, and nothing else", async () => {
    const ana = await person("ana@string.example", "team");
    const files = [
      { path: "index.html", content: "<p>entry</p>" },
      { path: "docs/guide.md", content: "# Guide\n\nmarmot habits" },
      { path: "data.csv", content: "animal,count\nnarwhal,3" },
      { path: "app.js", content: "const wombat = 1;" },
      { path: "big.html", content: `<p>${"capybara ".repeat(120_000)}</p>` }
    ];
    const id = await publish(ana.key, { title: "Site", files });
    expect(await found(ana.key, "marmot")).toEqual([id]);
    expect(await found(ana.key, "narwhal")).toEqual([id]);
    expect(await found(ana.key, "wombat")).toEqual([]);
    expect(await found(ana.key, "capybara")).toEqual([]);
  });

  test("needs every word, unless match is any, finds longer words a word starts, and ignores case and punctuation", async () => {
    const ana = await person("ana@string.example", "team");
    const both = await publish(ana.key, { title: "One", html: "<p>Lighthouse keeper's quarterly logbook</p>" });
    const one = await publish(ana.key, { title: "Two", html: "<p>A lighthouse, a ship, a storm, a harbour and a crew</p>" });
    await publish(ana.key, { title: "Three", html: "<p>Nothing related</p>" });

    expect(await found(ana.key, "lighthouse logbook")).toEqual([both]);
    expect(await found(ana.key, "lighthouse logbook", { match: "any" })).toEqual([both, one]);
    expect(await found(ana.key, "LIGHT-HOUSE?")).toEqual([]);
    expect((await found(ana.key, "LIGHTHOUSE!")).sort()).toEqual([both, one].sort());
    expect(await found(ana.key, "quart log")).toEqual([both]);
  });

  test("finds hosts, email addresses, paths and numbers by their parts, on every store alike", async () => {
    const ana = await person("ana@string.example", "team");
    const id = await publish(ana.key, { title: "Runbook", html: "<p>Deploy api.example.com, write to ops@example.org, read /var/log/app.log, run version 2.5.1 at 3.50 USD</p>" });
    for (const query of ["api.example.com", "example", "ops@example.org", "/var/log/app.log", "app.log", "2.5.1", "3.50"]) {
      expect({ query, found: await found(ana.key, query) }).toEqual({ query, found: [id] });
    }
  });

  test("pages through results by rank with an opaque cursor", async () => {
    const ana = await person("ana@string.example", "team");
    for (const title of ["First", "Second", "Third"]) await publish(ana.key, { title, html: "<p>pangolin</p>" });
    const first = await search(ana.key, "pangolin", { limit: 2 });
    expect(first.artifacts.map((artifact) => artifact.rank)).toEqual([1, 2]);
    const second = await search(ana.key, "pangolin", { limit: 2, cursor: first.next_cursor });
    expect(second.artifacts.map((artifact) => artifact.rank)).toEqual([3]);
    expect(second.next_cursor).toBeNull();
    expect(new Set([...first.artifacts, ...second.artifacts].map((artifact) => artifact.id)).size).toBe(3);

    const listCursor = (await tool(ana.key, "list_artifacts", { limit: 1 })).next_cursor;
    for (const cursor of ["nope", listCursor]) expect(await refusal(ana.key, "search_artifacts", { query: "pangolin", cursor })).toBe("cursor is not one this server returned");
  });

  test("refuses a query without words or too long, and arguments it does not take", async () => {
    const ana = await person("ana@string.example", "team");
    expect(await refusal(ana.key, "search_artifacts", {})).toBe("query is required");
    expect(await refusal(ana.key, "search_artifacts", { query: "!!! ???" })).toBe("query needs a word to search for: letters or digits");
    expect(await refusal(ana.key, "search_artifacts", { query: "a".repeat(1001) })).toBe("query is longer than 1000 characters");
    expect(await refusal(ana.key, "search_artifacts", { query: "x", match: "some" })).toBe("match must be one of all, any");
    expect(await refusal(ana.key, "search_artifacts", { query: "x", scope: "everything" })).toBe("scope must be one of all, mine, org, public, shared, trash");
    expect(await refusal(ana.key, "search_artifacts", { query: "x", limit: 51 })).toBe("limit must be a whole number from 1 to 50");
    const missing = await rest(ana.key, "/api/v1/search");
    expect(missing.status).toBe(400);
  });

  test("works with a read-only key, while list_artifacts' query still matches titles only", async () => {
    const ana = await person("ana@string.example", "team");
    const reader = await person("ana@string.example", "team", "read");
    const id = await publish(ana.key, { title: "Plain title", html: "<p>axolotl</p>" });
    expect(await found(reader.key, "axolotl")).toEqual([id]);
    expect((await tool(ana.key, "list_artifacts", { query: "axolotl" })).artifacts).toEqual([]);
    expect((await tool(ana.key, "list_artifacts", { query: "plain" })).artifacts.map((artifact: { id: string }) => artifact.id)).toEqual([id]);
  });

  test("shows no snippet of a page an admin took down, which its owner still finds", async () => {
    const ana = await person("ana@string.example", "team");
    const id = await publish(ana.key, { title: "Reported", html: "<p>flamingo phishing form</p>" });
    await env.STORE.run("UPDATE artifacts SET taken_down_at = ?, takedown_reason = 'phishing' WHERE id = ?", [NOW(), id]);
    const [hit] = (await search(ana.key, "flamingo")).artifacts as (Found & { taken_down: unknown })[];
    expect(hit).toMatchObject({ id, snippet: null, taken_down: { reason: "phishing" } });
  });
});

describe("the gallery's search box", () => {
  test("searches what pages say and shows each match escaped", async () => {
    const ana = await person("ana@string.example", "team");
    await publish(ana.key, { title: "Sales deck", html: "<p>The ocelot &lt;img src=x onerror=alert(1)&gt; pitch &amp; numbers</p>" });
    await publish(ana.key, { title: "Other", html: "<p>Nothing</p>" });
    const html = await page("/?q=ocelot", ana.cookie);
    expect(html).toContain('placeholder="Search pages and titles"');
    expect(html).toContain("Sales deck");
    expect(html).not.toContain(">Other<");
    expect(html).toContain('<p class="snippet">The <mark>ocelot</mark>');
    expect(html).not.toContain("<img src=x");
    expect(await page("/?q=%3F%3F", ana.cookie)).toContain("No artifacts match “??”.");
  });

  test("also lists, on the first page, titles holding the query that search misses, and searches titles for a query too long to search", async () => {
    const ana = await person("ana@string.example", "team");
    const dashboard = await publish(ana.key, { title: "Q3 Dashboard", html: "<p>Charts</p>" });
    const waiting = await publish(ana.key, { title: "Not indexed yet", html: "<p>Charts</p>" });
    await env.STORE.run("DELETE FROM artifact_text WHERE artifact_id = ?", [waiting]);
    expect(await found(ana.key, "board")).toEqual([]);
    expect(await page("/?q=board", ana.cookie)).toContain(`href="/a/${dashboard}"`);
    expect(await page("/?q=indexed", ana.cookie)).toContain(`href="/a/${waiting}"`);
    const long = await send(new Request(`${APP}/?q=${"Dashboard ".repeat(110)}`, { headers: { cookie: ana.cookie } }));
    expect(long.status).toBe(200);
  });

  test("finds a title past the 50 bytes D1 takes in a LIKE pattern, beside what search finds", async () => {
    const ana = await person("ana@string.example", "team");
    const title = "Quarterly revenue by region and product line, 2026";
    const report = await publish(ana.key, { title, html: "<p>Charts</p>" });
    const wide = await publish(ana.key, { title: "四半期売上報告書と来期の見通し、地域別", html: "<p>Charts</p>" });
    for (const [query, id] of [[title, report], [`${title} `.repeat(4).trim(), null], ["四半期売上報告書と来期の見通し、地域", wide]]) {
      const response = await send(new Request(`${APP}/?${new URLSearchParams({ q: query! })}`, { headers: { cookie: ana.cookie } }));
      expect({ query, status: response.status }).toEqual({ query, status: 200 });
      if (id) expect(await response.text()).toContain(`href="/a/${id}"`);
    }
  });
});

describe("a database a person has not migrated to 0017 yet", () => {
  test("answers search not enabled yet, indexes nothing, searches titles in the gallery, and is indexed once migrated", async () => {
    env = buildEnv({}, "0017");
    const ana = await person("ana@string.example", "team");
    const id = await publish(ana.key, { title: "Fruit stand", html: "<p>kumquat prices</p>" });
    expect(await refusal(ana.key, "search_artifacts", { query: "kumquat" })).toBe(NOT_ENABLED);
    const viaREST = await rest(ana.key, "/api/v1/search?q=kumquat");
    expect(viaREST.status).toBe(503);
    expect(await viaREST.json()).toEqual({ error: { message: NOT_ENABLED, code: "not_enabled" } });
    const gallery = await page("/?q=fruit", ana.cookie);
    expect(gallery).toContain('placeholder="Search titles"');
    expect(gallery).toContain("Fruit stand");
    expect(await runJobs(assertConfig(env), new Date(), [INDEX_TEXT])).toEqual({ "index-text": { skipped: "migration 0017_artifact_text.sql is not applied" } });

    await applyMigrationTo(env.STORE, "0017_artifact_text.sql");
    expect(await found(ana.key, "kumquat")).toEqual([]);
    expect(await runJobs(assertConfig(env), new Date(), [INDEX_TEXT])).toEqual({ "index-text": { stale: 1, indexed: 1 } });
    expect(await found(ana.key, "kumquat")).toEqual([id]);
    const later = await publish(ana.key, { title: "Later", html: "<p>kumquat jam</p>" });
    expect((await found(ana.key, "kumquat")).sort()).toEqual([id, later].sort());
    expect(await runJobs(assertConfig(env), new Date(), [INDEX_TEXT])).toEqual({ "index-text": { stale: 0, indexed: 0 } });
  });

  test("the gallery finds a title past the 50 bytes D1 takes in a LIKE pattern", async () => {
    env = buildEnv({}, "0017");
    const ana = await person("ana@string.example", "team");
    const id = await publish(ana.key, { title: "Fruit stand prices for the week of 19 October 2026", html: "<p>plums</p>" });
    expect(await page(`/?${new URLSearchParams({ q: "fruit stand prices for the week of 19 October 2026" })}`, ana.cookie)).toContain(`href="/a/${id}"`);
  });
});

describe("the index-text job", () => {
  test("indexes artifacts whose row is missing or behind, the trash included, and nothing purged", async () => {
    const ana = await person("ana@string.example", "team");
    const missing = await publish(ana.key, { title: "Missing", html: "<p>tapir one</p>" });
    const behind = await publish(ana.key, { title: "Behind", html: "<p>tapir two</p>" });
    const trashed = await publish(ana.key, { title: "Trashed", html: "<p>tapir three</p>" });
    const purged = await publish(ana.key, { title: "Purged", html: "<p>tapir four</p>" });
    await tool(ana.key, "delete_artifact", { artifact_id: trashed });
    await tool(ana.key, "purge_artifact", { artifact_id: purged });
    await runJobs(assertConfig(env), new Date(Date.now() + 60_000), [PURGE_TRASH]);
    await env.STORE.run("DELETE FROM artifact_text WHERE artifact_id IN (?, ?)", [missing, trashed]);
    await env.STORE.run("UPDATE artifact_text SET version = 0, body = 'stale' WHERE artifact_id = ?", [behind]);

    expect(await runJobs(assertConfig(env), new Date(), [INDEX_TEXT])).toEqual({ "index-text": { stale: 3, indexed: 3 } });
    expect((await found(ana.key, "tapir")).sort()).toEqual([behind, missing].sort());
    expect(await found(ana.key, "tapir", { scope: "trash" })).toEqual([trashed]);
    expect(await env.STORE.query("SELECT artifact_id, version, title FROM artifact_text ORDER BY title")).toEqual([
      { artifact_id: behind, version: 1, title: "Behind" },
      { artifact_id: missing, version: 1, title: "Missing" },
      { artifact_id: trashed, version: 1, title: "Trashed" }
    ]);
  });

  test("indexes an artifact whose files cannot be read by its title alone, so it holds nothing else up", async () => {
    const ana = await person("ana@string.example", "team");
    const id = await publish(ana.key, { title: "Unreadable notes", html: "<p>wombat</p>" });
    await env.STORE.run("DELETE FROM artifact_text WHERE artifact_id = ?", [id]);
    const reads = spyOn(env.FILES, "get").mockImplementation(() => Promise.reject(new Error("storage is down")));
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await runJobs(assertConfig(env), new Date(), [INDEX_TEXT])).toEqual({ "index-text": { stale: 1, indexed: 1 } });
      expect(logged.mock.calls.map(([line]) => JSON.parse(String(line)).message)).toEqual(["reading text to index failed; indexing the title alone"]);
    } finally {
      reads.mockRestore();
      logged.mockRestore();
    }
    expect(await found(ana.key, "unreadable")).toEqual([id]);
    expect(await found(ana.key, "wombat")).toEqual([]);
  });

  test("leaves the row a service publish wrote for someone, and indexes what it publishes for them", async () => {
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
    const forCara = { "x-act-as": "cara@example.com" };
    const id = await publish(delegated, { title: "Cara's report", html: "<p>quokka census</p>" }, forCara);
    const cara = await person("cara@example.com", null);
    expect(await found(cara.key, "quokka")).toEqual([id]);
    expect(await runJobs(assertConfig(env), new Date(), [INDEX_TEXT])).toEqual({ "index-text": { stale: 0, indexed: 0 } });
  });
});
