import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { base64URLEncode } from "./crypto_helpers";
import { createService, createSession, mintAgentKey, mintKey, recordSignIn } from "./identity";
import { migrationNames } from "./migrate";
import { APP, applyMigrationTo, buildEnv, FakeContext, readOnlyRefused } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const NO_SUCH_ARTIFACT = "No such artifact, or you cannot see it";
const NO_SUCH_PROJECT = "No such project, or you cannot see it";
const NOT_ENABLED = "Favorites are not enabled yet";
const OTHER_ORDER = "cursor is from a listing in another order: send the sort it came with, or leave cursor out to start again";

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };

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

/** A tool call that has to succeed. */
async function tool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<any> {
  const result = await callTool(secret, name, args, headers);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

/** A tool call that has to fail, returning why. */
async function refusal(secret: string, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await callTool(secret, name, args);
  expect({ name, isError: result.isError }).toEqual({ name, isError: true });
  return result.content[0].text;
}

function rest(secret: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return send(
    new Request(`${APP}${path}`, {
      method,
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  );
}

const page = async (path: string, cookie: string) => (await send(new Request(`${APP}${path}`, { headers: { cookie } }))).text();
const post = (path: string, cookie: string, fields: Record<string, string>) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { cookie, origin: APP }, body: new URLSearchParams(fields) }));

const titles = (result: { artifacts: { title: string }[] }) => result.artifacts.map((artifact) => artifact.title);
const names = (result: { projects: { name: string }[] }) => result.projects.map((project) => project.name);
const star = (secret: string, type: string, id: string) => tool(secret, "favorite_resource", { resource_type: type, resource_id: id });
const unstar = (secret: string, type: string, id: string) => tool(secret, "unfavorite_resource", { resource_type: type, resource_id: id });

/** The page titles and the folder names a gallery page lists, in order. */
function listedOn(html: string): { pages: string[]; folders: string[] } {
  return {
    pages: [...html.matchAll(/<h3><a href="\/a\/[\w-]+">([^<]+)<\/a><\/h3>/g)].map((match) => match[1]),
    folders: [...html.matchAll(/<li class="folder-card"><div class="card-head"><a href="[^"]+">([^<]+)<\/a>/g)].map((match) => match[1])
  };
}

async function agentOf(sponsor: Person): Promise<{ id: string; key: string }> {
  const agent = await tool(sponsor.key, "create_agent", { name: "Claude", agent_type: "claude" });
  const minted = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "write", canActAs: false, createdBy: sponsor.id, expiresAt: null }, NOW());
  if (!minted) throw new Error("no key minted");
  return { id: agent.id, key: minted.secret };
}

const share = (secret: string, type: string, id: string, principal: Record<string, string>, role: string) =>
  tool(secret, "share_resource", { resource_type: type, resource_id: id, principal, role });

describe("starring over MCP", () => {
  test("lists an artifact or a project under favorite: true for whoever starred it, until they unstar it", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const plan = await tool(ana.key, "publish_artifact", { title: "Plan", html: "x", visibility: "org" });
    const notes = await tool(ana.key, "publish_artifact", { title: "Notes", html: "x" });
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const weekly = await tool(ana.key, "create_project", { name: "Weekly", parent_id: reports.id });
    expect(plan.favorite).toBe(false);

    expect(await star(ana.key, "artifact", plan.id)).toEqual({ resource_type: "artifact", resource_id: plan.id, favorite: true });
    await star(ana.key, "artifact", plan.id);
    expect(await star(ana.key, "project", weekly.id)).toEqual({ resource_type: "project", resource_id: weekly.id, favorite: true });
    await star(ben.key, "artifact", plan.id);

    expect(titles(await tool(ana.key, "list_artifacts", { favorite: true }))).toEqual(["Plan"]);
    expect((await tool(ana.key, "list_artifacts", { sort: "title" })).artifacts.map((artifact: any) => [artifact.title, artifact.favorite])).toEqual([
      ["Notes", false],
      ["Plan", true]
    ]);
    expect((await tool(ana.key, "read_artifact", { artifact_id: plan.id })).favorite).toBe(true);
    expect((await tool(ana.key, "read_artifact", { artifact_id: notes.id })).favorite).toBe(false);
    expect((await tool(ana.key, "update_artifact_settings", { artifact_id: plan.id, title: "Plan v2" })).favorite).toBe(true);
    // Starred projects come from every level, and a parent_id narrows them to one.
    expect(names(await tool(ana.key, "list_projects", { favorite: true }))).toEqual(["Weekly"]);
    expect(names(await tool(ana.key, "list_projects", { favorite: true, parent_id: reports.id }))).toEqual(["Weekly"]);
    expect(names(await tool(ana.key, "list_projects", { favorite: true, parent_id: weekly.id }))).toEqual([]);
    expect((await tool(ana.key, "list_projects", { parent_id: reports.id })).projects.map((project: any) => [project.name, project.favorite])).toEqual([["Weekly", true]]);
    expect((await tool(ana.key, "read_project", { project_id: weekly.id })).favorite).toBe(true);
    expect((await tool(ana.key, "read_project", { project_id: reports.id })).favorite).toBe(false);

    // Stars are per person.
    expect(titles(await tool(ben.key, "list_artifacts", { favorite: true }))).toEqual(["Plan v2"]);
    expect(names(await tool(ben.key, "list_projects", { favorite: true }))).toEqual([]);
    expect((await tool(ben.key, "read_project", { project_id: weekly.id })).favorite).toBe(false);

    expect(await unstar(ana.key, "artifact", plan.id)).toEqual({ resource_type: "artifact", resource_id: plan.id, favorite: false });
    await unstar(ana.key, "artifact", plan.id);
    expect(titles(await tool(ana.key, "list_artifacts", { favorite: true }))).toEqual([]);
    expect(titles(await tool(ben.key, "list_artifacts", { favorite: true }))).toEqual(["Plan v2"]);

    // Every change is one event, recorded only when it changed something.
    const events = await env.STORE.query<{ action: string; actor_id: string; artifact_id: string | null; detail: string }>(
      "SELECT action, actor_id, artifact_id, detail FROM events WHERE action IN ('artifact.favorite', 'artifact.unfavorite', 'project.favorite', 'project.unfavorite') ORDER BY id"
    );
    expect(events.map((event) => [event.action, event.actor_id, event.artifact_id ?? JSON.parse(event.detail).project_id])).toEqual([
      ["artifact.favorite", ana.id, plan.id],
      ["project.favorite", ana.id, weekly.id],
      ["artifact.favorite", ben.id, plan.id],
      ["artifact.unfavorite", ana.id, plan.id]
    ]);
    expect(JSON.parse(events[0].detail)).toMatchObject({ surface: "mcp" });
  });

  test("takes what opening takes and a key that can write, and every refusal is an event", async () => {
    const ana = await person("ana@string.example", null);
    const cara = await person("cara@example.com", null);
    const reader = await person("ana@string.example", null, "read");
    const secret = await tool(ana.key, "publish_artifact", { title: "Secret", html: "x" });
    const folder = await tool(ana.key, "create_project", { name: "Private folder" });

    expect(await refusal(cara.key, "favorite_resource", { resource_type: "artifact", resource_id: secret.id })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(cara.key, "unfavorite_resource", { resource_type: "artifact", resource_id: secret.id })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(cara.key, "favorite_resource", { resource_type: "project", resource_id: folder.id })).toBe(NO_SUCH_PROJECT);
    expect(await refusal(cara.key, "favorite_resource", { resource_type: "artifact", resource_id: "art_missing" })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(reader.key, "favorite_resource", { resource_type: "artifact", resource_id: secret.id })).toBe(readOnlyRefused("favorite_resource"));
    expect(await refusal(reader.key, "unfavorite_resource", { resource_type: "project", resource_id: folder.id })).toBe(readOnlyRefused("unfavorite_resource"));
    expect(await refusal(ana.key, "favorite_resource", { resource_type: "org", resource_id: "team" })).toBe("resource_type must be one of artifact, project");
    expect(await refusal(ana.key, "favorite_resource", { resource_type: "artifact" })).toBe("resource_id is required");
    expect(await refusal(ana.key, "list_artifacts", { favorite: "yes" })).toBe("favorite must be true or false");
    expect(await refusal(ana.key, "list_projects", { favorite: 1 })).toBe("favorite must be true or false");

    const denied = await env.STORE.query<{ action: string; detail: string }>("SELECT action, detail FROM events WHERE action LIKE '%.denied' ORDER BY id");
    expect(denied.map((event) => [event.action, JSON.parse(event.detail).status])).toEqual([
      ["artifact.favorite.denied", 404],
      ["artifact.favorite.denied", 404],
      ["project.favorite.denied", 404],
      ["tool.call.denied", 403],
      ["tool.call.denied", 403]
    ]);
    expect(JSON.parse(denied[0].detail)).toMatchObject({ needs: "viewer", role: null });

    // A read-only key still lists what its holder starred.
    await star(ana.key, "artifact", secret.id);
    expect(titles(await tool(reader.key, "list_artifacts", { favorite: true }))).toEqual(["Secret"]);
  });

  test("an agent stars only what it was granted, keeps its own stars, and loses sight of them with its grant", async () => {
    const ana = await person("ana@string.example", null);
    const dashboards = await tool(ana.key, "create_project", { name: "Dashboards" });
    const kpis = await tool(ana.key, "publish_artifact", { title: "KPIs", html: "x", project_id: dashboards.id });
    const other = await tool(ana.key, "publish_artifact", { title: "Other", html: "x" });
    const agent = await agentOf(ana);
    await share(ana.key, "project", dashboards.id, { principal_id: agent.id }, "viewer");

    await star(agent.key, "artifact", kpis.id);
    await star(agent.key, "project", dashboards.id);
    expect(await refusal(agent.key, "favorite_resource", { resource_type: "artifact", resource_id: other.id })).toBe(
      `${NO_SUCH_ARTIFACT}. The person who made this agent can give it a role on artifact ${other.id} at ${APP}/agents/${agent.id}`
    );
    expect(await refusal(agent.key, "favorite_resource", { resource_type: "project", resource_id: "prj_default_team" })).toBe(
      `${NO_SUCH_PROJECT}. The person who made this agent can give it a role on project prj_default_team at ${APP}/agents/${agent.id}`
    );
    expect(titles(await tool(agent.key, "list_artifacts", { favorite: true }))).toEqual(["KPIs"]);
    expect(names(await tool(agent.key, "list_projects", { favorite: true }))).toEqual(["Dashboards"]);
    expect(titles(await tool(ana.key, "list_artifacts", { favorite: true }))).toEqual([]);

    await tool(ana.key, "unshare_resource", { resource_type: "project", resource_id: dashboards.id, principal: { principal_id: agent.id } });
    expect(titles(await tool(agent.key, "list_artifacts", { favorite: true }))).toEqual([]);
    expect(names(await tool(agent.key, "list_projects", { favorite: true }))).toEqual([]);
    await share(ana.key, "project", dashboards.id, { principal_id: agent.id }, "viewer");
    expect(titles(await tool(agent.key, "list_artifacts", { favorite: true }))).toEqual(["KPIs"]);
  });

  test("lists a public page starred from another organization under favorites only", async () => {
    const ana = await person("ana@string.example", null);
    const cara = await person("cara@example.com", null);
    const folder = await tool(ana.key, "create_project", { name: "Launch" });
    const open = await tool(ana.key, "publish_artifact", { title: "Launch checklist", html: "x", visibility: "public", project_id: folder.id });
    await star(cara.key, "artifact", open.id);

    for (const scope of ["all", "public"]) expect(titles(await tool(cara.key, "list_artifacts", { scope, favorite: true }))).toEqual(["Launch checklist"]);
    for (const scope of ["org", "shared", "mine"]) expect(titles(await tool(cara.key, "list_artifacts", { scope, favorite: true }))).toEqual([]);
    for (const scope of ["all", "public", "org"]) expect(titles(await tool(cara.key, "list_artifacts", { scope }))).toEqual([]);
    // How Ana's organization files it stays hidden from her.
    expect((await tool(cara.key, "list_artifacts", { favorite: true })).artifacts[0].project).toBeNull();

    await tool(ana.key, "update_artifact_settings", { artifact_id: open.id, visibility: "private" });
    expect(titles(await tool(cara.key, "list_artifacts", { favorite: true }))).toEqual([]);
    expect(await refusal(cara.key, "unfavorite_resource", { resource_type: "artifact", resource_id: open.id })).toBe(NO_SUCH_ARTIFACT);
  });

  test("a star stays on a page through the trash, and comes off one in it", async () => {
    const ana = await person("ana@string.example", null);
    const plan = await tool(ana.key, "publish_artifact", { title: "Plan", html: "x" });
    await star(ana.key, "artifact", plan.id);
    await tool(ana.key, "delete_artifact", { artifact_id: plan.id });
    expect(titles(await tool(ana.key, "list_artifacts", { favorite: true }))).toEqual([]);
    expect(titles(await tool(ana.key, "list_artifacts", { scope: "trash", favorite: true }))).toEqual(["Plan"]);
    expect(await refusal(ana.key, "favorite_resource", { resource_type: "artifact", resource_id: plan.id })).toContain("This artifact was deleted on");
    expect((await tool(ana.key, "restore_artifact", { artifact_id: plan.id })).favorite).toBe(true);
    expect(titles(await tool(ana.key, "list_artifacts", { favorite: true }))).toEqual(["Plan"]);

    await tool(ana.key, "delete_artifact", { artifact_id: plan.id });
    expect(await unstar(ana.key, "artifact", plan.id)).toMatchObject({ favorite: false });
    await tool(ana.key, "restore_artifact", { artifact_id: plan.id });
    expect(titles(await tool(ana.key, "list_artifacts", { favorite: true }))).toEqual([]);
  });
});

describe("sorting", () => {
  /** Pages created in one order, updated in another, and titled in a third, mixed case and a tie included. */
  async function seeded(secret: string): Promise<Record<string, string>> {
    const ids: Record<string, string> = {};
    const times: Record<string, [string, string]> = {
      Banana: ["2026-10-01T00:00:00.000Z", "2026-10-05T00:00:00.000Z"],
      Cherry: ["2026-10-02T00:00:00.000Z", "2026-10-03T00:00:00.000Z"],
      apple: ["2026-10-03T00:00:00.000Z", "2026-10-04T00:00:00.000Z"],
      BANANA: ["2026-10-04T00:00:00.000Z", "2026-10-02T00:00:00.000Z"]
    };
    for (const [title, [created, updated]] of Object.entries(times)) {
      ids[title] = (await tool(secret, "publish_artifact", { title, html: "x" })).id;
      await env.STORE.run("UPDATE artifacts SET created_at = ?, updated_at = ? WHERE id = ?", [created, updated, ids[title]]);
    }
    return ids;
  }

  /** Every page of a listing one artifact at a time, following next_cursor. */
  async function walk(secret: string, args: Record<string, unknown>): Promise<string[]> {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const listing: { artifacts: { title: string }[]; next_cursor: string | null } = await tool(secret, "list_artifacts", { ...args, limit: 1, ...(cursor ? { cursor } : {}) });
      seen.push(...titles(listing));
      cursor = listing.next_cursor;
    } while (cursor);
    return seen;
  }

  test("orders by updated, created or title, each paged with a cursor that holds its order", async () => {
    const ana = await person("ana@string.example", null);
    const ids = await seeded(ana.key);
    expect(await walk(ana.key, {})).toEqual(["Banana", "apple", "Cherry", "BANANA"]);
    expect(await walk(ana.key, { sort: "updated" })).toEqual(["Banana", "apple", "Cherry", "BANANA"]);
    expect(await walk(ana.key, { sort: "created" })).toEqual(["BANANA", "apple", "Cherry", "Banana"]);
    // Title ignores case; two titles that differ only in case tie, and the id orders them, never repeating or skipping one.
    const byTitle = await walk(ana.key, { sort: "title" });
    expect([byTitle[0], new Set(byTitle.slice(1, 3)), byTitle[3]]).toEqual(["apple", new Set(["Banana", "BANANA"]), "Cherry"]);

    const first = await tool(ana.key, "list_artifacts", { sort: "title", limit: 1 });
    expect(await refusal(ana.key, "list_artifacts", { cursor: first.next_cursor })).toBe(OTHER_ORDER);
    expect(await refusal(ana.key, "list_artifacts", { sort: "created", cursor: first.next_cursor })).toBe(OTHER_ORDER);
    const newest = await tool(ana.key, "list_artifacts", { limit: 1 });
    expect(await refusal(ana.key, "list_artifacts", { sort: "title", cursor: newest.next_cursor })).toBe(OTHER_ORDER);
    expect(await refusal(ana.key, "list_artifacts", { sort: "size" })).toBe("sort must be one of updated, created, title, views, recent");
    expect(await refusal(ana.key, "list_artifacts", { cursor: "nope" })).toBe("cursor is not one this server returned");
    // A cursor handed out before there was a sort is the default order's, and still works.
    const old = base64URLEncode(new TextEncoder().encode(JSON.stringify(["2026-10-05T00:00:00.000Z", ids.Banana])));
    expect(titles(await tool(ana.key, "list_artifacts", { cursor: old }))).toEqual(["apple", "Cherry", "BANANA"]);
  });

  test("combines with search, scope and favorites, over MCP and REST", async () => {
    const ana = await person("ana@string.example", null);
    const ids = await seeded(ana.key);
    for (const title of ["Banana", "BANANA", "Cherry"]) await star(ana.key, "artifact", ids[title]);
    expect(await walk(ana.key, { favorite: true, sort: "created" })).toEqual(["BANANA", "Cherry", "Banana"]);
    expect(await walk(ana.key, { favorite: true, query: "an", sort: "created" })).toEqual(["BANANA", "Banana"]);
    expect(await walk(ana.key, { scope: "mine", query: "e", sort: "title" })).toEqual(["apple", "Cherry"]);

    const first = (await (await rest(ana.key, "GET", "/api/v1/artifacts?favorite=true&sort=created&limit=2")).json()) as any;
    expect(titles(first)).toEqual(["BANANA", "Cherry"]);
    const rest2 = (await (await rest(ana.key, "GET", `/api/v1/artifacts?favorite=true&sort=created&limit=2&cursor=${first.next_cursor}`)).json()) as any;
    expect([titles(rest2), rest2.next_cursor]).toEqual([["Banana"], null]);
    const wrongOrder = await rest(ana.key, "GET", `/api/v1/artifacts?favorite=true&limit=2&cursor=${first.next_cursor}`);
    expect([wrongOrder.status, ((await wrongOrder.json()) as any).error.message]).toEqual([400, OTHER_ORDER]);
    expect((await rest(ana.key, "GET", "/api/v1/artifacts?sort=size")).status).toBe(400);
  });
});

describe("REST", () => {
  test("PUT and DELETE /api/v1/favorites/:type/:id star and unstar, and the list routes take favorite", async () => {
    const ana = await person("ana@string.example", null);
    const plan = await tool(ana.key, "publish_artifact", { title: "Plan", html: "x" });
    const reports = await tool(ana.key, "create_project", { name: "Reports" });

    const put = await rest(ana.key, "PUT", `/api/v1/favorites/artifact/${plan.id}`);
    expect([put.status, await put.json()]).toEqual([200, { resource_type: "artifact", resource_id: plan.id, favorite: true }]);
    expect((await rest(ana.key, "PUT", `/api/v1/favorites/project/${reports.id}`)).status).toBe(200);
    expect(((await (await rest(ana.key, "GET", "/api/v1/artifacts?favorite=true")).json()) as any).artifacts.map((artifact: any) => [artifact.title, artifact.favorite])).toEqual([
      ["Plan", true]
    ]);
    expect(names((await (await rest(ana.key, "GET", "/api/v1/projects?favorite=true")).json()) as any)).toEqual(["Reports"]);
    expect(((await (await rest(ana.key, "GET", `/api/v1/artifacts/${plan.id}`)).json()) as any).favorite).toBe(true);

    const removed = await rest(ana.key, "DELETE", `/api/v1/favorites/artifact/${plan.id}`);
    expect([removed.status, await removed.json()]).toEqual([200, { resource_type: "artifact", resource_id: plan.id, favorite: false }]);
    expect(titles((await (await rest(ana.key, "GET", "/api/v1/artifacts?favorite=true")).json()) as any)).toEqual([]);
    expect(titles((await (await rest(ana.key, "GET", "/api/v1/artifacts?favorite=false")).json()) as any)).toEqual(["Plan"]);

    expect((await rest(ana.key, "PUT", `/api/v1/favorites/folder/${reports.id}`)).status).toBe(400);
    expect((await rest(ana.key, "PUT", "/api/v1/favorites/artifact/art_missing")).status).toBe(404);
    expect((await rest(ana.key, "GET", "/api/v1/artifacts?favorite=yes")).status).toBe(400);
    expect((await rest(ana.key, "POST", `/api/v1/favorites/artifact/${plan.id}`)).status).toBe(405);
  });
});

describe("the gallery views", () => {
  /** Ana's own pages, Ben's pages of every visibility, one shared with Ana and a folder shared with her. */
  async function seeded() {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const cara = await person("cara@example.com", null);
    const ids: Record<string, string> = {};
    const publish = async (who: Person, title: string, visibility: string, project_id?: string) => {
      ids[title] = (await tool(who.key, "publish_artifact", { title, html: "x", visibility, ...(project_id ? { project_id } : {}) })).id;
    };
    await publish(ana, "Draft A", "private");
    await publish(ana, "Plan A", "org");
    await publish(ana, "Launch A", "public");
    await publish(ben, "Notes B", "private");
    await publish(ben, "Update B", "org");
    await publish(ben, "Post B", "public");
    const clients = await tool(ben.key, "create_project", { name: "Clients" });
    await publish(ben, "Brief B", "private", clients.id);
    await share(ben.key, "artifact", ids["Notes B"], { email: ana.email }, "editor");
    await share(ben.key, "project", clients.id, { email: ana.email }, "viewer");
    return { ana, ben, cara, ids, clients };
  }

  const sorted = (titles: string[]) => [...titles].sort();

  test("Mine, Shared with you, Org and Public match their scopes, in the gallery and over MCP", async () => {
    const { ana, ids, clients } = await seeded();
    const views: [string, string, string[], string[]][] = [
      ["mine", "mine", ["Draft A", "Launch A", "Plan A"], []],
      ["shared", "shared", ["Brief B", "Notes B"], ["Clients"]],
      ["org", "org", ["Launch A", "Plan A", "Post B", "Update B"], []],
      ["public", "public", ["Launch A", "Post B"], []]
    ];
    for (const [tab, scope, pages, folders] of views) {
      const listed = listedOn(await page(`/?tab=${tab}`, ana.cookie));
      expect({ tab, pages: sorted(listed.pages), folders: listed.folders }).toEqual({ tab, pages, folders });
      expect({ scope, pages: sorted(titles(await tool(ana.key, "list_artifacts", { scope }))) }).toEqual({ scope, pages });
    }

    const shared = await page("/?tab=shared", ana.cookie);
    expect(shared).toContain(`<a href="/a/`);
    expect(shared).toMatch(/>Notes B<\/a><\/h3>[\s\S]*?<p class="shared">Editor · shared by ben<\/p>/);
    expect(shared).toMatch(/>Brief B<\/a><\/h3>[\s\S]*?<p class="shared">Viewer · shared by ben<\/p>/);
    expect(shared).toContain(`<a href="/?tab=shared&amp;project=${clients.id}">Clients</a>`);
    expect(shared).toMatch(/>Clients<\/a>[\s\S]*?<p class="shared">Viewer · shared by ben<\/p>/);
    // Someone else's pages say who made them; one's own do not.
    expect(await page("/?tab=org", ana.cookie)).toMatch(/>Update B<\/a><\/h3>[\s\S]*?created by ben/);
    expect(await page("/?tab=mine", ana.cookie)).not.toContain("created by");
    // The sharer named is whoever gave the role shown, here an editor's grant on the folder above a page shared as viewer.
    const dan = await person("dan@string.example", null);
    const launch = await tool(dan.key, "create_project", { name: "Launch" });
    const plan = (await tool(dan.key, "publish_artifact", { title: "Launch plan", html: "x", project_id: launch.id })).id;
    await share(dan.key, "artifact", plan, { email: "cy@string.example" }, "admin");
    const cy = await person("cy@string.example", null);
    await share(cy.key, "artifact", plan, { email: ana.email }, "viewer");
    await share(dan.key, "project", launch.id, { email: ana.email }, "editor");
    expect(await page("/?tab=shared", ana.cookie)).toMatch(/>Launch plan<\/a><\/h3>[\s\S]*?<p class="shared">Editor · shared by dan<\/p>/);
    // A page shared with her opens its folder on Shared with you, where it is listed.
    expect(await page(`/a/${ids["Brief B"]}`, ana.cookie)).toContain(`<a class="path" href="/?tab=shared&amp;project=${clients.id}">Clients</a>`);
  });

  test("Favorites lists the starred pages and folders, and every card and folder carries its star", async () => {
    const { ana, cara, ids, clients } = await seeded();
    await star(ana.key, "artifact", ids["Update B"]);
    await star(ana.key, "artifact", ids["Draft A"]);
    await star(ana.key, "project", clients.id);
    await star(cara.key, "artifact", ids["Post B"]);

    const favorites = await page("/?tab=favorites", ana.cookie);
    const listed = listedOn(favorites);
    expect({ pages: sorted(listed.pages), folders: listed.folders }).toEqual({ pages: ["Draft A", "Update B"], folders: ["Clients"] });
    expect(favorites).toContain(`<form class="star" method="post" action="/a/${ids["Update B"]}/favorite"><input type="hidden" name="favorite" value="false">`);
    expect(favorites).toContain(`<form class="star" method="post" action="/projects/${clients.id}/favorite"><input type="hidden" name="favorite" value="false">`);
    // Another organization's public page she starred is in her favorites, and only there.
    expect(listedOn(await page("/?tab=favorites", cara.cookie)).pages).toEqual(["Post B"]);
    expect(listedOn(await page("/?tab=public", cara.cookie)).pages).toEqual([]);

    const mine = await page("/?tab=mine", ana.cookie);
    expect(mine).toContain(`action="/a/${ids["Draft A"]}/favorite"><input type="hidden" name="favorite" value="false">`);
    expect(mine).toContain(`action="/a/${ids["Plan A"]}/favorite"><input type="hidden" name="favorite" value="true">`);
    expect(mine).toContain('aria-pressed="true" aria-label="Star “Draft A”"');

    const folder = await page(`/?project=${clients.id}`, ana.cookie);
    expect(folder).toContain(`<form class="star" method="post" action="/projects/${clients.id}/favorite"><input type="hidden" name="favorite" value="false">`);
    expect(folder).toContain('class="icon" type="submit" aria-pressed="true"');
  });

  test("the search box and the sort apply to every tab, and switching tabs keeps them", async () => {
    const { ana, ids, clients } = await seeded();
    await star(ana.key, "artifact", ids["Notes B"]);
    await star(ana.key, "artifact", ids["Plan A"]);
    await star(ana.key, "project", clients.id);
    const views: [string, string[], string[]][] = [
      ["mine", ["Draft A", "Launch A", "Plan A"], []],
      ["shared", ["Brief B", "Notes B"], ["Clients"]],
      ["org", ["Launch A", "Plan A", "Post B", "Update B"], []],
      ["public", ["Launch A", "Post B"], []],
      ["favorites", ["Notes B", "Plan A"], ["Clients"]]
    ];
    for (const [tab, pages, folders] of views) {
      expect({ tab, ...listedOn(await page(`/?tab=${tab}&sort=title`, ana.cookie)) }).toEqual({ tab, pages, folders });
      // A search ranks its results, so only which ones match is compared.
      const searched = listedOn(await page(`/?tab=${tab}&sort=title&q=a`, ana.cookie));
      expect({ tab, pages: searched.pages.sort(), folders: searched.folders }).toEqual({
        tab,
        pages: pages.filter((title) => title.toLowerCase().includes("a")),
        folders: folders.filter((name) => name.toLowerCase().includes("a"))
      });
    }
    const html = await page("/?tab=org&sort=title&q=b", ana.cookie);
    expect(html).toContain('<option value="title" selected>Title</option>');
    expect(html).toMatch(/<input type="search" name="q"[^>]* value="b"/);
    expect(html).toContain('<a href="/?tab=favorites&amp;q=b&amp;sort=title">Favorites</a>');
    expect(listedOn(await page("/?tab=org&sort=nonsense", ana.cookie)).pages).toHaveLength(4);
  });

  test("a starred folder opens on all it holds, a later page repeats no folders, and a taken-down page offers only an unstar", async () => {
    const { ana, ben, ids, clients } = await seeded();
    await tool(ben.key, "publish_artifact", { title: "Roster B", html: "x", visibility: "org", project_id: clients.id });
    await star(ana.key, "project", clients.id);
    const link = (await page("/?tab=favorites", ana.cookie)).match(/<a href="([^"]+)">Clients<\/a>/)?.[1]?.replace(/&amp;/g, "&");
    expect(link).toBe(`/?tab=favorites&project=${clients.id}`);
    expect(listedOn(await page(link ?? "", ana.cookie)).pages.sort()).toEqual(["Brief B", "Roster B"]);

    const next = (await tool(ana.key, "list_artifacts", { scope: "shared", limit: 1 })).next_cursor;
    expect(listedOn(await page("/?tab=shared", ana.cookie)).folders).toEqual(["Clients"]);
    expect(listedOn(await page(`/?tab=shared&cursor=${next}`, ana.cookie)).folders).toEqual([]);

    await star(ana.key, "artifact", ids["Update B"]);
    for (const title of ["Update B", "Plan A"]) {
      expect((await post(`/admin/artifacts/${ids[title]}/takedown`, ana.cookie, { reason: "spam" })).status).toBe(303);
    }
    expect(await page("/?tab=mine", ana.cookie)).not.toContain(`action="/a/${ids["Plan A"]}/favorite"`);
    expect(await page("/?tab=org", ana.cookie)).toContain(`action="/a/${ids["Update B"]}/favorite"><input type="hidden" name="favorite" value="false">`);
    expect(await refusal(ana.key, "favorite_resource", { resource_type: "artifact", resource_id: ids["Plan A"] })).toContain("took this artifact down");
    expect(await unstar(ana.key, "artifact", ids["Update B"])).toMatchObject({ favorite: false });
  });

  test("pages through any order with Older or Next", async () => {
    const ana = await person("ana@string.example", null);
    for (let index = 0; index < 49; index++) await tool(ana.key, "publish_artifact", { title: `Page ${String(index).padStart(2, "0")}`, html: "x" });
    const first = await page("/?tab=mine&sort=title", ana.cookie);
    expect(listedOn(first).pages).toHaveLength(48);
    expect(listedOn(first).pages[0]).toBe("Page 00");
    const next = first.match(/<a class="next" href="([^"]+)">Next →<\/a>/)?.[1]?.replace(/&amp;/g, "&");
    if (!next) throw new Error("no next link");
    expect(next).toStartWith("/?tab=mine&sort=title&cursor=");
    expect(listedOn(await page(next, ana.cookie)).pages).toEqual(["Page 48"]);
    expect(await page("/?tab=mine", ana.cookie)).toContain(">Older →</a>");
  });

  test("a star posts back where it was clicked, and only on this app", async () => {
    const { ana, cara, ids, clients } = await seeded();
    const id = ids["Plan A"];
    const starred = await post(`/a/${id}/favorite`, ana.cookie, { favorite: "true", return: "/?tab=org&sort=title" });
    expect([starred.status, starred.headers.get("location")]).toEqual([303, "/?tab=org&sort=title"]);
    expect(titles(await tool(ana.key, "list_artifacts", { favorite: true }))).toEqual(["Plan A"]);
    const viewer = await page(`/a/${id}`, ana.cookie);
    expect(viewer).toContain(`<form class="star" method="post" action="/a/${id}/favorite"><input type="hidden" name="favorite" value="false"><input type="hidden" name="return" value="/a/${id}">`);
    expect(viewer).toContain('class="icon" type="submit" aria-pressed="true"');

    for (const away of ["https://evil.example/", "//evil.example/x", "/\\evil.example"]) {
      expect((await post(`/a/${id}/favorite`, ana.cookie, { favorite: "false", return: away })).headers.get("location")).toBe("/");
    }
    expect((await post(`/a/${id}/favorite`, ana.cookie, { favorite: "true" })).headers.get("location")).toBe(`/a/${id}`);
    expect((await post(`/projects/${clients.id}/favorite`, ana.cookie, { favorite: "true" })).headers.get("location")).toBe(`/?project=${clients.id}`);
    expect(names(await tool(ana.key, "list_projects", { favorite: true }))).toEqual(["Clients"]);

    expect((await post(`/a/${id}/favorite`, ana.cookie, { favorite: "maybe" })).status).toBe(400);
    expect((await post(`/a/${ids["Draft A"]}/favorite`, cara.cookie, { favorite: "true" })).status).toBe(404);
    expect((await post(`/projects/${clients.id}/favorite`, cara.cookie, { favorite: "true" })).status).toBe(404);
    // A session that ran out signs in again and comes back to the page, not to the form's address.
    const signedOut = await send(new Request(`${APP}/projects/${clients.id}/favorite`, { method: "POST", headers: { origin: APP }, body: new URLSearchParams({ favorite: "true" }) }));
    expect(signedOut.headers.get("location")).toBe(`/auth/login?return=${encodeURIComponent(`/?project=${clients.id}`)}`);
  });
});

/** Every migration but 0012, as a database that took the ones after it first. */
async function withoutFavorites(): Promise<ReturnType<typeof buildEnv>> {
  const before = buildEnv({}, "0012");
  for (const file of migrationNames("sqlite")) if (file > "0012_favorites.sql") await applyMigrationTo(before.STORE, file);
  return before;
}

describe("a database a person has not migrated to 0012 yet", () => {
  test("answers favorites not enabled yet, offers no stars, keeps everything else, and stars once migrated", async () => {
    env = await withoutFavorites();
    const ana = await person("ana@string.example", null);
    const plan = await tool(ana.key, "publish_artifact", { title: "Plan", html: "x" });
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    expect(plan.favorite).toBe(false);
    const calls: [string, Record<string, unknown>][] = [
      ["favorite_resource", { resource_type: "artifact", resource_id: plan.id }],
      ["unfavorite_resource", { resource_type: "artifact", resource_id: plan.id }],
      ["favorite_resource", { resource_type: "project", resource_id: reports.id }],
      ["list_artifacts", { favorite: true }],
      ["list_projects", { favorite: true }]
    ];
    for (const [name, args] of calls) expect(await refusal(ana.key, name, args)).toContain(NOT_ENABLED);
    expect((await rest(ana.key, "PUT", `/api/v1/favorites/artifact/${plan.id}`)).status).toBe(503);
    expect((await rest(ana.key, "GET", "/api/v1/artifacts?favorite=true")).status).toBe(503);

    expect((await tool(ana.key, "list_artifacts", { sort: "title" })).artifacts.map((artifact: any) => [artifact.title, artifact.favorite])).toEqual([["Plan", false]]);
    expect((await tool(ana.key, "read_artifact", { artifact_id: plan.id })).favorite).toBe(false);
    expect((await tool(ana.key, "read_project", { project_id: reports.id })).favorite).toBe(false);
    const gallery = await page("/?tab=mine&sort=title", ana.cookie);
    expect(listedOn(gallery).pages).toEqual(["Plan"]);
    expect(gallery).not.toContain('class="star"');
    expect(await page("/?tab=favorites", ana.cookie)).toContain("Favorites are not enabled yet");
    expect(await page(`/a/${plan.id}`, ana.cookie)).not.toContain('class="star"');
    expect(await page(`/?project=${reports.id}`, ana.cookie)).not.toContain('class="star"');
    expect((await post(`/a/${plan.id}/favorite`, ana.cookie, { favorite: "true" })).status).toBe(503);

    await applyMigrationTo(env.STORE, "0012_favorites.sql");
    await star(ana.key, "artifact", plan.id);
    expect(titles(await tool(ana.key, "list_artifacts", { favorite: true }))).toEqual(["Plan"]);
    expect(listedOn(await page("/?tab=favorites", ana.cookie)).pages).toEqual(["Plan"]);
  });

  test("callers that send nothing new get the same answers before and after it", async () => {
    async function consumerCalls(): Promise<unknown[]> {
      const answers: unknown[] = [];
      const ana = await person("ana@string.example", null);
      const helpdesk = await createService(env.STORE, "helpdesk", NOW());
      const delegated = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
      const forCara = { "x-act-as": "cara@example.com" };
      const mcp = async (name: string, args: Record<string, unknown>) => {
        const result = await callTool(ana.key, name, args);
        answers.push([name, result.isError ?? false, result.structuredContent ?? result.content[0].text]);
        return result.structuredContent;
      };
      const http = async (method: string, path: string, body?: unknown) => {
        const response = await rest(delegated, method, path, body, forCara);
        const json = await response.json();
        answers.push([method, path, response.status, json]);
        return json as any;
      };
      const board = await mcp("publish_artifact", { title: "Board", html: "<p>1</p>", visibility: "org" });
      await mcp("publish_artifact", { artifact_id: board.id, html: "<p>2</p>", expected_version: 1 });
      await mcp("read_artifact", { artifact_id: board.id });
      await mcp("list_artifacts", { query: "Board" });
      await mcp("list_projects", {});
      await mcp("update_artifact_settings", { artifact_id: board.id, visibility: "public" });
      await mcp("delete_artifact", { artifact_id: board.id });
      const created = await http("POST", "/api/v1/artifacts", { title: "For Cara", html: "c", visibility: "org" });
      await http("GET", `/api/v1/artifacts/${created.id}`);
      await http("GET", "/api/v1/artifacts?scope=all");
      await http("DELETE", `/api/v1/artifacts/${created.id}`);
      return answers;
    }
    const comparable = (answers: unknown[]): unknown => {
      const ids = new Map<string, string>();
      const walk = (node: unknown, key?: string): unknown => {
        if (Array.isArray(node)) return node.map((item) => walk(item));
        if (node !== null && typeof node === "object") return Object.fromEntries(Object.entries(node).map(([field, value]) => [field, walk(value, field)]));
        if (typeof node !== "string") return node;
        if (key === "next_cursor" || key === "nonce" || key === "purge_after") return `<${key}>`;
        if (/^\d{4}-\d\d-\d\dT/.test(node)) return "<time>";
        return node.replace(/\/s\/[\w-]+/g, "/s/<token>").replace(/\b(art|key|usr|svc|nonce|prj)_[\w-]+/g, (id, kind) => {
          if (!ids.has(id)) ids.set(id, `${kind}_${ids.size + 1}`);
          return ids.get(id) ?? id;
        });
      };
      return walk(answers);
    };
    env = await withoutFavorites();
    const before = await consumerCalls();
    env = buildEnv();
    const after = await consumerCalls();
    expect(comparable(after)).toEqual(comparable(before));
  });
});
