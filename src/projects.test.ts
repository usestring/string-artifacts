import { beforeEach, describe, expect, spyOn, test } from "bun:test";


import { SESSION_COOKIE } from "./auth";
import { LINKS_TAG } from "./content";
import { createService, createSession, mintKey, recordSignIn } from "./identity";
import type { Statement } from "./store/store";
import { APP, applyMigrationTo, blobKeys, buildEnv, FakeContext, readOnlyRefused } from "./testing/fakes";
import { asServed } from "./testing/pages";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; cookie: string; key: string };
type Summary = { id: string; name: string; path: string; parent_id: string | null; is_default: boolean };

const NOT_ENABLED = "Projects are not enabled on this deployment yet";
const NO_SUCH_PROJECT = "No such project, or you cannot see it";
const forCara = { "x-act-as": "cara@example.com" };

async function person(email: string, organizationID: string | null, scope: "read" | "write" = "write"): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, cookie, key: secret };
}

async function delegatedKey(scope: "read" | "write" = "write"): Promise<string> {
  const helpdesk = await createService(env.STORE, `helpdesk-${scope}`, NOW());
  return (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope, canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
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
async function refusal(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<string> {
  const result = await callTool(secret, name, args, headers);
  expect(result.isError).toBe(true);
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

async function restError(response: Response): Promise<{ status: number; message: string }> {
  return { status: response.status, message: ((await response.json()) as { error: { message: string } }).error.message };
}

const page = async (path: string, cookie?: string) => send(new Request(`${APP}${path}`, { headers: cookie ? { cookie } : {} }));
const post = (path: string, cookie: string, fields: Record<string, string>) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { cookie, origin: APP }, body: new URLSearchParams(fields) }));

const names = (projects: Summary[]) => projects.map((project) => project.name);

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

describe("projects over MCP and REST", () => {
  test("nest, list one level at a time by name, and read back with their path", async () => {
    const ana = await person("ana@string.example", null);
    const clients: Summary = await tool(ana.key, "create_project", { name: "Clients", description: "One folder per client" });
    const viaREST = await rest(ana.key, "POST", "/api/v1/projects", { name: "Acme", parent_id: clients.id });
    expect(viaREST.status).toBe(201);
    const acme = (await viaREST.json()) as Summary;
    const reports: Summary = await tool(ana.key, "create_project", { name: "reports", parent_id: acme.id });
    await tool(ana.key, "create_project", { name: "archive" });

    expect(reports).toMatchObject({ name: "reports", parent_id: acme.id, path: "Clients/Acme/reports", is_default: false, url: `${APP}/?project=${reports.id}` });
    const top = await tool(ana.key, "list_projects", {});
    expect(names(top.projects)).toEqual(["archive", "Clients", "General"]);
    expect(top.projects.find((project: Summary) => project.name === "General")).toMatchObject({ id: "prj_default_team", path: "General", is_default: true, parent_id: null });
    expect(names((await tool(ana.key, "list_projects", { parent_id: clients.id })).projects)).toEqual(["Acme"]);

    const level = (await (await rest(ana.key, "GET", `/api/v1/projects?parent_id=${acme.id}`)).json()) as { projects: Summary[] };
    expect(names(level.projects)).toEqual(["reports"]);
    const read = (await (await rest(ana.key, "GET", `/api/v1/projects/${acme.id}`)).json()) as Summary & { description: string };
    expect(read).toMatchObject({ name: "Acme", path: "Clients/Acme", description: "" });
    expect(await tool(ana.key, "read_project", { project_id: clients.id })).toMatchObject({ description: "One folder per client" });
  });

  test("page through a level with a cursor", async () => {
    const ana = await person("ana@string.example", null);
    for (const name of ["beta", "Alpha", "gamma", "Delta"]) await tool(ana.key, "create_project", { name });
    const first = await tool(ana.key, "list_projects", { limit: 3 });
    const second = await tool(ana.key, "list_projects", { limit: 3, cursor: first.next_cursor });
    expect([...names(first.projects), ...names(second.projects)]).toEqual(["Alpha", "beta", "Delta", "gamma", "General"]);
    expect(second.next_cursor).toBeNull();
    expect(await refusal(ana.key, "list_projects", { cursor: "not-a-cursor" })).toContain("cursor");
  });

  test(`nest at most 5 deep, on create and on move`, async () => {
    const ana = await person("ana@string.example", null);
    const chain: Summary[] = [];
    for (const name of ["one", "two", "three", "four", "five"]) {
      chain.push(await tool(ana.key, "create_project", { name, parent_id: chain.at(-1)?.id }));
    }
    expect(chain[4].path).toBe("one/two/three/four/five");
    expect(await refusal(ana.key, "create_project", { name: "six", parent_id: chain[4].id })).toContain("Projects nest at most 5 deep");
    const tooDeep = await rest(ana.key, "POST", "/api/v1/projects", { name: "six", parent_id: chain[4].id });
    expect(await restError(tooDeep)).toMatchObject({ status: 400 });

    // A folder holding a folder is two levels, which fits under "three" and not under "four".
    const box = await tool(ana.key, "create_project", { name: "box" });
    await tool(ana.key, "create_project", { name: "inner", parent_id: box.id });
    expect(await refusal(ana.key, "update_project", { project_id: box.id, parent_id: chain[3].id })).toContain("Projects nest at most 5 deep");
    const moved = await tool(ana.key, "update_project", { project_id: box.id, parent_id: chain[2].id });
    expect(moved.path).toBe("one/two/three/box");
    const inner = (await tool(ana.key, "list_projects", { parent_id: box.id })).projects[0];
    expect(inner.path).toBe("one/two/three/box/inner");
    expect((await tool(ana.key, "update_project", { project_id: box.id, parent_id: "" })).path).toBe("box");
    expect((await tool(ana.key, "update_project", { project_id: chain[1].id, parent_id: null })).path).toBe("two");
  });

  test("a name is used once among live siblings", async () => {
    const ana = await person("ana@string.example", null);
    const clients = await tool(ana.key, "create_project", { name: "Clients" });
    const acme = await tool(ana.key, "create_project", { name: "Acme", parent_id: clients.id });
    expect(await refusal(ana.key, "create_project", { name: "Clients" })).toContain('There is already a project named "Clients" there');
    expect(await restError(await rest(ana.key, "POST", "/api/v1/projects", { name: "Acme", parent_id: clients.id }))).toMatchObject({ status: 409 });
    expect(await refusal(ana.key, "create_project", { name: "General" })).toContain("already a project named");

    // The same name elsewhere is fine; renaming or moving onto a taken one is not.
    const topAcme = await tool(ana.key, "create_project", { name: "Acme" });
    expect(await refusal(ana.key, "update_project", { project_id: topAcme.id, parent_id: clients.id })).toContain("already a project named");
    const other = await tool(ana.key, "create_project", { name: "Other", parent_id: clients.id });
    expect(await restError(await rest(ana.key, "PATCH", `/api/v1/projects/${other.id}`, { name: "Acme" }))).toMatchObject({ status: 409 });

    // A deleted project frees its name.
    await tool(ana.key, "delete_project", { project_id: acme.id });
    expect((await tool(ana.key, "update_project", { project_id: other.id, name: "Acme" })).path).toBe("Clients/Acme");

    for (const name of ["", "   ", "a/b", "tab\there", "x".repeat(101)]) {
      expect(await refusal(ana.key, "create_project", { name: name || " " })).toContain("A project name is 1 to 100 characters");
    }
    expect(await refusal(ana.key, "create_project", {})).toContain("name is required");
  });

  test("a project cannot move inside itself, and General stays put", async () => {
    const ana = await person("ana@string.example", null);
    const outer = await tool(ana.key, "create_project", { name: "Outer" });
    const inner = await tool(ana.key, "create_project", { name: "Inner", parent_id: outer.id });
    expect(await refusal(ana.key, "update_project", { project_id: outer.id, parent_id: inner.id })).toContain('"Outer" cannot move inside itself');
    expect(await refusal(ana.key, "update_project", { project_id: outer.id, parent_id: outer.id })).toContain("cannot move inside itself");

    const general = '"General" is where artifacts published without a project land, so it cannot be changed';
    expect(await refusal(ana.key, "update_project", { project_id: "prj_default_team", parent_id: outer.id })).toBe(general);
    expect(await refusal(ana.key, "update_project", { project_id: "prj_default_team", name: "Inbox" })).toBe(general);
    expect(await restError(await rest(ana.key, "DELETE", "/api/v1/projects/prj_default_team"))).toEqual({ status: 403, message: general });

  });

  test("delete refuses a project that still holds an artifact or a project", async () => {
    const ana = await person("ana@string.example", null);
    const drafts = await tool(ana.key, "create_project", { name: "Drafts" });
    const sub = await tool(ana.key, "create_project", { name: "Sub", parent_id: drafts.id });
    const artifact = await tool(ana.key, "publish_artifact", { title: "Draft", html: "x", project_id: drafts.id });
    expect(await refusal(ana.key, "delete_project", { project_id: drafts.id })).toBe('"Drafts" still holds 1 artifact and 1 project; move or delete them first');
    expect(await restError(await rest(ana.key, "DELETE", `/api/v1/projects/${drafts.id}`))).toMatchObject({ status: 409 });

    await tool(ana.key, "delete_artifact", { artifact_id: artifact.id });
    expect(await refusal(ana.key, "delete_project", { project_id: drafts.id })).toBe('"Drafts" still holds 1 project; move or delete them first');
    const deleted = await rest(ana.key, "DELETE", `/api/v1/projects/${sub.id}`);
    expect(await deleted.json()).toEqual({ id: sub.id, deleted: true });
    expect(await tool(ana.key, "delete_project", { project_id: drafts.id })).toEqual({ id: drafts.id, deleted: true });

    expect(await refusal(ana.key, "read_project", { project_id: drafts.id })).toBe(NO_SUCH_PROJECT);
    expect(await restError(await rest(ana.key, "GET", `/api/v1/projects/${drafts.id}`))).toEqual({ status: 404, message: NO_SUCH_PROJECT });
    expect(names((await tool(ana.key, "list_projects", {})).projects)).toEqual(["General"]);
  });

  test("a page in the trash does not hold its project, and comes back to General once the project is gone", async () => {
    const ana = await person("ana@string.example", null);
    const drafts = await tool(ana.key, "create_project", { name: "Drafts" });
    const kept = await tool(ana.key, "create_project", { name: "Kept" });
    const orphan = await tool(ana.key, "publish_artifact", { title: "Orphan", html: "x", project_id: drafts.id });
    const staying = await tool(ana.key, "publish_artifact", { title: "Staying", html: "x", project_id: kept.id });
    await tool(ana.key, "delete_artifact", { artifact_id: orphan.id });
    await tool(ana.key, "delete_artifact", { artifact_id: staying.id });
    expect(await tool(ana.key, "delete_project", { project_id: drafts.id })).toEqual({ id: drafts.id, deleted: true });
    expect((await tool(ana.key, "restore_artifact", { artifact_id: orphan.id })).project).toEqual({ id: "prj_default_team", name: "General", path: "General" });
    expect((await tool(ana.key, "restore_artifact", { artifact_id: staying.id })).project).toEqual({ id: kept.id, name: "Kept", path: "Kept" });
  });

  test("every change is an event", async () => {
    const ana = await person("ana@string.example", null);
    const one = await tool(ana.key, "create_project", { name: "One" });
    const two = await tool(ana.key, "create_project", { name: "Two" });
    await tool(ana.key, "update_project", { project_id: two.id, name: "Second", parent_id: one.id });
    const artifact = await tool(ana.key, "publish_artifact", { title: "Page", html: "x" });
    await tool(ana.key, "move_artifact", { artifact_id: artifact.id, project_id: one.id });
    await tool(ana.key, "move_artifact", { artifact_id: artifact.id, project_id: one.id });
    await tool(ana.key, "move_artifact", { artifact_id: artifact.id, project_id: "prj_default_team" });
    await tool(ana.key, "delete_project", { project_id: two.id });

    const results = await env.STORE.query<{ action: string; artifact_id: string | null; detail: string }>("SELECT action, artifact_id, detail FROM events ORDER BY id");
    const keyID = (await env.STORE.first<{ id: string }>("SELECT id FROM api_keys"))?.id;
    expect(results.map((event) => [event.action, event.artifact_id, JSON.parse(event.detail)])).toEqual([
      ["project.create", null, { project_id: one.id, name: "One", parent_id: null, organization_id: "team", surface: "mcp", key_id: keyID }],
      ["project.create", null, { project_id: two.id, name: "Two", parent_id: null, organization_id: "team", surface: "mcp", key_id: keyID }],
      ["project.update", null, { project_id: two.id, name: "Second", parent_id: one.id, surface: "mcp", key_id: keyID }],
      ["artifact.create", artifact.id, { version: 1, visibility: "private", organization_id: "team", project_id: "prj_default_team", surface: "mcp", key_id: keyID }],
      ["artifact.move", artifact.id, { from: "prj_default_team", to: one.id, surface: "mcp", key_id: keyID }],
      ["artifact.move", artifact.id, { from: one.id, to: "prj_default_team", surface: "mcp", key_id: keyID }],
      ["project.delete", null, { project_id: two.id, name: "Second", surface: "mcp", key_id: keyID }]
    ]);
  });

  test("members see every folder of their organization, create inside one as its editors, and only its admins change it", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const folder = await tool(ana.key, "create_project", { name: "Ana's" });
    expect(names((await tool(ben.key, "list_projects", {})).projects)).toEqual(["Ana's", "General"]);
    expect(await refusal(ben.key, "create_project", { name: "Ben's", parent_id: folder.id })).toBe("Creating a project inside this project needs the editor role, and you have viewer");
    await tool(ana.key, "share_resource", { resource_type: "project", resource_id: folder.id, principal: { email: "ben@string.example" }, role: "editor" });
    const benInside = await tool(ben.key, "create_project", { name: "Ben's", parent_id: folder.id });
    expect(benInside.path).toBe("Ana's/Ben's");
    const adminOnly = "Changing this project needs the admin role, and you have editor";
    expect(await refusal(ben.key, "update_project", { project_id: folder.id, name: "Mine now" })).toBe(adminOnly);
    expect(await refusal(ben.key, "update_project", { project_id: folder.id, parent_id: benInside.id })).toBe(adminOnly);
    expect(await restError(await rest(ben.key, "DELETE", `/api/v1/projects/${folder.id}`))).toEqual({ status: 403, message: "Deleting this project needs the admin role, and you have editor" });
    // Ben made his folder, so he is its admin; so is Ana, who owns the folder it sits in.
    expect((await tool(ana.key, "update_project", { project_id: benInside.id, name: "Ana's now" })).path).toBe("Ana's/Ana's now");
    expect((await tool(ben.key, "update_project", { project_id: benInside.id, parent_id: "" })).path).toBe("Ana's now");
  });

  test("a project deleted or moved while a call is under way takes nothing in and logs nothing", async () => {
    const ana = await person("ana@string.example", null);
    const folder = await tool(ana.key, "create_project", { name: "Folder" });
    const other = await tool(ana.key, "create_project", { name: "Other" });
    const artifact = await tool(ana.key, "publish_artifact", { title: "Page", html: "x" });
    const events = async () => (await env.STORE.first<{ n: number }>("SELECT COUNT(*) AS n FROM events"))?.n;
    const before = await events();
    /** Runs `sql` against the database just before the call's write, as a concurrent request would. */
    const meanwhile = (sql: string, ...values: string[]) => {
      const batch = env.STORE.batch.bind(env.STORE);
      const spy = spyOn(env.STORE, "batch").mockImplementationOnce(async (statements: Statement[]) => {
        await env.STORE.run(sql, values);
        spy.mockRestore();
        return batch(statements);
      });
    };

    meanwhile("UPDATE projects SET deleted_at = ? WHERE id = ?", NOW(), folder.id);
    expect(await refusal(ana.key, "move_artifact", { artifact_id: artifact.id, project_id: folder.id })).toBe(NO_SUCH_PROJECT);
    expect((await tool(ana.key, "read_artifact", { artifact_id: artifact.id })).project.id).toBe("prj_default_team");

    meanwhile("UPDATE projects SET deleted_at = ? WHERE id = ?", NOW(), other.id);
    expect(await refusal(ana.key, "create_project", { name: "Child", parent_id: other.id })).toBe(NO_SUCH_PROJECT);
    expect(await env.STORE.first<{ n: number }>("SELECT COUNT(*) AS n FROM projects WHERE name = 'Child'")).toEqual({ n: 0 });

    const a = await tool(ana.key, "create_project", { name: "A" });
    const b = await tool(ana.key, "create_project", { name: "B" });
    meanwhile("UPDATE projects SET parent_id = ? WHERE id = ?", a.id, b.id);
    expect(await refusal(ana.key, "update_project", { project_id: a.id, parent_id: b.id })).toContain("changed meanwhile");
    expect(await env.STORE.first<{ parent_id: string | null }>("SELECT parent_id FROM projects WHERE id = ?", [a.id])).toEqual({ parent_id: null });

    const empty = await tool(ana.key, "create_project", { name: "Empty" });
    meanwhile("UPDATE artifacts SET project_id = ? WHERE id = ?", empty.id, artifact.id);
    expect(await refusal(ana.key, "delete_project", { project_id: empty.id })).toBe('"Empty" still holds 1 artifact; move or delete them first');

    const actions = await env.STORE.query<{ action: string }>("SELECT action FROM events WHERE id > ? AND action <> 'artifact.read' ORDER BY id", [before ?? 0]);
    expect(actions.map((event) => event.action)).toEqual(["project.create", "project.create", "project.create"]);
  });

  test("a read-only key lists and reads, and every write is refused", async () => {
    const ana = await person("ana@string.example", null);
    const reader = await person("ana@string.example", null, "read");
    const folder = await tool(ana.key, "create_project", { name: "Folder" });
    const artifact = await tool(ana.key, "publish_artifact", { title: "Page", html: "x" });
    expect(names((await tool(reader.key, "list_projects", {})).projects)).toEqual(["Folder", "General"]);
    expect((await tool(reader.key, "read_project", { project_id: folder.id })).name).toBe("Folder");
    const writes: [string, Record<string, unknown>][] = [
      ["create_project", { name: "New" }],
      ["update_project", { project_id: folder.id, name: "Renamed" }],
      ["delete_project", { project_id: folder.id }],
      ["move_artifact", { artifact_id: artifact.id, project_id: folder.id }]
    ];
    for (const [name, args] of writes) expect(await refusal(reader.key, name, args)).toBe(readOnlyRefused(name));
    expect(await restError(await rest(reader.key, "POST", "/api/v1/projects", { name: "New" }))).toEqual({ status: 403, message: readOnlyRefused("create_project") });
  });
});

describe("artifacts in projects", () => {
  test("a new artifact is filed in General unless it names a project, and every summary says where", async () => {
    const ana = await person("ana@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const weekly = await tool(ana.key, "create_project", { name: "Weekly", parent_id: reports.id });
    const loose = await tool(ana.key, "publish_artifact", { title: "Loose", html: "x" });
    expect(loose.project).toEqual({ id: "prj_default_team", name: "General", path: "General" });
    const filed = await rest(ana.key, "POST", "/api/v1/artifacts", { title: "Filed", html: "x", project_id: weekly.id });
    const filedID = ((await filed.json()) as { id: string; project: unknown }).id;
    const where = { id: weekly.id, name: "Weekly", path: "Reports/Weekly" };

    expect((await tool(ana.key, "read_artifact", { artifact_id: filedID })).project).toEqual(where);
    expect((await tool(ana.key, "update_artifact_settings", { artifact_id: filedID, visibility: "org" })).project).toEqual(where);
    expect((await tool(ana.key, "publish_artifact", { artifact_id: filedID, html: "v2" })).project).toEqual(where);
    expect((await tool(ana.key, "publish_artifact", { artifact_id: filedID, html: "v3", project_id: weekly.id })).project).toEqual(where);
    const listed = (await (await rest(ana.key, "GET", "/api/v1/artifacts")).json()) as { artifacts: { title: string; project: unknown }[] };
    expect(listed.artifacts.map((artifact) => [artifact.title, artifact.project])).toEqual([
      ["Filed", where],
      ["Loose", { id: "prj_default_team", name: "General", path: "General" }]
    ]);

    expect(await refusal(ana.key, "publish_artifact", { artifact_id: filedID, html: "v4", project_id: reports.id })).toBe(
      "project_id files a new artifact; move this one with move_artifact"
    );
    expect(await refusal(ana.key, "publish_artifact", { title: "x", html: "x", project_id: "prj_missing" })).toBe(NO_SUCH_PROJECT);
    expect(await restError(await rest(ana.key, "POST", "/api/v1/artifacts", { title: "x", html: "x", project_id: "prj_missing" }))).toEqual({ status: 404, message: NO_SUCH_PROJECT });
    expect(await blobKeys(env.FILES)).toHaveLength(4);
  });

  test("list_artifacts narrows to a project, with or without the projects inside it", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const weekly = await tool(ana.key, "create_project", { name: "Weekly", parent_id: reports.id });
    await tool(ana.key, "publish_artifact", { title: "Annual", html: "x", project_id: reports.id });
    await tool(ana.key, "publish_artifact", { title: "Week 42", html: "x", project_id: weekly.id });
    await tool(ana.key, "publish_artifact", { title: "Elsewhere", html: "x" });
    expect(await refusal(ben.key, "publish_artifact", { title: "Uninvited", html: "x", project_id: weekly.id })).toBe("Publishing into this project needs the editor role, and you have viewer");
    await tool(ana.key, "share_resource", { resource_type: "project", resource_id: reports.id, principal: { email: "ben@string.example" }, role: "editor" });
    await tool(ben.key, "publish_artifact", { title: "Ben's private week", html: "x", project_id: weekly.id });
    await tool(ben.key, "publish_artifact", { title: "Ben's shared week", html: "x", project_id: weekly.id, visibility: "org" });

    const titles = (result: { artifacts: { title: string }[] }) => result.artifacts.map((artifact) => artifact.title).sort();
    // Ana owns Reports, so she is admin of everything filed under it; a colleague with no role there sees only what is shared with the organization.
    expect(titles(await tool(ana.key, "list_artifacts", { project_id: reports.id }))).toEqual(["Annual", "Ben's private week", "Ben's shared week", "Week 42"]);
    const cy = await person("cy@string.example", null);
    expect(titles(await tool(cy.key, "list_artifacts", { project_id: reports.id }))).toEqual(["Ben's shared week"]);
    expect(titles(await tool(ana.key, "list_artifacts", { project_id: reports.id, include_children: false }))).toEqual(["Annual"]);
    expect(titles(await tool(ana.key, "list_artifacts", { project_id: weekly.id, scope: "mine" }))).toEqual(["Week 42"]);
    const viaREST = (await (await rest(ana.key, "GET", `/api/v1/artifacts?project_id=${reports.id}&include_children=false`)).json()) as { artifacts: { title: string }[] };
    expect(titles(viaREST)).toEqual(["Annual"]);
    expect(await restError(await rest(ana.key, "GET", `/api/v1/artifacts?project_id=${reports.id}&include_children=maybe`))).toEqual({
      status: 400,
      message: "include_children must be true or false"
    });
    expect(await refusal(ana.key, "list_artifacts", { project_id: "prj_missing" })).toBe(NO_SUCH_PROJECT);
  });

  test("only an artifact's admins move it, over MCP, REST and the browser", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const folder = await tool(ana.key, "create_project", { name: "Folder" });
    const shared = await tool(ana.key, "publish_artifact", { title: "Shared", html: "x", visibility: "org" });

    expect(await refusal(ben.key, "move_artifact", { artifact_id: shared.id, project_id: folder.id })).toBe("Moving this artifact needs the admin role, and you have viewer");
    expect(await restError(await rest(ben.key, "POST", `/api/v1/artifacts/${shared.id}/move`, { project_id: folder.id }))).toMatchObject({ status: 403 });
    expect((await post(`/a/${shared.id}/move`, ben.cookie, { project_id: folder.id })).status).toBe(403);
    expect(await refusal(ana.key, "move_artifact", { artifact_id: "art_missing", project_id: folder.id })).toBe("No such artifact, or you cannot see it");
    expect(await refusal(ana.key, "move_artifact", { artifact_id: shared.id, project_id: "prj_missing" })).toBe(NO_SUCH_PROJECT);

    const moved = await rest(ana.key, "POST", `/api/v1/artifacts/${shared.id}/move`, { project_id: folder.id });
    expect(moved.status).toBe(200);
    expect((await moved.json()) as unknown).toMatchObject({ id: shared.id, url: `${APP}/a/${shared.id}`, visibility: "org", version: 1, project: { id: folder.id, path: "Folder" } });
    expect((await post(`/a/${shared.id}/move`, ana.cookie, { project_id: "prj_default_team" })).status).toBe(303);
    expect((await tool(ben.key, "read_artifact", { artifact_id: shared.id })).project.path).toBe("General");
  });

  test("an artifact with no organization stays unfiled, as before projects", async () => {
    const helpdesk = await delegatedKey();
    const buyer = { "x-act-as": "buyer@example.com" };
    const created = await tool(helpdesk, "publish_artifact", { title: "Crawl report", html: "<p>r</p>", visibility: "public" }, buyer);
    expect(created.project).toBeNull();
    expect((await tool(helpdesk, "list_artifacts", {}, buyer)).artifacts.map((artifact: { id: string }) => artifact.id)).toEqual([created.id]);
    expect((await tool(helpdesk, "list_projects", {}, buyer)).projects).toEqual([]);
    expect(await refusal(helpdesk, "create_project", { name: "Mine" }, buyer)).toBe("buyer@example.com has no team, so there is nowhere to create a project");
    expect(await refusal(helpdesk, "move_artifact", { artifact_id: created.id, project_id: "prj_default_team" }, buyer)).toBe(NO_SUCH_PROJECT);
    expect(await env.STORE.first<{ n: number }>("SELECT COUNT(*) AS n FROM projects")).toEqual({ n: 0 });
  });

  test("an artifact made before its owner joined the team follows them into the team's General project", async () => {
    const helpdesk = await delegatedKey();
    const buyer = { "x-act-as": "buyer@example.com" };
    const created = await tool(helpdesk, "publish_artifact", { title: "Report", html: "v1" }, buyer);
    expect(created.project).toBeNull();
    await person("buyer@example.com", "team");
    const joined = await tool(helpdesk, "publish_artifact", { artifact_id: created.id, html: "v2" }, buyer);
    expect(joined.project).toEqual({ id: "prj_default_team", name: "General", path: "General" });

    const folder = await tool(helpdesk, "create_project", { name: "Buyer's", description: "" }, buyer);
    await tool(helpdesk, "move_artifact", { artifact_id: created.id, project_id: folder.id }, buyer);
    const settings = await tool(helpdesk, "update_artifact_settings", { artifact_id: created.id, visibility: "org" }, buyer);
    expect(settings.project.id).toBe(folder.id);
    const row = await env.STORE.first<Record<string, string>>("SELECT organization_id, project_id FROM artifacts WHERE id = ?", [created.id]);
    expect(row).toEqual({ organization_id: "team", project_id: folder.id });
  });
});

describe("the team's projects, to someone outside it", () => {
  let ana: Person;
  let eve: Person;
  let helpdesk: string;
  let teamFolder: string;
  let teamPage: string;
  const asEve = { "x-act-as": "eve@example.net" };

  beforeEach(async () => {
    ana = await person("ana@string.example", null);
    // Outside the team, as someone an admin removed from it is.
    eve = await person("eve@example.net", null);
    helpdesk = await delegatedKey();
    teamFolder = (await tool(ana.key, "create_project", { name: "Layoff planning" })).id;
    teamPage = (await tool(ana.key, "publish_artifact", { title: "Public notice", html: "x", visibility: "public", project_id: teamFolder })).id;
  });

  test("are a 404 for every tool and route, and are never listed", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["read_project", { project_id: teamFolder }],
      ["list_projects", { parent_id: teamFolder }],
      ["create_project", { name: "Inside", parent_id: teamFolder }],
      ["update_project", { project_id: teamFolder, name: "Mine now" }],
      ["delete_project", { project_id: teamFolder }],
      ["list_artifacts", { project_id: teamFolder }]
    ];
    for (const [name, args] of calls) expect({ name, refusal: await refusal(eve.key, name, args) }).toEqual({ name, refusal: NO_SUCH_PROJECT });
    const own = await tool(helpdesk, "publish_artifact", { title: "Mine", html: "x" }, asEve);
    expect(await refusal(eve.key, "move_artifact", { artifact_id: own.id, project_id: teamFolder })).toBe(NO_SUCH_PROJECT);

    const routes: [string, string, unknown?][] = [
      ["GET", `/api/v1/projects/${teamFolder}`],
      ["GET", `/api/v1/projects?parent_id=${teamFolder}`],
      ["PATCH", `/api/v1/projects/${teamFolder}`, { name: "x" }],
      ["DELETE", `/api/v1/projects/${teamFolder}`],
      ["POST", "/api/v1/projects", { name: "x", parent_id: teamFolder }],
      ["POST", `/api/v1/artifacts/${own.id}/move`, { project_id: teamFolder }],
      ["GET", `/api/v1/artifacts?project_id=${teamFolder}`]
    ];
    for (const [method, path, body] of routes) {
      expect({ method, path, ...(await restError(await rest(eve.key, method, path, body))) }).toEqual({ method, path, status: 404, message: NO_SUCH_PROJECT });
    }
    expect((await page(`/?project=${teamFolder}`, eve.cookie)).status).toBe(404);
    expect((await tool(eve.key, "list_projects", {})).projects).toEqual([]);
    expect(await refusal(helpdesk, "read_project", { project_id: teamFolder }, asEve)).toBe(NO_SUCH_PROJECT);
    expect(await refusal(helpdesk, "read_project", { project_id: "prj_default_team" }, asEve)).toBe(NO_SUCH_PROJECT);
    expect(await env.STORE.first<{ name: string }>("SELECT name FROM projects WHERE id = ?", [teamFolder])).toEqual({ name: "Layoff planning" });
  });

  test("stay hidden on a public artifact for anyone outside the team", async () => {
    await person("dee@example.com", "team");
    expect((await tool(helpdesk, "read_artifact", { artifact_id: teamPage }, { "x-act-as": "dee@example.com" })).project).toMatchObject({ path: "Layoff planning" });
    expect((await tool(helpdesk, "read_artifact", { artifact_id: teamPage }, asEve)).project).toBeNull();
    expect((await tool(eve.key, "read_artifact", { artifact_id: teamPage })).project).toBeNull();
    const signedOut = await (await page(`/a/${teamPage}`)).text();
    expect(signedOut).toContain("Public notice");
    expect(signedOut).not.toContain("Layoff planning");
    expect(await (await page(`/a/${teamPage}`, eve.cookie)).text()).not.toContain("Layoff planning");
  });
});

describe("the gallery and the viewer page", () => {
  test("show the folder tree, open it along the folder in view, and list what that folder holds", async () => {
    const ana = await person("ana@string.example", null);
    const clients = await tool(ana.key, "create_project", { name: "Clients" });
    const acme = await tool(ana.key, "create_project", { name: "Acme", parent_id: clients.id });
    await tool(ana.key, "create_project", { name: "Hidden until opened", parent_id: acme.id });
    await tool(ana.key, "create_project", { name: "<img src=x onerror=alert(1)>" });
    await tool(ana.key, "publish_artifact", { title: "Acme pricing", html: "x", project_id: acme.id });
    await tool(ana.key, "publish_artifact", { title: "Somewhere else", html: "x" });

    const home = await (await page("/?tab=mine", ana.cookie)).text();
    expect(home).toContain('<aside class="folders"');
    expect(home).toContain(`<a href="/?tab=mine&amp;project=${clients.id}">Clients<span class="more" aria-hidden="true">›</span></a>`);
    expect(home).not.toContain(">Acme</a>");
    expect(home).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(home).not.toContain("<img src=x");
    expect(home).toContain(`<a class="path" href="/?tab=mine&amp;project=${acme.id}">Clients/Acme</a>`);
    expect(home).toContain('<a href="/?tab=mine" class="on">All artifacts</a>');

    const inAcme = await (await page(`/?tab=mine&project=${acme.id}`, ana.cookie)).text();
    expect(inAcme).toContain(
      `<nav class="crumbs" aria-label="Folder"><a href="/?tab=mine">All artifacts</a><span>/</span><a href="/?tab=mine&amp;project=${clients.id}">Clients</a><span>/</span><span aria-current="page">Acme</span></nav>`
    );
    expect(inAcme).toContain(`class="on" aria-current="page">Acme</a>`);
    expect(inAcme).toContain(">Hidden until opened</a>");
    expect(inAcme).toContain("Acme pricing");
    expect(inAcme).not.toContain("Somewhere else");
    expect(inAcme).toContain(`<input type="hidden" name="parent_id" value="${acme.id}">`);
    expect(inAcme).toContain(`href="/?tab=org&amp;project=${acme.id}"`);
  });

  test("New folder creates a folder where you are and opens it", async () => {
    const ana = await person("ana@string.example", null);
    const created = await post("/projects", ana.cookie, { name: "Drafts", parent_id: "" });
    expect(created.status).toBe(303);
    const draftsID = new URLSearchParams(created.headers.get("location")?.split("?")[1]).get("project") ?? "";
    const nested = await post("/projects", ana.cookie, { name: "Q4", parent_id: draftsID });
    const q4 = await (await page(nested.headers.get("location") ?? "", ana.cookie)).text();
    expect(q4).toContain('<span aria-current="page">Q4</span>');
    expect((await post("/projects", ana.cookie, { name: "", parent_id: "" })).status).toBe(400);
    expect((await post("/projects", ana.cookie, { name: "Q4", parent_id: draftsID })).status).toBe(409);
    const crossSite = await send(new Request(`${APP}/projects`, { method: "POST", headers: { cookie: ana.cookie, origin: "https://evil.example" }, body: new URLSearchParams({ name: "x" }) }));
    expect(crossSite.status).toBe(403);
  });

  test("the owner gets Move to on the viewer page, with every folder of the artifact's organization; nobody else does", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const clients = await tool(ana.key, "create_project", { name: "Clients" });
    const acme = await tool(ana.key, "create_project", { name: "Acme", parent_id: clients.id });
    const artifact = await tool(ana.key, "publish_artifact", { title: "Pricing", html: "x", visibility: "org", project_id: acme.id });

    const owner = await (await page(`/a/${artifact.id}`, ana.cookie)).text();
    expect(owner).toContain(`action="/a/${artifact.id}/move"`);
    expect(owner).toContain(`<option value="${acme.id}" selected>Clients / Acme</option>`);
    expect(owner).toContain('<option value="prj_default_team">General</option>');
    expect(owner).toContain(`<a class="path" href="/?tab=mine&amp;project=${acme.id}">Clients/Acme</a>`);
    const other = await (await page(`/a/${artifact.id}`, ben.cookie)).text();
    expect(other).not.toContain("/move");
    expect(other).toContain(`<a class="path" href="/?tab=org&amp;project=${acme.id}">Clients/Acme</a>`);

    // A folder opened from the Org tab stays on it, so it lists the teammate's page it was opened from.
    const shared = await (await page("/?tab=org", ben.cookie)).text();
    expect(shared).toContain(`<a class="path" href="/?tab=org&amp;project=${acme.id}">Clients/Acme</a>`);
    expect(await (await page(`/?tab=org&project=${acme.id}`, ben.cookie)).text()).toContain(">Pricing</a>");

    expect((await post(`/a/${artifact.id}/move`, ana.cookie, { project_id: clients.id })).headers.get("location")).toBe(`/a/${artifact.id}`);
    expect(await (await page(`/a/${artifact.id}`, ana.cookie)).text()).toContain(`<option value="${clients.id}" selected>Clients</option>`);
  });
});

describe("a database a person has not migrated to 0007 yet", () => {
  test("refuses project tools and project_id clearly, keeps everything else, and once migrated files what exists", async () => {
    env = buildEnv({}, "0007");
    const ana = await person("ana@string.example", null);
    const helpdesk = await delegatedKey();
    const staffPage = await tool(ana.key, "publish_artifact", { title: "Before", html: "x", visibility: "org" });
    const unfiled = await tool(helpdesk, "publish_artifact", { title: "No organization", html: "y", visibility: "public" }, { "x-act-as": "buyer@example.com" });
    expect(staffPage.project).toBeNull();

    const calls: [string, Record<string, unknown>][] = [
      ["list_projects", {}],
      ["read_project", { project_id: "prj_default_team" }],
      ["create_project", { name: "Folder" }],
      ["update_project", { project_id: "prj_default_team", name: "x" }],
      ["delete_project", { project_id: "prj_default_team" }],
      ["move_artifact", { artifact_id: staffPage.id, project_id: "prj_default_team" }],
      ["publish_artifact", { title: "x", html: "x", project_id: "prj_default_team" }],
      ["list_artifacts", { project_id: "prj_default_team" }]
    ];
    for (const [name, args] of calls) expect(await refusal(ana.key, name, args)).toContain(NOT_ENABLED);
    for (const [method, path, body] of [
      ["GET", "/api/v1/projects"],
      ["POST", "/api/v1/projects", { name: "x" }],
      ["POST", "/api/v1/artifacts", { title: "x", html: "x", project_id: "prj_default_team" }]
    ] as [string, string, unknown?][]) {
      const refused = await restError(await rest(ana.key, method, path, body));
      expect(refused.status).toBe(400);
      expect(refused.message).toContain(NOT_ENABLED);
    }
    expect((await tool(ana.key, "list_artifacts", {})).artifacts.map((artifact: { project: unknown }) => artifact.project)).toEqual([null]);
    const gallery = await (await page("/", ana.cookie)).text();
    expect(gallery).toContain("Before");
    expect(gallery).not.toContain("Folders");
    expect(await (await page(`/a/${staffPage.id}`, ana.cookie)).text()).not.toContain("Move to");
    expect((await page("/?project=prj_default_team", ana.cookie)).status).toBe(400);
    expect(await blobKeys(env.FILES)).toHaveLength(2);

    await applyMigrationTo(env.STORE, "0007_projects.sql");
    expect((await tool(ana.key, "read_artifact", { artifact_id: staffPage.id })).project).toEqual({ id: "prj_default_team", name: "General", path: "General" });
    expect(names((await tool(ana.key, "list_projects", {})).projects)).toEqual(["General"]);
    const buyer = { "x-act-as": "buyer@example.com" };
    expect((await tool(helpdesk, "read_artifact", { artifact_id: unfiled.id }, buyer)).project).toBeNull();
    expect((await tool(helpdesk, "list_artifacts", {}, buyer)).artifacts.map((artifact: { id: string }) => artifact.id)).toEqual([unfiled.id]);
    expect(await (await send(new Request((await (await page(`/a/${unfiled.id}`)).text()).match(/<iframe class="frame" src="([^"]+)"/)?.[1].replace(/&amp;/g, "&") ?? ""))).text()).toBe(asServed("y"));
  });
});

describe("callers that send no project_id", () => {
  /** What Gate Inbox, Helpdesk and a web app call, recorded with ids and times made comparable. */
  async function consumerCalls(): Promise<unknown[]> {
    const answers: unknown[] = [];
    const ana = await person("ana@string.example", null);
    await person("cara@example.com", "team");
    const helpdesk = await delegatedKey("write");
    const webApp = await delegatedKey("read");
    const mcp = async (name: string, args: Record<string, unknown>) => {
      const result = await callTool(ana.key, name, args);
      answers.push([name, result.isError ?? false, result.structuredContent ?? result.content[0].text]);
      return result.structuredContent;
    };
    const http = async (secret: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await rest(secret, method, path, body, headers);
      const json = await response.json();
      answers.push([method, path, response.status, json]);
      return json as any;
    };

    // Gate Inbox: MCP with a personal key.
    const board = await mcp("publish_artifact", { title: "Board", html: "<p>1</p>", visibility: "org", provenance: { agent: "gate-inbox-claude" } });
    await mcp("publish_artifact", { artifact_id: board.id, html: "<p>2</p>", expected_version: 1 });
    await mcp("read_artifact", { artifact_id: board.id });
    await mcp("list_artifacts", { query: "Board" });
    await mcp("update_artifact_settings", { artifact_id: board.id, visibility: "public" });
    await mcp("list_versions", { artifact_id: board.id });
    await mcp("whoami", {});
    await mcp("delete_artifact", { artifact_id: board.id });

    // Helpdesk: REST with a delegated key, for a member of the team.
    const created = await http(helpdesk, "POST", "/api/v1/artifacts", { title: "For Cara", html: "c", visibility: "org", provenance: { agent: "helpdesk" } }, forCara);
    await http(helpdesk, "GET", `/api/v1/artifacts/${created.id}`, undefined, forCara);
    await http(helpdesk, "GET", "/api/v1/artifacts?scope=mine", undefined, forCara);
    await http(helpdesk, "PATCH", `/api/v1/artifacts/${created.id}`, { visibility: "public" }, forCara);
    await http(helpdesk, "POST", "/api/v1/artifacts", { title: "No organization", html: "n" }, { "x-act-as": "buyer@example.com" });

    // A web app: a delegated read key listing everything a person sees.
    await http(webApp, "GET", "/api/v1/artifacts?scope=all", undefined, forCara);
    await http(webApp, "GET", "/api/v1/artifacts?scope=all", undefined, { "x-act-as": "buyer@example.com" });
    await http(helpdesk, "DELETE", `/api/v1/artifacts/${created.id}`, undefined, forCara);
    return answers;
  }

  function comparable(answers: unknown[]): unknown {
    const ids = new Map<string, string>();
    const walk = (node: unknown, key?: string): unknown => {
      if (Array.isArray(node)) return node.map((item) => walk(item));
      if (node !== null && typeof node === "object") {
        return Object.fromEntries(Object.entries(node).filter(([field]) => field !== "project" && field !== "analytics").map(([field, value]) => [field, walk(value, field)]));
      }
      if (typeof node !== "string") return node;
      if (key === "next_cursor" || key === "nonce" || key === "public_url") return `<${key}>`;
      if (/^\d{4}-\d\d-\d\dT/.test(node)) return "<time>";
      return node.replace(/\b(art|key|usr|svc)_[\w-]+/g, (id, kind) => {
        if (!ids.has(id)) ids.set(id, `${kind}_${ids.size + 1}`);
        return ids.get(id) ?? id;
      });
    };
    return walk(answers);
  }

  test("get the same answers before and after migration 0007, apart from the added project and analytics fields", async () => {
    env = buildEnv({}, "0007");
    const before = await consumerCalls();
    env = buildEnv();
    const after = await consumerCalls();
    expect(comparable(after)).toEqual(comparable(before));

    const published = after.find((answer) => Array.isArray(answer) && answer[0] === "POST") as [string, string, number, { project: unknown }];
    expect(published[3].project).toEqual({ id: "prj_default_team", name: "General", path: "General" });
    expect(JSON.stringify(before)).not.toContain("prj_");
  });
});
