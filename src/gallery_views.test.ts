import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { base64URLEncode } from "./crypto_helpers";
import { createSession, mintAgentKey, mintKey, recordSignIn } from "./identity";
import type { KeyLimits } from "./restrictions";
import { insertRows, type Store } from "./store/store";
import { APP, applyMigrationTo, buildEnv, FakeContext } from "./testing/fakes";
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
const DAY_MS = 86_400_000;

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const NOT_ENABLED = "Analytics are not enabled yet: this server's database is waiting for migration 0018_views.sql";
const OTHER_ORDER = "cursor is from a listing in another order: send the sort it came with, or leave cursor out to start again";

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };
type Listed = { id: string; title: string; analytics?: { days: number; views: number; unique_viewers: number } };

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

const rest = (secret: string, path: string) => send(new Request(`${APP}${path}`, { headers: { authorization: `Bearer ${secret}` } }));

function open(path: string, options: { cookie?: string; ip?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = { "user-agent": CHROME };
  if (options.cookie) headers.cookie = options.cookie;
  if (options.ip) headers["cf-connecting-ip"] = options.ip;
  return send(new Request(`${APP}${path}`, { headers }));
}

const gallery = async (who: Person, query = "") => (await open(`/${query}`, { cookie: who.cookie })).text();

async function publish(who: Person, title: string, visibility = "org", projectID?: string): Promise<string> {
  return (await tool(who.key, "publish_artifact", { title, html: `<p>${title}</p>`, visibility, ...(projectID ? { project_id: projectID } : {}) })).id;
}

/** Updated `minutes` minutes ago, so the newest-first tie-break is known. */
const updatedAgo = (id: string, minutes: number) => env.STORE.run("UPDATE artifacts SET updated_at = ? WHERE id = ?", [new Date(Date.now() - minutes * 60_000).toISOString(), id]);

/** `count` views of `id`, each by an anonymous visitor of its own, `daysAgo` days back. */
async function viewed(id: string, count: number, daysAgo = 0): Promise<void> {
  const at = new Date(Date.now() - daysAgo * DAY_MS).toISOString();
  const rows = [...Array(count).keys()].map((n) => [`vw_${id}_${daysAgo}_${n}`, id, 1, null, `visitor-${n}`, at, null, "Chrome"]);
  if (rows.length > 0) await env.STORE.batch(insertRows("views", ["id", "artifact_id", "version", "viewer_id", "anon_hash", "at", "referrer_host", "ua_family"], rows));
}

/** What each card of a gallery page says of its views, by title: null on a card that says nothing. */
function viewLines(html: string): Record<string, string | null> {
  const lines: Record<string, string | null> = {};
  for (const [card] of html.matchAll(/<li class="card">[\s\S]*?<\/li>/g)) {
    const title = card.match(/<h3><a href="[^"]+">([^<]+)<\/a><\/h3>/)?.[1];
    if (title) lines[title] = card.match(/<span title="Last 30 days">([^<]+)<\/span>/)?.[1] ?? null;
  }
  return lines;
}

const cardTitles = (html: string) => [...html.matchAll(/<li class="card">\s*<div class="card-head"><h3><a href="[^"]+">([^<]+)<\/a>/g)].map((match) => match[1]);

const counted = (listing: { artifacts: Listed[] }) => Object.fromEntries(listing.artifacts.map((artifact) => [artifact.title, artifact.analytics ?? null]));

async function walk(secret: string, args: Record<string, unknown>): Promise<string[]> {
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const listing: { artifacts: Listed[]; next_cursor: string | null } = await tool(secret, "list_artifacts", { ...args, limit: 1, ...(cursor ? { cursor } : {}) });
    seen.push(...listing.artifacts.map((artifact) => artifact.title));
    cursor = listing.next_cursor;
  } while (cursor);
  return seen;
}

/** env.STORE, counting the values each statement binds and the statements whose SQL matches `pattern`. */
function countingStore(pattern: RegExp): { most: () => number; matched: () => number } {
  let most = 0;
  let matched = 0;
  const store = env.STORE as Store;
  const count = (sql: string, params: unknown[] = []) => {
    most = Math.max(most, params.length);
    if (pattern.test(sql)) matched++;
  };
  env.STORE = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property === "batch") return (statements: { sql: string; params: unknown[] }[]) => (statements.forEach((one) => count(one.sql, one.params)), value.call(target, statements));
      if (property === "query" || property === "first" || property === "run") return (sql: string, params?: unknown[]) => (count(sql, params), value.call(target, sql, params));
      return value.bind(target);
    }
  });
  return { most: () => most, matched: () => matched };
}

describe("views on gallery rows", () => {
  test("an owner sees each page's views and unique viewers over 30 days, as its Analytics menu counts them, and its viewers see none", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const cy = await person("cy@string.example", "team");
    const report = await publish(ana, "Q4 report", "public");
    await publish(ana, "Quiet page");
    await open(`/a/${report}`, { cookie: ben.cookie });
    await open(`/a/${report}`, { cookie: ben.cookie });
    await open(`/a/${report}`, { cookie: cy.cookie });
    await open(`/a/${report}`, { ip: "203.0.113.7" });
    // The owner's own look is a view; one from before the 30 days is not counted.
    await open(`/a/${report}`, { cookie: ana.cookie });
    await viewed(report, 5, 31);

    expect(viewLines(await gallery(ana))).toEqual({ "Quiet page": "No views", "Q4 report": "5 views · 4 people" });
    const menu = await (await open(`/a/${report}`, { cookie: ana.cookie })).text();
    expect(menu).toContain("<span>Views</span><b>5</b>");
    expect(menu).toContain("<span>Unique viewers</span><b>4</b>");
    expect(viewLines(await gallery(ben, "?tab=org"))).toEqual({ "Quiet page": null, "Q4 report": null });

    expect(counted(await tool(ana.key, "list_artifacts", {}))).toEqual({
      "Quiet page": { days: 30, views: 0, unique_viewers: 0 },
      "Q4 report": { days: 30, views: 6, unique_viewers: 4 }
    });
    expect(counted(await tool(ben.key, "list_artifacts", {}))).toEqual({ "Quiet page": null, "Q4 report": null });
    const viaREST = (await (await rest(ana.key, "/api/v1/artifacts?scope=mine")).json()) as { artifacts: Listed[] };
    expect(counted(viaREST)["Q4 report"]).toEqual({ days: 30, views: 6, unique_viewers: 4 });

    await viewed(report, 9_995);
    expect(viewLines(await gallery(ana))["Q4 report"]).toBe("10.0K views · 9,999 people");
  });

  test("shows them to the owner only, never to an admin by a grant or a folder", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const cy = await person("cy@string.example", "team");
    const share = (resource_type: string, resource_id: string, who: { email?: string; principal_id?: string }, role: string) =>
      tool(ana.key, "share_resource", { resource_type, resource_id, principal: who, role });

    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    await share("project", reports.id, { email: cy.email }, "admin");
    const ids = {
      adminGrant: await publish(ana, "Admin grant", "private"),
      inReports: await publish(ana, "In Reports", "private", reports.id),
      orgPage: await publish(ana, "Org page")
    };
    await share("artifact", ids.adminGrant, { email: ben.email }, "admin");
    for (const id of Object.values(ids)) await viewed(id, 2);
    const two = { days: 30, views: 2, unique_viewers: 2 };
    const read = async (who: Person) => counted(await tool(who.key, "list_artifacts", { limit: 100 }));

    expect(await read(ana)).toEqual({ "Org page": two, "In Reports": two, "Admin grant": two });
    expect(viewLines(await gallery(ben, "?tab=shared"))).toEqual({ "Admin grant": null });
    expect(await read(ben)).toEqual({ "Org page": null, "Admin grant": null });
    expect(await read(cy)).toEqual({ "Org page": null, "In Reports": null });

    // An agent reads the views of what it made, never of what it was granted, even by its sponsor's own page.
    const agent = await tool(ben.key, "create_agent", { name: "Claude", agent_type: "claude" });
    const minted = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "read", canActAs: false, createdBy: ben.id, expiresAt: null }, NOW());
    if (!minted) throw new Error("no agent key");
    await share("artifact", ids.adminGrant, { principal_id: agent.id }, "admin");
    const benOwn = await publish(ben, "Ben's page", "private");
    await tool(ben.key, "share_resource", { resource_type: "artifact", resource_id: benOwn, principal: { principal_id: agent.id }, role: "admin" });
    await viewed(benOwn, 1);
    expect(counted(await tool(minted.secret, "list_artifacts", {}))).toEqual({ "Ben's page": null, "Admin grant": null });
    expect(counted(await tool(ben.key, "list_artifacts", {}))).toMatchObject({ "Ben's page": { days: 30, views: 1, unique_viewers: 1 } });

    // The Most viewed order agrees with what each row shows: what they may read first, by views, then the rest.
    for (const [who, readable] of [
      [ana.key, ["Admin grant", "In Reports", "Org page"]],
      [ben.key, ["Ben's page"]],
      [cy.key, []],
      [minted.secret, []]
    ] as const) {
      const listing: { artifacts: Listed[] } = await tool(who, "list_artifacts", { sort: "views", limit: 100 });
      const withViews = listing.artifacts.filter((artifact) => artifact.analytics).map((artifact) => artifact.title);
      expect(listing.artifacts.slice(0, withViews.length).map((artifact) => artifact.title)).toEqual(withViews);
      expect(new Set(withViews)).toEqual(new Set(readable));
    }
  });

  test("never shows in the trash or on a taken-down page", async () => {
    const ana = await person("ana@string.example", "team");
    const gone = await publish(ana, "Deleted");
    const down = await publish(ana, "Taken down");
    await publish(ana, "Kept");
    for (const id of [gone, down]) await viewed(id, 3);
    await tool(ana.key, "delete_artifact", { artifact_id: gone });
    await env.STORE.run("UPDATE artifacts SET taken_down_at = ?, takedown_reason = ? WHERE id = ?", [NOW(), "spam", down]);

    expect(counted(await tool(ana.key, "list_artifacts", { scope: "trash", sort: "views" }))).toEqual({ Deleted: null });
    expect(counted(await tool(ana.key, "list_artifacts", { sort: "views" }))).toEqual({ Kept: { days: 30, views: 0, unique_viewers: 0 }, "Taken down": null });
    expect(viewLines(await gallery(ana))).toEqual({ "Taken down": null, Kept: "No views" });
    const trash = await gallery(ana, "?tab=trash&sort=views");
    expect(trash).not.toContain("Last 30 days");
    expect(trash).not.toContain("Most viewed");
    expect(trash).toContain('<option value="updated" selected>Last updated</option>');
  });
});

describe("the Most viewed order", () => {
  test("lists what the caller may read by its views, ties newest first, then the rest newest first, paged without repeating or skipping one", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const ids: Record<string, string> = {};
    for (const [title, who, minutes, views] of [
      ["Old", ana, 50, 5],
      ["Tied older", ana, 40, 2],
      ["Tied newer", ana, 30, 2],
      ["Unseen", ana, 20, 0],
      ["By Ben", ben, 10, 9]
    ] as const) {
      ids[title] = await publish(who, title);
      await updatedAgo(ids[title], minutes);
      await viewed(ids[title], views);
    }
    await viewed(ids.Unseen, 50, 31);

    expect(await walk(ana.key, { sort: "views" })).toEqual(["Old", "Tied newer", "Tied older", "Unseen", "By Ben"]);
    // Ana's pages stay in the order they were changed for Ben, however often they were viewed.
    expect(await walk(ben.key, { sort: "views" })).toEqual(["By Ben", "Unseen", "Tied newer", "Tied older", "Old"]);
    const page = (await (await rest(ana.key, "/api/v1/artifacts?sort=views&limit=2")).json()) as { artifacts: Listed[]; next_cursor: string };
    expect(page.artifacts.map((artifact) => artifact.title)).toEqual(["Old", "Tied newer"]);
    const next = (await (await rest(ana.key, `/api/v1/artifacts?sort=views&limit=2&cursor=${page.next_cursor}`)).json()) as { artifacts: Listed[] };
    expect(next.artifacts.map((artifact) => artifact.title)).toEqual(["Tied older", "Unseen"]);

    expect(await refusal(ana.key, "list_artifacts", { cursor: page.next_cursor })).toBe(OTHER_ORDER);
    const newest = await tool(ana.key, "list_artifacts", { limit: 1 });
    expect(await refusal(ana.key, "list_artifacts", { sort: "views", cursor: newest.next_cursor })).toBe(OTHER_ORDER);
    const forged = base64URLEncode(new TextEncoder().encode(JSON.stringify(["many", ids.Old, "views"])));
    expect(await refusal(ana.key, "list_artifacts", { sort: "views", cursor: forged })).toBe("cursor is not one this server returned");

    const html = await gallery(ana, "?tab=org&sort=views");
    expect(html).toContain('<option value="views" selected>Most viewed</option>');
    expect(cardTitles(html)).toEqual(["Old", "Tied newer", "Tied older", "Unseen", "By Ben"]);
    expect(cardTitles(await gallery(ben, "?tab=org&sort=views"))).toEqual(["By Ben", "Unseen", "Tied newer", "Tied older", "Old"]);

    // Views that come in while someone pages move nothing past the cursor: it keeps the moment its first page was read.
    await viewed(ids.Unseen, 100);
    const later = (await (await rest(ana.key, `/api/v1/artifacts?sort=views&limit=2&cursor=${page.next_cursor}`)).json()) as { artifacts: Listed[] };
    expect(later.artifacts.map((artifact) => artifact.title)).toEqual(["Tied older", "Unseen"]);
    expect((await walk(ana.key, { sort: "views" }))[0]).toBe("Unseen");
  });

  test("pages the gallery 48 at a time with Next", async () => {
    env = buildEnv({ KEY_WRITES_PER_MINUTE: "1000" });
    const ana = await person("ana@string.example", "team");
    for (let index = 0; index < 49; index++) await viewed(await publish(ana, `Page ${index}`), index);
    const first = await gallery(ana, "?sort=views");
    expect(cardTitles(first)).toHaveLength(48);
    expect(cardTitles(first)[0]).toBe("Page 48");
    const next = first.match(/<a class="next" href="([^"]+)">Next →<\/a>/)?.[1].replace(/&amp;/g, "&");
    expect(next).toBeTruthy();
    expect(cardTitles(await (await open(next ?? "", { cookie: ana.cookie })).text())).toEqual(["Page 0"]);
  });
});

describe("recent activity", () => {
  test("orders updates and live shares to the viewer across pages, including shares of ancestor folders", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const cam = await person("cam@string.example", "team");
    const own = await publish(ana, "Own update");
    const direct = await publish(ben, "Direct share", "private");
    const parent = (await tool(ben.key, "create_project", { name: "Shared parent" })).id;
    const child = (await tool(ben.key, "create_project", { name: "Child", parent_id: parent })).id;
    const inherited = await publish(ben, "Folder share", "private", child);
    const other = await publish(ben, "Shared with someone else");
    const expired = await publish(ben, "Expired share");
    const revoked = await publish(ben, "Revoked share");
    const hidden = await publish(ben, "Hidden", "private");
    for (const id of [direct, inherited, other, expired, revoked, hidden]) await updatedAgo(id, 90);
    await updatedAgo(own, 10);
    for (const [resource_type, resource_id, recipient] of [
      ["artifact", direct, ana], ["project", parent, ana], ["artifact", other, cam],
      ["artifact", expired, ana], ["artifact", revoked, ana]
    ] as const) {
      await tool(ben.key, "share_resource", { resource_type, resource_id, principal: { principal_id: recipient.id }, role: "viewer" });
    }
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    await env.STORE.run("UPDATE grants SET created_at = ? WHERE resource_id = ?", [minutesAgo(5), direct]);
    await env.STORE.run("UPDATE grants SET created_at = ? WHERE resource_id = ?", [minutesAgo(3), parent]);
    await env.STORE.run("UPDATE grants SET expires_at = ? WHERE resource_id = ?", [minutesAgo(1), expired]);
    await env.STORE.run("UPDATE grants SET revoked_at = ? WHERE resource_id = ?", [minutesAgo(1), revoked]);

    const order = await walk(ana.key, { sort: "recent" });
    expect(order.slice(0, 3)).toEqual(["Folder share", "Direct share", "Own update"]);
    expect(order).toHaveLength(6);
    expect(order).not.toContain("Hidden");
    expect(cardTitles(await gallery(ana))).toEqual(order);
    expect(cardTitles(await gallery(ana, "?tab=shared"))).toEqual(["Folder share", "Direct share"]);
    expect(await gallery(ana)).not.toContain("Admin · shared by ana");
    await updatedAgo(own, 1);
    expect((await walk(ana.key, { sort: "recent" }))[0]).toBe("Own update");
    expect((await rest(ana.key, "/api/v1/artifacts?sort=recent&limit=1")).status).toBe(200);
  });
});

describe("one query a page", () => {
  test("reads every row's figures with one query for the gallery's 48, and a listing of 100 binds at most 100 values a statement", async () => {
    env = buildEnv({ KEY_WRITES_PER_MINUTE: "1000" });
    const ana = await person("ana@string.example", "team");
    const folders: string[] = [];
    for (let index = 0; index < 25; index++) folders.push((await tool(ana.key, "create_project", { name: `F${index}` })).id);
    for (let index = 0; index < 101; index++) await viewed(await publish(ana, `Page ${index}`, "org", folders[index % 25]), 1);
    const agent = await tool(ana.key, "create_agent", { name: "Claude", agent_type: "claude" });
    for (const folder of folders) await tool(ana.key, "share_resource", { resource_type: "project", resource_id: folder, principal: { principal_id: agent.id }, role: "admin" });
    // An agent's key limited to the most folders binds the most values: its own rules, its sponsor's and the folders.
    const limits: KeyLimits = { tools: null, max_visibility: null, projects: folders };
    const minted = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "read", canActAs: false, createdBy: ana.id, expiresAt: null, limits }, NOW());
    if (!minted) throw new Error("no agent key");

    const store = countingStore(/FROM views v WHERE v\.artifact_id IN/);
    expect(cardTitles(await gallery(ana))).toHaveLength(48);
    expect(store.matched()).toBe(1);
    const listing: { artifacts: Listed[] } = await tool(ana.key, "list_artifacts", { limit: 100 });
    expect(listing.artifacts.filter((artifact) => artifact.analytics?.views === 1)).toHaveLength(100);
    expect(store.matched()).toBe(3);
    const ranked: { artifacts: Listed[]; next_cursor: string } = await tool(minted.secret, "list_artifacts", { sort: "views", owner: ana.email, query: "Page", limit: 100 });
    expect(ranked.artifacts).toHaveLength(100);
    expect(ranked.artifacts.filter((artifact) => artifact.analytics)).toHaveLength(0);
    await tool(minted.secret, "list_artifacts", { sort: "views", owner: ana.email, query: "Page", project_id: folders[0], limit: 100, cursor: ranked.next_cursor });
    expect(store.most()).toBeGreaterThan(50);
    expect(store.most()).toBeLessThanOrEqual(100);
  }, 30_000);
});

describe("before migration 0018", () => {
  test("no row shows views, the gallery offers no Most viewed, and list_artifacts refuses that sort until it is applied", async () => {
    env = buildEnv({}, "0018_views.sql");
    const ana = await person("ana@string.example", "team");
    await publish(ana, "Report");

    const html = await gallery(ana, "?tab=mine&sort=views");
    expect(html).not.toContain("Most viewed");
    expect(html).toContain('<option value="updated" selected>Last updated</option>');
    expect(viewLines(html)).toEqual({ Report: null });
    expect(counted(await tool(ana.key, "list_artifacts", {}))).toEqual({ Report: null });
    expect(await refusal(ana.key, "list_artifacts", { sort: "views" })).toBe(NOT_ENABLED);
    expect((await rest(ana.key, "/api/v1/artifacts?sort=views")).status).toBe(503);

    await applyMigrationTo(env.STORE, "0018_views.sql");
    expect(viewLines(await gallery(ana, "?sort=views"))).toEqual({ Report: "No views" });
    expect(counted(await tool(ana.key, "list_artifacts", { sort: "views" }))).toEqual({ Report: { days: 30, views: 0, unique_viewers: 0 } });
  });
});
