import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { contentURL, mintViewToken } from "./content";
import { assertConfig } from "./config";
import { createService, createSession, mintAgentKey, mintKey, recordSignIn } from "./identity";
import { APP, applyMigrationTo, buildEnv, FakeContext, readOnlyRefused } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const NO_SUCH_ARTIFACT = "No such artifact, or you cannot see it";
const NO_SUCH_PROJECT = "No such project, or you cannot see it";
const AGENT_TARGET = "An agent publishes only into the projects it was granted: pass project_id (whoami lists them)";
const NOT_ENABLED = "Sharing and agents are not enabled yet";

/** What follows an agent's refusal on a project or an artifact: where the person who made it can give it a role there. */
const stepUp = (agentID: string, type: "artifact" | "project", id: string) => `. The person who made this agent can give it a role on ${type} ${id} at ${APP}/agents/${agentID}`;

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
async function refusal(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<string> {
  const result = await callTool(secret, name, args, headers);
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

const page = (path: string, cookie?: string) => send(new Request(`${APP}${path}`, { headers: cookie ? { cookie } : {} }));
const post = (path: string, cookie: string, fields: Record<string, string>) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { cookie, origin: APP }, body: new URLSearchParams(fields) }));

const titles = (result: { artifacts: { title: string }[] }) => result.artifacts.map((artifact) => artifact.title).sort();
const names = (result: { projects: { name: string }[] }) => result.projects.map((project) => project.name).sort();

/** An agent `sponsor` made over MCP, and a key for it as the Agents page would mint. */
async function agentOf(sponsor: Person, name = "Claude", scope: "read" | "write" = "write"): Promise<{ id: string; key: string }> {
  const agent = await tool(sponsor.key, "create_agent", { name, agent_type: "claude" });
  const minted = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope, canActAs: false, createdBy: sponsor.id, expiresAt: null }, NOW());
  if (!minted) throw new Error("no key minted");
  return { id: agent.id, key: minted.secret };
}

const share = (secret: string, type: string, id: string, principal: Record<string, string>, role: string, extra: Record<string, unknown> = {}) =>
  tool(secret, "share_resource", { resource_type: type, resource_id: id, principal, role, ...extra });

async function deniedEvents(): Promise<{ action: string; artifact_id: string | null; detail: Record<string, unknown> }[]> {
  const results = await env.STORE.query<{ action: string; artifact_id: string | null; detail: string }>(
    "SELECT action, artifact_id, detail FROM events WHERE action LIKE '%.denied' ORDER BY id"
  );
  return results.map((row) => ({ ...row, detail: JSON.parse(row.detail) as Record<string, unknown> }));
}

describe("an agent key with viewer on A and B and editor on C", () => {
  let ana: Person;
  let agent: { id: string; key: string };
  let projects: Record<"A" | "B" | "C" | "D", { id: string }>;
  let pages: Record<"A" | "B" | "C" | "D", string>;
  let colleaguesPage: string;

  beforeEach(async () => {
    ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    projects = {} as typeof projects;
    pages = {} as typeof pages;
    for (const name of ["A", "B", "C", "D"] as const) {
      projects[name] = await tool(ana.key, "create_project", { name });
      pages[name] = (await tool(ana.key, "publish_artifact", { title: `In ${name}`, html: name, project_id: projects[name].id })).id;
    }
    colleaguesPage = (await tool(ben.key, "publish_artifact", { title: "Ben's org page", html: "x", visibility: "org" })).id;
    agent = await agentOf(ana);
    await share(ana.key, "project", projects.A.id, { principal_id: agent.id }, "viewer");
    await share(ana.key, "project", projects.B.id, { principal_id: agent.id }, "viewer");
    await share(ana.key, "project", projects.C.id, { principal_id: agent.id }, "editor");
  });

  test("reads and lists only A, B and C, and gets 404 for D and for what its organization shares", async () => {
    for (const name of ["A", "B", "C"] as const) expect((await tool(agent.key, "read_artifact", { artifact_id: pages[name] })).file.content).toBe(name);
    expect(await refusal(agent.key, "read_artifact", { artifact_id: pages.D })).toBe(NO_SUCH_ARTIFACT + stepUp(agent.id, "artifact", pages.D));
    expect(await refusal(agent.key, "read_artifact", { artifact_id: colleaguesPage })).toBe(NO_SUCH_ARTIFACT + stepUp(agent.id, "artifact", colleaguesPage));
    expect(await refusal(agent.key, "read_artifact", { artifact_id: "art_missing" })).toBe(NO_SUCH_ARTIFACT + stepUp(agent.id, "artifact", "art_missing"));
    expect((await rest(agent.key, "GET", `/api/v1/artifacts/${pages.D}`)).status).toBe(404);

    expect(titles(await tool(agent.key, "list_artifacts", {}))).toEqual(["In A", "In B", "In C"]);
    expect(titles(await tool(agent.key, "list_artifacts", { scope: "shared" }))).toEqual(["In A", "In B", "In C"]);
    expect(titles(await tool(agent.key, "list_artifacts", { scope: "org" }))).toEqual([]);
    expect(titles(await tool(agent.key, "list_artifacts", { project_id: projects.B.id }))).toEqual(["In B"]);
    expect(await refusal(agent.key, "list_artifacts", { project_id: projects.D.id })).toBe(NO_SUCH_PROJECT + stepUp(agent.id, "project", projects.D.id));
    expect(names(await tool(agent.key, "list_projects", {}))).toEqual(["A", "B", "C"]);
    expect(await refusal(agent.key, "read_project", { project_id: projects.D.id })).toBe(NO_SUCH_PROJECT + stepUp(agent.id, "project", projects.D.id));
    expect(await refusal(agent.key, "read_project", { project_id: "prj_missing" })).toBe(NO_SUCH_PROJECT + stepUp(agent.id, "project", "prj_missing"));
  });

  test("publishes into C, versions what is in C, and is refused everywhere else", async () => {
    const own = await tool(agent.key, "publish_artifact", { title: "By the agent", html: "x", project_id: projects.C.id });
    expect(own).toMatchObject({ owner: { kind: "agent", name: "Claude" }, project: { id: projects.C.id, path: "C" } });
    expect((await tool(agent.key, "publish_artifact", { artifact_id: pages.C, html: "C2" })).version).toBe(2);

    expect(await refusal(agent.key, "publish_artifact", { title: "x", html: "x", project_id: projects.A.id })).toBe(
      "Publishing into this project needs the editor role, and you have viewer" + stepUp(agent.id, "project", projects.A.id)
    );
    expect(await refusal(agent.key, "publish_artifact", { artifact_id: pages.A, html: "x" })).toBe(
      "Publishing to this artifact needs the editor role, and you have viewer" + stepUp(agent.id, "artifact", pages.A)
    );
    expect(await refusal(agent.key, "publish_artifact", { title: "x", html: "x", project_id: projects.D.id })).toBe(NO_SUCH_PROJECT + stepUp(agent.id, "project", projects.D.id));
    expect(await refusal(agent.key, "publish_artifact", { title: "Anywhere", html: "x" })).toBe(AGENT_TARGET);
    expect(await refusal(agent.key, "update_artifact_settings", { artifact_id: pages.C, visibility: "org" })).toBe(
      "Changing the visibility of this artifact needs the admin role, and you have editor" + stepUp(agent.id, "artifact", pages.C)
    );
    expect(await refusal(agent.key, "delete_artifact", { artifact_id: pages.C })).toBe("Deleting this artifact needs the admin role, and you have editor" + stepUp(agent.id, "artifact", pages.C));
    expect(await refusal(agent.key, "create_project", { name: "Top" })).toBe(
      "Creating a project at the top level of this team needs the editor role, and you have no role on it"
    );

    // What it publishes is its own, and Ana, who owns C, sees and manages it.
    expect(titles(await tool(ana.key, "list_artifacts", { project_id: projects.C.id }))).toEqual(["By the agent", "In C"]);
    expect((await tool(ana.key, "update_artifact_settings", { artifact_id: own.id, visibility: "org" })).visibility).toBe("org");
  });

  test("whoami shows exactly those grants, and expiry and revocation take effect on the next request", async () => {
    const me = await tool(agent.key, "whoami", {});
    expect(me).toMatchObject({ kind: "agent", role: "agent", organization_id: "team", agent: { agent_type: "claude", sponsor: { email: "ana@string.example" } } });
    expect(me.grants).toEqual([
      { resource_type: "project", resource_id: projects.A.id, name: "A", role: "viewer", via: "direct", expires_at: null },
      { resource_type: "project", resource_id: projects.B.id, name: "B", role: "viewer", via: "direct", expires_at: null },
      { resource_type: "project", resource_id: projects.C.id, name: "C", role: "editor", via: "direct", expires_at: null }
    ]);
    expect((await tool(ana.key, "whoami", {})).grants).toEqual([{ resource_type: "org", resource_id: "team", name: "team", role: "editor", via: "org", expires_at: null }]);

    const soon = new Date(Date.now() + 3_600_000).toISOString();
    expect((await share(ana.key, "project", projects.B.id, { principal_id: agent.id }, "viewer", { expires_at: soon })).expires_at).toBe(soon);
    await env.STORE.run("UPDATE grants SET expires_at = ? WHERE resource_id = ? AND revoked_at IS NULL", ["2000-01-01T00:00:00.000Z", projects.B.id]);
    expect(await refusal(agent.key, "read_artifact", { artifact_id: pages.B })).toBe(NO_SUCH_ARTIFACT + stepUp(agent.id, "artifact", pages.B));

    expect(await tool(ana.key, "unshare_resource", { resource_type: "project", resource_id: projects.A.id, principal: { principal_id: agent.id } })).toMatchObject({ revoked: true });
    expect(await refusal(agent.key, "read_artifact", { artifact_id: pages.A })).toBe(NO_SUCH_ARTIFACT + stepUp(agent.id, "artifact", pages.A));
    expect((await tool(agent.key, "whoami", {})).grants.map((grant: { name: string }) => grant.name)).toEqual(["C"]);
  });

  test("REST mirrors the sharing tools", async () => {
    const granted = await rest(ana.key, "POST", `/api/v1/projects/${projects.D.id}/grants`, { principal: { principal_id: agent.id }, role: "viewer" });
    expect(granted.status).toBe(201);
    expect(((await (await rest(ana.key, "GET", `/api/v1/projects/${projects.D.id}/grants`)).json()) as any).grants).toMatchObject([{ principal: { id: agent.id, kind: "agent" }, role: "viewer" }]);
    expect((await tool(agent.key, "read_artifact", { artifact_id: pages.D })).file.content).toBe("D");
    const removed = await rest(ana.key, "DELETE", `/api/v1/projects/${projects.D.id}/grants?principal_id=${agent.id}`);
    expect(await removed.json()).toMatchObject({ revoked: true });
    expect((await rest(agent.key, "GET", `/api/v1/artifacts/${pages.D}`)).status).toBe(404);

    const agents = (await (await rest(ana.key, "GET", "/api/v1/agents")).json()) as any;
    expect(agents.agents).toMatchObject([{ id: agent.id, name: "Claude", agent_type: "claude", keys: [{ name: "laptop", revoked_at: null }] }]);
    expect(agents.agents[0].grants.map((grant: { name: string }) => grant.name)).toEqual(["A", "B", "C"]);
    const made = await rest(ana.key, "POST", "/api/v1/agents", { name: "Codex in CI", agent_type: "codex" });
    expect(made.status).toBe(201);
    expect(await made.json()).toMatchObject({ name: "Codex in CI", agent_type: "codex", keys: [], grants: [] });
    expect(((await (await rest(ana.key, "GET", "/api/v1/me")).json()) as any).grants).toHaveLength(1);
  });
});

describe("sharing with people", () => {
  test("lands under shared for them, across organizations too, and changes nothing about who else can open it", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const cara = await person("cara@example.com", "team");
    const id = (await tool(ana.key, "publish_artifact", { title: "For Cara", html: "x" })).id;
    expect(await refusal(cara.key, "read_artifact", { artifact_id: id })).toBe(NO_SUCH_ARTIFACT);

    const granted = await share(ana.key, "artifact", id, { email: "Cara@Example.com" }, "viewer");
    expect(granted).toMatchObject({ resource_type: "artifact", resource_id: id, principal: { kind: "user", email: "cara@example.com" }, role: "viewer", expires_at: null });
    expect((await tool(cara.key, "read_artifact", { artifact_id: id })).title).toBe("For Cara");
    expect(titles(await tool(cara.key, "list_artifacts", { scope: "shared" }))).toEqual(["For Cara"]);
    expect(titles(await tool(cara.key, "list_artifacts", {}))).toEqual(["For Cara"]);
    expect(titles(await tool(cara.key, "list_artifacts", { scope: "mine" }))).toEqual([]);
    expect(titles(await tool(ana.key, "list_artifacts", { scope: "shared" }))).toEqual([]);
    expect(await refusal(ben.key, "read_artifact", { artifact_id: id })).toBe(NO_SUCH_ARTIFACT);
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).visibility).toBe("private");

    // Someone who has never signed in gets a row now and the role once they do.
    await share(ana.key, "artifact", id, { email: "dan@partner.example" }, "commenter");
    const dan = await person("dan@partner.example", null);
    expect((await tool(dan.key, "read_artifact", { artifact_id: id })).title).toBe("For Cara");

    // Sharing again replaces the role.
    await share(ana.key, "artifact", id, { email: "cara@example.com" }, "editor");
    const listed = await tool(ana.key, "list_grants", { resource_type: "artifact", resource_id: id });
    expect(listed.grants.map((grant: any) => [grant.principal.email, grant.role, grant.granted_by])).toEqual([
      ["dan@partner.example", "commenter", "ana"],
      ["cara@example.com", "editor", "ana"]
    ]);
    const created = (await env.STORE.query<{ detail: string }>("SELECT detail FROM events WHERE action = 'grant.create' ORDER BY id")).map((row) => JSON.parse(row.detail));
    expect(created.map((detail) => [detail.role, "replaces" in detail])).toEqual([["viewer", false], ["commenter", false], ["editor", true]]);

    expect(await refusal(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: "ana@string.example" }, role: "viewer" })).toBe(
      "You cannot share with yourself"
    );
    expect(await refusal(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: "x" }, role: "viewer" })).toBe(
      "principal.email must be an email address"
    );
    expect(await refusal(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: "x@y.z" }, role: "owner" })).toBe(
      "role must be one of viewer, commenter, editor, admin"
    );

    // The holder can always leave.
    expect(await tool(cara.key, "unshare_resource", { resource_type: "artifact", resource_id: id, principal: { email: "cara@example.com" } })).toMatchObject({ revoked: true });
    expect(await refusal(cara.key, "read_artifact", { artifact_id: id })).toBe(NO_SUCH_ARTIFACT);
    const revoked = await env.STORE.first<{ detail: string }>("SELECT detail FROM events WHERE action = 'grant.revoke'");
    expect(JSON.parse(revoked?.detail ?? "{}")).toMatchObject({ resource_type: "artifact", resource_id: id, role: "editor" });
  });

  test("an editor publishes and edits but cannot share, change visibility or delete; an admin can", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: "1" })).id;
    await share(ana.key, "artifact", id, { email: "ben@string.example" }, "editor");
    expect((await tool(ben.key, "publish_artifact", { artifact_id: id, html: "2", expected_version: 1 })).version).toBe(2);
    expect((await tool(ben.key, "update_artifact_settings", { artifact_id: id, title: "Plan v2" })).title).toBe("Plan v2");
    expect((await tool(ben.key, "restore_version", { artifact_id: id, version: 1 })).version).toBe(3);
    expect(await refusal(ben.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: "cy@string.example" }, role: "viewer" })).toBe(
      "Sharing this artifact needs the admin role, and you have editor"
    );
    expect(await refusal(ben.key, "publish_artifact", { artifact_id: id, html: "4", visibility: "public" })).toBe(
      "Changing the visibility of this artifact needs the admin role, and you have editor"
    );
    expect(await refusal(ben.key, "delete_artifact", { artifact_id: id })).toBe("Deleting this artifact needs the admin role, and you have editor");

    await share(ana.key, "artifact", id, { email: "ben@string.example" }, "admin");
    expect((await tool(ben.key, "update_artifact_settings", { artifact_id: id, visibility: "org" })).visibility).toBe("org");
    expect((await share(ben.key, "artifact", id, { email: "cy@string.example" }, "viewer")).principal.email).toBe("cy@string.example");
    expect(await tool(ben.key, "delete_artifact", { artifact_id: id })).toMatchObject({ deleted: true });
    expect(await tool(ben.key, "restore_artifact", { artifact_id: id })).toMatchObject({ id });
    // The page stays its owner's: it is recorded in her organization, and her trash.
    expect(await env.STORE.first<Record<string, string>>("SELECT owner_id, organization_id FROM artifacts WHERE id = ?", [id])).toEqual({
      owner_id: ana.id,
      organization_id: "team"
    });
  });

  test("a folder's role reaches everything filed inside it, its folders included", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const clients = await tool(ana.key, "create_project", { name: "Clients" });
    const acme = await tool(ana.key, "create_project", { name: "Acme", parent_id: clients.id });
    const deep = (await tool(ana.key, "publish_artifact", { title: "Acme pricing", html: "x", project_id: acme.id })).id;
    expect(await refusal(ben.key, "read_artifact", { artifact_id: deep })).toBe(NO_SUCH_ARTIFACT);
    await share(ana.key, "project", clients.id, { email: "ben@string.example" }, "viewer");
    expect((await tool(ben.key, "read_artifact", { artifact_id: deep })).project).toEqual({ id: acme.id, name: "Acme", path: "Clients/Acme" });
    expect(titles(await tool(ben.key, "list_artifacts", { scope: "shared" }))).toEqual(["Acme pricing"]);
    // Moved out of the shared folder, it is private to Ana again.
    await tool(ana.key, "move_artifact", { artifact_id: deep, project_id: "prj_default_team" });
    expect(await refusal(ben.key, "read_artifact", { artifact_id: deep })).toBe(NO_SUCH_ARTIFACT);
  });
});

test("a project-restricted agent key gets no role hint on a not-found, so a missing id and a hidden one read alike", async () => {
  const ana = await person("ana@string.example", "team");
  const project = await tool(ana.key, "create_project", { name: "Allowed" });
  const elsewhere = await tool(ana.key, "create_project", { name: "Elsewhere" });
  const artifact = await tool(ana.key, "publish_artifact", { title: "Outside", html: "x", project_id: elsewhere.id });
  const agent = await agentOf(ana);
  const minted = await mintAgentKey(env.STORE, {
    principalID: agent.id, name: "limited", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null,
    limits: { tools: null, max_visibility: null, projects: [project.id] }
  }, NOW());
  if (!minted) throw new Error("no key minted");
  await share(ana.key, "project", elsewhere.id, { principal_id: agent.id }, "viewer");
  expect(await refusal(minted.secret, "read_artifact", { artifact_id: artifact.id })).toBe(NO_SUCH_ARTIFACT);
  expect(await refusal(minted.secret, "read_project", { project_id: elsewhere.id })).toBe(NO_SUCH_PROJECT);
  expect(await refusal(minted.secret, "read_project", { project_id: project.id })).toBe(NO_SUCH_PROJECT);
  expect(await refusal(minted.secret, "read_artifact", { artifact_id: "art_missing" })).toBe(NO_SUCH_ARTIFACT);
  expect(await refusal(minted.secret, "read_project", { project_id: "prj_missing" })).toBe(NO_SUCH_PROJECT);
  // Inside its projects, a role refusal still says where to get the role.
  await share(ana.key, "project", project.id, { principal_id: agent.id }, "viewer");
  expect(await refusal(minted.secret, "publish_artifact", { title: "x", html: "x", project_id: project.id })).toBe(
    "Publishing into this project needs the editor role, and you have viewer" + stepUp(agent.id, "project", project.id)
  );
});

describe("an agent never holds more than the person who made it", () => {
  test("gets its sponsor's own role on a page, nothing membership gives on a folder, and an organization only up to editor", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const anasFolder = await tool(ana.key, "create_project", { name: "Ana's folder" });
    const orgPage = (await tool(ana.key, "publish_artifact", { title: "Org page", html: "x", visibility: "org" })).id;
    const benAgent = await agentOf(ben, "Ben's Claude");
    const anaAgent = await agentOf(ana, "Ana's Claude");
    const to = (agent: { id: string }) => ({ principal_id: agent.id });

    // Ben sees Ana's folder only as a member, and a role on a folder would reach Ana's private pages in it.
    expect(await refusal(ben.key, "share_resource", { resource_type: "project", resource_id: anasFolder.id, principal: to(benAgent), role: "viewer" })).toBe(
      "You can give nothing on this project, not viewer"
    );
    // Nor is a page he opens only as a member his to pass on; one shared with him is, up to his role.
    expect(await refusal(ben.key, "share_resource", { resource_type: "artifact", resource_id: orgPage, principal: to(benAgent), role: "viewer" })).toBe(
      "You can give nothing on this artifact, not viewer"
    );
    await share(ana.key, "artifact", orgPage, { email: ben.email }, "viewer");
    await share(ben.key, "artifact", orgPage, to(benAgent), "viewer");
    expect(await refusal(ben.key, "share_resource", { resource_type: "artifact", resource_id: orgPage, principal: to(benAgent), role: "editor" })).toBe(
      "You can give at most viewer on this artifact, not editor"
    );
    expect(await refusal(ben.key, "share_resource", { resource_type: "artifact", resource_id: orgPage, principal: to(anaAgent), role: "viewer" })).toBe(
      "Sharing this artifact needs the admin role, and you have viewer"
    );
    expect((await tool(benAgent.key, "read_artifact", { artifact_id: orgPage })).title).toBe("Org page");

    // A grant on the organization makes an agent see what its members see, and file where they may.
    expect(titles(await tool(benAgent.key, "list_artifacts", { scope: "org" }))).toEqual([]);
    await share(ben.key, "org", "team", to(benAgent), "editor");
    expect(titles(await tool(benAgent.key, "list_artifacts", { scope: "org" }))).toEqual(["Org page"]);
    expect((await tool(benAgent.key, "publish_artifact", { title: "In General", html: "x" })).project).toMatchObject({ id: "prj_default_team" });
    expect(await refusal(ben.key, "share_resource", { resource_type: "org", resource_id: "team", principal: to(benAgent), role: "admin" })).toBe(
      "You can give at most editor on this team, not admin"
    );

    // Ana owns her folder and can give her agent anything on it.
    await share(ana.key, "project", anasFolder.id, to(anaAgent), "admin");
    expect((await tool(anaAgent.key, "update_project", { project_id: anasFolder.id, name: "Renamed by the agent" })).name).toBe("Renamed by the agent");
  });

  test("a person makes agents; an agent, a service and a service acting for someone cannot", async () => {
    const ana = await person("ana@string.example", null);
    const agent = await agentOf(ana);
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const plain = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "plain", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null }, NOW())).secret;
    const delegated = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: ana.id, expiresAt: null }, NOW())).secret;
    const reader = await person("ana@string.example", null, "read");
    expect(await refusal(agent.key, "create_agent", { name: "Sub-agent" })).toBe("Only a person can make an agent");
    expect(await refusal(plain, "create_agent", { name: "x" })).toBe("Only a person can make an agent");
    expect(await refusal(delegated, "create_agent", { name: "x" }, { "x-act-as": "ana@string.example" })).toBe("A service acting for someone cannot make agents for them");
    expect(await refusal(reader.key, "create_agent", { name: "x" })).toBe(readOnlyRefused("create_agent"));
    expect(await refusal(ana.key, "create_agent", { name: "x", agent_type: "robot" })).toBe("agent_type must be one of claude, codex, cursor, chatgpt, custom");
    expect(await refusal(ana.key, "create_agent", { name: " " })).toBe("An agent's name is 1 to 100 characters, with no control characters");
    expect((await deniedEvents()).map((event) => event.action)).toEqual(["agent.create.denied", "agent.create.denied", "agent.create.denied", "tool.call.denied"]);
    expect((await tool(ana.key, "list_agents", {})).agents.map((listed: { name: string }) => listed.name)).toEqual(["Claude"]);
    expect((await tool(agent.key, "list_agents", {})).agents).toEqual([]);
  });

  test("a customer's agent is viewer-only, and only for what the customer owns or was shared", async () => {
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
    const cara = await person("cara@example.com", "team");
    const forCara = { "x-act-as": "cara@example.com" };
    const report = (await tool(delegated, "publish_artifact", { title: "Cara's report", html: "r" }, forCara)).id;
    const agent = await agentOf(cara, "Cara's reader");
    expect(await refusal(cara.key, "share_resource", { resource_type: "artifact", resource_id: report, principal: { principal_id: agent.id }, role: "editor" })).toBe(
      "You can give at most viewer on this artifact, not editor"
    );
    await share(cara.key, "artifact", report, { principal_id: agent.id }, "viewer");
    expect(titles(await tool(agent.key, "list_artifacts", {}))).toEqual(["Cara's report"]);
    expect(await refusal(agent.key, "publish_artifact", { artifact_id: report, html: "x" })).toBe("Only the instance's admins and services publish or edit artifacts");
    expect(await refusal(cara.key, "share_resource", { resource_type: "artifact", resource_id: report, principal: { email: "dee@example.com" }, role: "admin" })).toBe(
      "You can give at most viewer on this artifact, not admin"
    );
  });
});

describe("an agent's roles at the moment it uses them", () => {
  test("are never more than its sponsor holds then, whoever gave them", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const plans = await tool(ben.key, "create_project", { name: "Plans" });
    const roadmap = (await tool(ben.key, "publish_artifact", { title: "Roadmap", html: "x", project_id: plans.id })).id;
    const agent = await agentOf(ana);
    await share(ben.key, "project", plans.id, { email: ana.email }, "editor");
    await share(ana.key, "project", plans.id, { principal_id: agent.id }, "editor");
    const draft = (await tool(agent.key, "publish_artifact", { title: "Draft", html: "x", project_id: plans.id })).id;

    // Ben takes Ana's role away. Her agent's grant stays, but it is worth what Ana has left: a member's viewer.
    await tool(ben.key, "unshare_resource", { resource_type: "project", resource_id: plans.id, principal: { email: ana.email } });
    expect(await refusal(agent.key, "publish_artifact", { title: "More", html: "x", project_id: plans.id })).toBe(
      "Publishing into this project needs the editor role, and you have viewer" + stepUp(agent.id, "project", plans.id)
    );
    expect(await refusal(agent.key, "read_artifact", { artifact_id: roadmap })).toBe(NO_SUCH_ARTIFACT + stepUp(agent.id, "artifact", roadmap));
    expect(titles(await tool(agent.key, "list_artifacts", {}))).toEqual(["Draft"]);
    expect((await tool(agent.key, "whoami", {})).grants).toEqual([
      { resource_type: "project", resource_id: plans.id, name: "Plans", role: "viewer", via: "direct", expires_at: null }
    ]);
    expect(await (await page("/agents", ana.cookie)).text()).toContain("Plans <span class=\"muted small\">Viewer <span class=\"muted small\">given Editor, held to what its maker holds now</span>");
    // What the agent made stays as much its own as it would be Ana's.
    expect((await tool(agent.key, "update_artifact_settings", { artifact_id: draft, visibility: "org" })).visibility).toBe("org");

    // Ben can give the agent more himself, and it still gets only what Ana has, until she has it too.
    await share(ben.key, "project", plans.id, { principal_id: agent.id }, "admin");
    expect(await refusal(agent.key, "update_project", { project_id: plans.id, name: "Renamed" })).toBe("Changing this project needs the admin role, and you have viewer" + stepUp(agent.id, "project", plans.id));
    await share(ben.key, "project", plans.id, { email: ana.email }, "editor");
    expect((await tool(agent.key, "read_artifact", { artifact_id: roadmap })).title).toBe("Roadmap");
    expect(await refusal(agent.key, "update_project", { project_id: plans.id, name: "Renamed" })).toBe("Changing this project needs the admin role, and you have editor" + stepUp(agent.id, "project", plans.id));

    // A public page is everyone's to open and nobody's to pass on: a grant would outlast its link.
    const open = (await tool(ben.key, "publish_artifact", { title: "Open", html: "x", visibility: "public" })).id;
    expect(await refusal(ana.key, "share_resource", { resource_type: "artifact", resource_id: open, principal: { principal_id: agent.id }, role: "viewer" })).toBe(
      "You can give nothing on this artifact, not viewer"
    );
  });

  test("stop reaching the team once its sponsor has left it", async () => {
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
    const cara = await person("cara@example.com", "team");
    await person("dee@example.com", "team");
    const update = (await tool(delegated, "publish_artifact", { title: "Dee's update", html: "x", visibility: "org" }, { "x-act-as": "dee@example.com" })).id;
    const agent = await agentOf(cara, "Cara's reader");
    await share(cara.key, "org", "team", { principal_id: agent.id }, "viewer");
    expect(titles(await tool(agent.key, "list_artifacts", { scope: "org" }))).toEqual(["Dee's update"]);

    await recordSignIn(env.STORE, cara.email, "cara", null, NOW());
    expect(titles(await tool(agent.key, "list_artifacts", { scope: "org" }))).toEqual([]);
    expect(await refusal(agent.key, "read_artifact", { artifact_id: update })).toBe(NO_SUCH_ARTIFACT + stepUp(agent.id, "artifact", update));
    expect((await tool(agent.key, "whoami", {})).grants).toEqual([]);
  });
});

describe("a folder made inside someone else's", () => {
  test("stays its maker's only while they can still add to the folder above it", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const cy = await person("cy@string.example", null);
    const clients = await tool(ben.key, "create_project", { name: "Clients" });
    await share(ben.key, "project", clients.id, { email: ana.email }, "editor");
    await share(ben.key, "project", clients.id, { email: cy.email }, "editor");
    const acme = await tool(ana.key, "create_project", { name: "Acme", parent_id: clients.id });
    const filed = async (title: string) => (await tool(cy.key, "publish_artifact", { title, html: "x", project_id: acme.id })).id;
    const before = await filed("Before");
    expect((await tool(ana.key, "read_artifact", { artifact_id: before })).title).toBe("Before");

    await tool(ben.key, "unshare_resource", { resource_type: "project", resource_id: clients.id, principal: { email: ana.email } });
    const after = await filed("After");
    for (const id of [before, after]) expect(await refusal(ana.key, "read_artifact", { artifact_id: id })).toBe(NO_SUCH_ARTIFACT);
    expect(titles(await tool(ana.key, "list_artifacts", { scope: "shared" }))).toEqual([]);
    expect(await refusal(ana.key, "update_project", { project_id: acme.id, name: "Mine" })).toBe("Changing this project needs the admin role, and you have viewer");
    // Ben administers Acme through Clients, but cannot give it back to Ana by moving it where it would be hers alone.
    for (const parent of [null, "prj_default_team"]) {
      expect(await refusal(ben.key, "update_project", { project_id: acme.id, parent_id: parent })).toBe(
        'Only whoever made "Acme" can move it to the top level or into General, where it is theirs alone'
      );
    }
    expect((await tool(ben.key, "update_project", { project_id: acme.id, name: "Acme Corp" })).name).toBe("Acme Corp");

    await share(ben.key, "project", clients.id, { email: ana.email }, "editor");
    expect(titles(await tool(ana.key, "list_artifacts", { scope: "shared" }))).toEqual(["After", "Before"]);
    expect((await tool(ana.key, "update_project", { project_id: acme.id, name: "Acme" })).name).toBe("Acme");
  });
});

describe("what a listing shows", () => {
  test("is exactly what each caller can open, through nested, shared and revoked folders, agents included", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const cy = await person("cy@string.example", null);
    const cara = await person("cara@example.com", "team");
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
    const pages: string[] = [];
    const publish = async (secret: string, title: string, project_id?: string, visibility = "private") =>
      pages.push((await tool(secret, "publish_artifact", { title, html: "x", visibility, ...(project_id ? { project_id } : {}) })).id);

    const clients = await tool(ben.key, "create_project", { name: "Clients" });
    await share(ben.key, "project", clients.id, { email: ana.email }, "editor");
    await share(ben.key, "project", clients.id, { email: cy.email }, "viewer");
    const acme = await tool(ana.key, "create_project", { name: "Acme", parent_id: clients.id });
    const deep = await tool(ana.key, "create_project", { name: "Deep", parent_id: acme.id });
    await publish(ben.key, "Ben in Clients", clients.id);
    await publish(ana.key, "Ana in Acme", acme.id);
    await publish(ben.key, "Ben in Deep", deep.id);
    await publish(ben.key, "Ben in General");
    const team = await tool(ana.key, "create_project", { name: "Team", parent_id: "prj_default_team" });
    await publish(ana.key, "Ana in Team", team.id);
    await publish(ana.key, "Ana's org page", undefined, "org");
    await share(ana.key, "project", team.id, { email: cy.email }, "viewer");
    await share(ana.key, "project", team.id, { email: cara.email }, "viewer");
    pages.push((await tool(delegated, "publish_artifact", { title: "Cara's own", html: "x" }, { "x-act-as": cara.email })).id);
    const agent = await agentOf(ana);
    await share(ana.key, "project", acme.id, { principal_id: agent.id }, "viewer");
    await share(ana.key, "project", team.id, { principal_id: agent.id }, "viewer");
    await tool(ben.key, "unshare_resource", { resource_type: "project", resource_id: clients.id, principal: { email: ana.email } });

    for (const secret of [ana.key, ben.key, cy.key, cara.key, agent.key]) {
      const opened: string[] = [];
      for (const id of pages) {
        const read = await callTool(secret, "read_artifact", { artifact_id: id });
        if (!read.isError) opened.push(read.structuredContent.title);
      }
      expect({ secret, listed: titles(await tool(secret, "list_artifacts", {})) }).toEqual({ secret, listed: opened.sort() });
      // Walking the tree from the top finds exactly the folders the caller can open.
      const listed: string[] = [];
      const parents: (string | null)[] = [null];
      while (parents.length > 0) {
        const parent = parents.shift();
        for (const project of (await tool(secret, "list_projects", parent ? { parent_id: parent } : {})).projects) {
          listed.push(project.id);
          parents.push(project.id);
        }
      }
      const opens: string[] = [];
      for (const id of [clients.id, acme.id, deep.id, team.id, "prj_default_team", "prj_default_42"]) {
        if (!(await callTool(secret, "read_project", { project_id: id })).isError) opens.push(id);
      }
      expect({ secret, listed: listed.sort() }).toEqual({ secret, listed: opens.sort() });
    }
    // Off Clients, Ana keeps her own page in Acme and loses Ben's in Deep, and her agent with her.
    expect(titles(await tool(ana.key, "list_artifacts", { scope: "shared" }))).toEqual([]);
    expect(titles(await tool(agent.key, "list_artifacts", {}))).toEqual(["Ana in Acme", "Ana in Team"]);
  });
});

describe("a top-level folder", () => {
  test("stops being its maker's once they leave the team", async () => {
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
    const cara = await person("cara@example.com", "team");
    await person("dee@example.com", "team");
    const inbox = await tool(cara.key, "create_project", { name: "Inbox" });
    const forCara = { "x-act-as": cara.email };
    await tool(delegated, "share_resource", { resource_type: "project", resource_id: inbox.id, principal: { email: "dee@example.com" }, role: "editor" }, forCara);
    const note = (await tool(delegated, "publish_artifact", { title: "Dee's note", html: "x", project_id: inbox.id }, { "x-act-as": "dee@example.com" })).id;
    expect((await tool(cara.key, "read_artifact", { artifact_id: note })).title).toBe("Dee's note");

    await recordSignIn(env.STORE, cara.email, "cara", null, NOW());
    expect(await refusal(cara.key, "read_artifact", { artifact_id: note })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(cara.key, "read_project", { project_id: inbox.id })).toBe(NO_SUCH_PROJECT);
  });
});

describe("a folder made inside one in General", () => {
  test("stays its maker's only while they can add to the folder above it, like one anywhere else", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const cy = await person("cy@string.example", null);
    await tool(ana.key, "publish_artifact", { title: "Makes General", html: "x" });
    const team = await tool(ana.key, "create_project", { name: "Team", parent_id: "prj_default_team" });
    await share(ana.key, "project", team.id, { email: ben.email }, "editor");
    await share(ana.key, "project", team.id, { email: cy.email }, "editor");
    const acme = await tool(ben.key, "create_project", { name: "Acme", parent_id: team.id });
    await tool(ana.key, "unshare_resource", { resource_type: "project", resource_id: team.id, principal: { email: ben.email } });
    const later = (await tool(cy.key, "publish_artifact", { title: "Later", html: "x", project_id: acme.id })).id;
    expect(await refusal(ben.key, "read_artifact", { artifact_id: later })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(ben.key, "update_project", { project_id: acme.id, name: "Mine" })).toBe("Changing this project needs the admin role, and you have viewer");
    expect(titles(await tool(ben.key, "list_artifacts", { scope: "shared" }))).toEqual([]);

    // Ana made Team directly in General, so it stays hers, with what she makes below it.
    const sub = await tool(ana.key, "create_project", { name: "Sub", parent_id: acme.id });
    expect((await tool(ana.key, "update_project", { project_id: sub.id, name: "Renamed" })).name).toBe("Renamed");
    expect((await tool(ana.key, "read_artifact", { artifact_id: later })).title).toBe("Later");
  });
});

describe("someone who cannot publish", () => {
  test("still makes folders and files their own pages in them, and the pages offer both", async () => {
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
    const cara = await person("cara@example.com", "team");
    const report = (await tool(delegated, "publish_artifact", { title: "Cara's report", html: "r" }, { "x-act-as": "cara@example.com" })).id;
    expect(await (await page("/", cara.cookie)).text()).toContain('<form class="new-folder"');
    const folder = await tool(cara.key, "create_project", { name: "Reports" });
    expect(await (await page(`/a/${report}`, cara.cookie)).text()).toContain(`action="/a/${report}/move"`);
    expect((await tool(cara.key, "move_artifact", { artifact_id: report, project_id: folder.id })).project).toMatchObject({ id: folder.id });
    expect((await tool(cara.key, "update_project", { project_id: folder.id, name: "Old reports" })).name).toBe("Old reports");
    expect(await refusal(cara.key, "publish_artifact", { title: "x", html: "x", project_id: folder.id })).toBe("Only the instance's admins and services publish or edit artifacts");
  });
});

describe("whom a resource is shared with", () => {
  test("its admin sees with a read-only key too", async () => {
    const ana = await person("ana@string.example", null);
    const reader = await person("ana@string.example", null, "read");
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: "x" })).id;
    await share(ana.key, "artifact", id, { email: "ben@string.example" }, "viewer");
    expect((await tool(reader.key, "list_grants", { resource_type: "artifact", resource_id: id })).grants.map((grant: any) => grant.principal.email)).toEqual([
      "ben@string.example"
    ]);
    expect(await refusal(reader.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: "cy@string.example" }, role: "viewer" })).toBe(
      readOnlyRefused("share_resource")
    );
  });
});

describe("a not-found for someone else's agent, and a key for someone who cannot publish", () => {
  test("is recorded like every other refusal", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const cara = await person("cara@example.com", "team");
    const agent = await agentOf(ana);
    // Ben is an admin, who may look at anyone's agent but give none of them keys.
    expect((await page(`/agents/${agent.id}`, ben.cookie)).status).toBe(200);
    expect((await page(`/agents/${agent.id}`, cara.cookie)).status).toBe(404);
    expect((await post(`/agents/${agent.id}/keys`, ben.cookie, { name: "x", scope: "read", expires_days: "30" })).status).toBe(404);
    expect((await post("/keys", cara.cookie, { name: "mine", scope: "read", expires_days: "30" })).status).toBe(403);
    expect((await deniedEvents()).map((event) => [event.action, event.detail.agent_id ?? null])).toEqual([
      ["agent.read.denied", agent.id],
      ["agent.manage.denied", agent.id],
      ["key.create.denied", null]
    ]);
  });
});

describe("service accounts", () => {
  test("hold project grants, and so act as an organization's connector without X-Act-As", async () => {
    const ana = await person("ana@string.example", null);
    const connector = await createService(env.STORE, "connector", NOW());
    const key = (await mintKey(env.STORE, { principalID: connector.id, name: "prod", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null }, NOW())).secret;
    const folder = await tool(ana.key, "create_project", { name: "For the connector" });
    const hidden = (await tool(ana.key, "publish_artifact", { title: "Private brief", html: "x", project_id: folder.id })).id;
    expect(await refusal(key, "read_artifact", { artifact_id: hidden })).toBe(NO_SUCH_ARTIFACT);
    await share(ana.key, "project", folder.id, { principal_id: connector.id }, "editor");
    expect((await tool(key, "read_artifact", { artifact_id: hidden })).title).toBe("Private brief");
    expect((await tool(key, "publish_artifact", { title: "From the connector", html: "x", project_id: folder.id })).owner).toMatchObject({ kind: "service", name: "connector" });
    expect((await tool(key, "whoami", {})).grants).toEqual([
      { resource_type: "org", resource_id: "team", name: "team", role: "editor", via: "org", expires_at: null },
      { resource_type: "project", resource_id: folder.id, name: "For the connector", role: "editor", via: "direct", expires_at: null }
    ]);
  });

  test("acting for someone with X-Act-As, see what was shared with that person", async () => {
    const ana = await person("ana@string.example", null);
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "read", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
    const id = (await tool(ana.key, "publish_artifact", { title: "For Cara", html: "x" })).id;
    await share(ana.key, "artifact", id, { email: "cara@example.com" }, "viewer");
    const listed = (await (await rest(delegated, "GET", "/api/v1/artifacts?scope=all", undefined, { "x-act-as": "cara@example.com" })).json()) as any;
    expect(titles(listed)).toEqual(["For Cara"]);
  });

  test("acting for someone with X-Act-As, reach nothing a role on the team gives that person", async () => {
    const ana = await person("ana@string.example", null);
    const cara = await person("cara@example.com", "team");
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
    const plan = (await tool(ana.key, "publish_artifact", { title: "Staff plan", html: "x", visibility: "org" })).id;
    // Made while she was in the team, it stays hers while she may add to the team's top level, which her grant lets her once she is out of it.
    const folder = (await tool(delegated, "create_project", { name: "Cara's folder" }, { "x-act-as": cara.email })).id;
    await recordSignIn(env.STORE, cara.email, "cara", null, NOW());
    await env.STORE.run("INSERT INTO grants (id, principal_id, resource_type, resource_id, role, granted_by, created_at) VALUES ('grt_cara', ?, 'org', 'team', 'editor', ?, ?)", [
      cara.id,
      ana.id,
      NOW()
    ]);

    expect((await tool(cara.key, "read_artifact", { artifact_id: plan })).title).toBe("Staff plan");
    expect(titles(await tool(cara.key, "list_artifacts", { scope: "all" }))).toEqual(["Staff plan"]);
    expect(names(await tool(cara.key, "list_projects", {}))).toEqual(["Cara's folder", "General"]);
    expect((await tool(cara.key, "update_project", { project_id: folder, name: "Cara's notes" })).name).toBe("Cara's notes");
    expect((await tool(cara.key, "whoami", {})).grants).toEqual([{ resource_type: "org", resource_id: "team", name: "team", role: "editor", via: "direct", expires_at: null }]);

    const forCara = { "x-act-as": cara.email };
    expect(await refusal(delegated, "read_artifact", { artifact_id: plan }, forCara)).toBe(NO_SUCH_ARTIFACT);
    expect((await rest(delegated, "GET", `/api/v1/artifacts/${plan}`, undefined, forCara)).status).toBe(404);
    expect(titles(await tool(delegated, "list_artifacts", { scope: "all" }, forCara))).toEqual([]);
    expect(names(await tool(delegated, "list_projects", {}, forCara))).toEqual([]);
    expect(await refusal(delegated, "read_project", { project_id: folder }, forCara)).toBe(NO_SUCH_PROJECT);
    expect(await refusal(delegated, "update_project", { project_id: folder, name: "Renamed" }, forCara)).toBe(NO_SUCH_PROJECT);
    expect((await tool(delegated, "whoami", {}, forCara)).grants).toEqual([]);
  });
});

describe("every refusal", () => {
  test("is a 404 for what the caller cannot see and a 403 with its reason otherwise, and each is an event", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const cara = await person("cara@example.com", "team");
    // Outside the team, so the team's folders are not hers to see.
    const eve = await person("eve@example.net", null);
    const reader = await person("ana@string.example", null, "read");
    const shared = (await tool(ana.key, "publish_artifact", { title: "Shared", html: "x", visibility: "org" })).id;
    const hidden = (await tool(ana.key, "publish_artifact", { title: "Hidden", html: "x" })).id;
    const trashed = (await tool(ana.key, "publish_artifact", { title: "Trashed", html: "x", visibility: "org" })).id;
    await tool(ana.key, "delete_artifact", { artifact_id: trashed });
    const folder = (await tool(ana.key, "create_project", { name: "Folder" })).id;
    const cases: [string, string, Record<string, unknown>, string, string][] = [
      [ben.key, "read_artifact", { artifact_id: hidden }, NO_SUCH_ARTIFACT, "artifact.read.denied"],
      [ben.key, "publish_artifact", { artifact_id: shared, html: "y" }, "Publishing to this artifact needs the editor role, and you have viewer", "artifact.publish.denied"],
      [ben.key, "update_artifact_settings", { artifact_id: shared, title: "Mine" }, "Editing this artifact needs the editor role, and you have viewer", "artifact.edit.denied"],
      [ben.key, "update_artifact_settings", { artifact_id: shared, visibility: "public" }, "Changing the visibility of this artifact needs the admin role, and you have viewer", "artifact.visibility.denied"],
      [ben.key, "restore_version", { artifact_id: shared, version: 1 }, "Restoring a version of this artifact needs the editor role, and you have viewer", "artifact.restore.denied"],
      [ben.key, "delete_artifact", { artifact_id: shared }, "Deleting this artifact needs the admin role, and you have viewer", "artifact.delete.denied"],
      [ben.key, "move_artifact", { artifact_id: shared, project_id: folder }, "Moving this artifact needs the admin role, and you have viewer", "artifact.move.denied"],
      [ben.key, "share_resource", { resource_type: "artifact", resource_id: shared, principal: { email: "cy@string.example" }, role: "viewer" }, "Sharing this artifact needs the admin role, and you have viewer", "artifact.share.denied"],
      [ben.key, "list_grants", { resource_type: "artifact", resource_id: shared }, "Seeing who this artifact is shared with needs the admin role, and you have viewer", "artifact.grants.denied"],
      [ben.key, "unshare_resource", { resource_type: "artifact", resource_id: shared, principal: { email: "cy@string.example" } }, "Removing someone from this artifact needs the admin role, and you have viewer", "artifact.share.denied"],
      [ben.key, "list_grants", { resource_type: "artifact", resource_id: hidden }, NO_SUCH_ARTIFACT, "artifact.grants.denied"],
      [ben.key, "share_resource", { resource_type: "artifact", resource_id: hidden, principal: { email: "cy@string.example" }, role: "viewer" }, NO_SUCH_ARTIFACT, "artifact.share.denied"],
      [ben.key, "restore_artifact", { artifact_id: trashed }, "Restoring this artifact from the trash needs the admin role, and you have viewer", "artifact.restore_from_trash.denied"],
      [ben.key, "purge_artifact", { artifact_id: trashed }, "Deleting this artifact for good needs the admin role, and you have viewer", "artifact.purge.denied"],
      [ben.key, "update_project", { project_id: folder, name: "Mine" }, "Changing this project needs the admin role, and you have viewer", "project.manage.denied"],
      [ana.key, "update_project", { project_id: "prj_default_team", name: "Mine" }, '"General" is where artifacts published without a project land, so it cannot be changed', "project.manage.denied"],
      [ben.key, "delete_project", { project_id: folder }, "Deleting this project needs the admin role, and you have viewer", "project.delete.denied"],
      [ben.key, "create_project", { name: "Inside", parent_id: folder }, "Creating a project inside this project needs the editor role, and you have viewer", "project.file.denied"],
      [ben.key, "share_resource", { resource_type: "org", resource_id: "team", principal: { email: "cy@string.example" }, role: "viewer" }, "Sharing this team needs the admin role, and you have editor", "org.share.denied"],
      [eve.key, "read_project", { project_id: folder }, NO_SUCH_PROJECT, "project.read.denied"],
      [cara.key, "publish_artifact", { title: "x", html: "x" }, "Only the instance's admins and services publish or edit artifacts", "project.publish.denied"],
      [reader.key, "update_artifact_settings", { artifact_id: shared, visibility: "private" }, readOnlyRefused("update_artifact_settings"), "tool.call.denied"]
    ];
    for (const [secret, name, args, message, action] of cases) {
      const before = (await deniedEvents()).length;
      expect({ name, message: await refusal(secret, name, args) }).toEqual({ name, message });
      const recorded = (await deniedEvents()).slice(before);
      expect({ name, recorded: recorded.some((event) => event.action === action && event.detail.deny_reason === message) }).toEqual({ name, recorded: true });
    }
    // A refused share makes no row for someone never seen before.
    expect(await env.STORE.first<{ n: number }>("SELECT COUNT(*) AS n FROM principals WHERE email = 'cy@string.example'")).toEqual({ n: 0 });
    const [read] = await deniedEvents();
    expect(read).toEqual({
      action: "artifact.read.denied",
      artifact_id: hidden,
      detail: { result: "denied", deny_reason: NO_SUCH_ARTIFACT, status: 404, needs: "viewer", role: null, surface: "mcp", key_id: expect.any(String) }
    });

    // The same over REST, with its status.
    expect((await rest(ben.key, "GET", `/api/v1/artifacts/${hidden}`)).status).toBe(404);
    expect((await rest(ben.key, "DELETE", `/api/v1/artifacts/${shared}`)).status).toBe(403);
    expect((await rest(ben.key, "GET", `/api/v1/artifacts/${shared}/grants`)).status).toBe(403);
  });

  test("in the browser and on the content host is an event too, and a signed-out visitor is no one to record", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const id = (await tool(ana.key, "publish_artifact", { title: "Briefly shared", html: "x", visibility: "org" })).id;
    const config = assertConfig(env);
    const token = await mintViewToken(config, { artifactID: id, version: 1, viewerID: ben.id });
    expect((await send(new Request(contentURL(config, token)))).status).toBe(200);
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "private" });

    expect((await send(new Request(contentURL(config, token)))).status).toBe(404);
    expect((await page(`/a/${id}`, ben.cookie)).status).toBe(404);
    expect((await post(`/a/${id}/settings`, ben.cookie, { visibility: "public" })).status).toBe(404);
    expect((await page(`/a/${id}`)).status).toBe(302);
    const recorded = await deniedEvents();
    expect(recorded.map((event) => [event.action, event.detail.surface])).toEqual([
      ["artifact.read.denied", "browser"],
      ["artifact.read.denied", "browser"],
      ["artifact.visibility.denied", "browser"]
    ]);
  });
});

describe("offboarding", () => {
  test("disabling a person disables the agents they made and revokes those agents' keys, for good", async () => {
    const admin = await person("admin@string.example", null);
    const ana = await person("ana@string.example", null);
    const agent = await agentOf(ana);
    expect((await rest(agent.key, "GET", "/api/v1/me")).status).toBe(200);

    expect((await post(`/admin/principals/${ana.id}/disable`, admin.cookie, {})).status).toBe(303);
    expect((await rest(agent.key, "GET", "/api/v1/me")).status).toBe(401);
    expect(await env.STORE.first<{ disabled: number }>("SELECT CASE WHEN disabled_at IS NULL THEN 0 ELSE 1 END AS disabled FROM principals WHERE id = ?", [agent.id])).toEqual({ disabled: 1 });
    expect(await env.STORE.first<{ live: number }>("SELECT COUNT(*) AS live FROM api_keys WHERE principal_id = ? AND revoked_at IS NULL", [agent.id])).toEqual({ live: 0 });
    const disabled = await env.STORE.first<{ actor_id: string; detail: string }>("SELECT actor_id, detail FROM events WHERE action = 'agent.disable'");
    expect([disabled?.actor_id, JSON.parse(disabled?.detail ?? "{}").reason]).toEqual([admin.id, "sponsor disabled"]);

    expect((await post(`/admin/principals/${ana.id}/enable`, admin.cookie, {})).status).toBe(303);
    expect((await rest(ana.key, "GET", "/api/v1/me")).status).toBe(200);
    expect((await rest(agent.key, "GET", "/api/v1/me")).status).toBe(401);
  });

  test("an agent's key stops with its sponsor even when the agent was not disabled with them", async () => {
    const ana = await person("ana@string.example", null);
    const agent = await agentOf(ana);
    await env.STORE.run("UPDATE principals SET disabled_at = ? WHERE id = ?", [NOW(), ana.id]);
    expect((await rest(agent.key, "GET", "/api/v1/me")).status).toBe(401);
  });
});

describe("the Agents page", () => {
  test("makes an agent with the roles picked and shows its key once; its page edits, rotates, revokes and disables", async () => {
    const ana = await person("ana@string.example", null);
    const folder = await tool(ana.key, "create_project", { name: "Reports" });
    const report = (await tool(ana.key, "publish_artifact", { title: "Weekly", html: "x" })).id;
    const listing = await (await page("/agents", ana.cookie)).text();
    expect(listing).toContain('name="acts_as" value="me"');
    expect(listing).toContain(`name="grant:project:${folder.id}"`);
    expect(listing).toContain(`name="grant:artifact:${report}"`);

    const created = await post("/agents/keys", ana.cookie, {
      name: "laptop",
      acts_as: "new",
      agent_name: "Claude on the laptop",
      agent_type: "claude",
      scope: "read",
      expires_days: "90",
      [`grant:project:${folder.id}`]: "viewer",
      [`grant:artifact:${report}`]: ""
    });
    expect(created.status).toBe(200);
    const shown = await created.text();
    const first = shown.match(/value="(sk_art_[^"]+)"/)?.[1] ?? "";
    expect(shown).toContain("Anyone holding it can read as this agent.");
    const agentID = (await tool(ana.key, "list_agents", {})).agents[0].id;
    const grantsOf = async (secret: string) => (await tool(secret, "whoami", {})).grants.map((grant: { name: string; role: string }) => `${grant.name}:${grant.role}`);
    expect(await grantsOf(first)).toEqual(["Reports:viewer"]);

    const agentPage = await (await page(`/agents/${agentID}`, ana.cookie)).text();
    expect(agentPage).toContain("Claude on the laptop");
    expect(agentPage).toContain(`<a href="/?project=${folder.id}">Reports</a>`);
    expect(agentPage).toContain("laptop");

    expect((await post(`/agents/${agentID}/grants`, ana.cookie, { [`grant:project:${folder.id}`]: "editor", [`grant:artifact:${report}`]: "viewer" })).status).toBe(303);
    expect(await grantsOf(first)).toEqual(["Reports:editor", "Weekly:viewer"]);
    expect((await post(`/agents/${agentID}/grants`, ana.cookie, { [`grant:project:${folder.id}`]: "", [`grant:artifact:${report}`]: "viewer" })).status).toBe(303);
    expect(await grantsOf(first)).toEqual(["Weekly:viewer"]);

    const rotated = await post(`/agents/${agentID}/keys`, ana.cookie, { name: "rotated", scope: "read", expires_days: "90" });
    const second = (await rotated.text()).match(/value="(sk_art_[^"]+)"/)?.[1] ?? "";
    expect(second).toStartWith("sk_art_");
    expect((await post(`/agents/${agentID}/keys`, ana.cookie, { name: "third", scope: "read", expires_days: "90" })).status).toBe(409);
    const firstID = (await tool(ana.key, "list_agents", {})).agents[0].keys.find((key: { name: string }) => key.name === "laptop").id;
    expect((await post(`/agents/${agentID}/keys/${firstID}/revoke`, ana.cookie, {})).status).toBe(303);
    expect((await rest(first, "GET", "/api/v1/me")).status).toBe(401);
    expect((await rest(second, "GET", "/api/v1/me")).status).toBe(200);
    expect(await (await page("/agents", ana.cookie)).text()).toContain("1 live");

    expect((await post(`/agents/${agentID}/disable`, ana.cookie, {})).status).toBe(303);
    expect((await rest(second, "GET", "/api/v1/me")).status).toBe(401);
    expect(await (await page(`/agents/${agentID}`, ana.cookie)).text()).toContain("its keys are revoked and it can do nothing");
  });

  test("lets a customer make a viewer-only agent for their own pages and nothing more", async () => {
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
    const cara = await person("cara@example.com", "team");
    const report = (await tool(delegated, "publish_artifact", { title: "Cara's report", html: "r" }, { "x-act-as": "cara@example.com" })).id;
    const listing = await (await page("/agents", cara.cookie)).text();
    expect(listing).not.toContain('name="acts_as" value="me"');
    expect(listing).toContain(`<select name="grant:artifact:${report}" aria-label="Role on Cara&#39;s report"><option value="">No access</option><option value="viewer">Viewer</option></select>`);

    const fields = { name: "reader", acts_as: "new", agent_name: "My reader", agent_type: "custom", scope: "write", expires_days: "30" };
    expect((await post("/agents/keys", cara.cookie, { ...fields, [`grant:artifact:${report}`]: "editor" })).status).toBe(403);
    // A refused role leaves no agent behind, so trying again makes one agent, not two.
    expect((await tool(cara.key, "list_agents", {})).agents).toEqual([]);
    const created = await post("/agents/keys", cara.cookie, { ...fields, [`grant:artifact:${report}`]: "viewer" });
    const secret = (await created.text()).match(/value="(sk_art_[^"]+)"/)?.[1] ?? "";
    const agents = (await tool(cara.key, "list_agents", {})).agents;
    expect(agents.map((agent: { name: string }) => agent.name)).toEqual(["My reader"]);
    expect(titles(await tool(secret, "list_artifacts", {}))).toEqual(["Cara's report"]);
    expect(await refusal(secret, "update_artifact_settings", { artifact_id: report, visibility: "public" })).toBe(
      "Changing the visibility of this artifact needs the admin role, and you have viewer" + stepUp(agents[0].id, "artifact", report)
    );
    expect((await post("/keys", cara.cookie, { name: "mine", scope: "read", expires_days: "30" })).status).toBe(403);
  });
});

describe("the Share panel", () => {
  test("lets a page's admins share it by email and remove people; nobody else gets it", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: "x", visibility: "org" })).id;
    expect(await (await page(`/a/${id}`, ana.cookie)).text()).toContain(`action="/a/${id}/share"`);
    expect(await (await page(`/a/${id}`, ben.cookie)).text()).not.toContain(`action="/a/${id}/share"`);
    expect((await post(`/a/${id}/share`, ben.cookie, { email: "cy@string.example", role: "viewer" })).status).toBe(403);

    expect((await post(`/a/${id}/share`, ana.cookie, { email: "ben@string.example", role: "editor" })).headers.get("location")).toBe(`/a/${id}`);
    const shared = await (await page(`/a/${id}`, ana.cookie)).text();
    expect(shared).toContain('Share (1)');
    expect(shared).toContain(`<input type="hidden" name="principal_id" value="${ben.id}">`);
    expect((await tool(ben.key, "publish_artifact", { artifact_id: id, html: "y" })).version).toBe(2);
    expect((await post(`/a/${id}/unshare`, ana.cookie, { principal_id: ben.id })).status).toBe(303);
    expect((await tool(ana.key, "list_grants", { resource_type: "artifact", resource_id: id })).grants).toEqual([]);
    expect((await post(`/a/${id}/share`, ana.cookie, { email: "", role: "viewer" })).status).toBe(400);
  });

  test("on a folder lets its admins give people a role on everything in it", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const folder = (await tool(ana.key, "create_project", { name: "Team" })).id;
    expect(await (await page(`/?project=${folder}`, ana.cookie)).text()).toContain(`action="/projects/${folder}/share"`);
    expect(await (await page(`/?project=${folder}`, ben.cookie)).text()).not.toContain(`action="/projects/${folder}/share"`);
    expect(await (await page(`/?project=${folder}`, ben.cookie)).text()).not.toContain('<form class="new-folder"');
    expect((await post(`/projects/${folder}/share`, ana.cookie, { email: "ben@string.example", role: "editor" })).headers.get("location")).toBe(`/?project=${folder}`);
    expect(await (await page(`/?project=${folder}`, ben.cookie)).text()).toContain('<form class="new-folder"');
    expect((await tool(ben.key, "create_project", { name: "Ben's", parent_id: folder })).path).toBe("Team/Ben's");
  });
});

describe("the gallery", () => {
  test("lists under Shared with you what a folder shared with someone holds, private pages and other organizations included", async () => {
    const ana = await person("ana@string.example", null);
    const cara = await person("cara@example.com", "team");
    const team = await tool(ana.key, "create_project", { name: "Team" });
    await tool(ana.key, "publish_artifact", { title: "Secret plan", html: "x", project_id: team.id });
    await share(ana.key, "project", team.id, { email: cara.email }, "viewer");
    expect(await (await page(`/?tab=shared&project=${team.id}`, cara.cookie)).text()).toContain(">Secret plan</a>");
    const shared = await (await page("/?tab=shared", cara.cookie)).text();
    expect(shared).toContain(">Secret plan</a>");
    // It is Ana's private page, which is not Cara's alone.
    expect(shared).toContain('<span class="badge badge-private">Private</span>');
    expect(await (await page("/", ana.cookie)).text()).toContain('<span class="badge badge-private">Only me</span>');
    expect(await (await page(`/?tab=mine&project=${team.id}`, cara.cookie)).text()).not.toContain(">Secret plan</a>");
    for (const tab of ["org", "shared"]) expect(await (await page(`/?tab=${tab}`, ana.cookie)).text()).not.toContain(">Secret plan</a>");
  });
});

describe("a database a person has not migrated to 0009 yet", () => {
  test("answers the sharing tools not enabled yet, keeps everything else as before roles, and shares once migrated", async () => {
    env = buildEnv({}, "0009");
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const folder = await tool(ana.key, "create_project", { name: "Ana's" });
    const id = (await tool(ana.key, "publish_artifact", { title: "Before", html: "x", project_id: folder.id })).id;
    const calls: [string, Record<string, unknown>][] = [
      ["share_resource", { resource_type: "artifact", resource_id: id, principal: { email: "ben@string.example" }, role: "viewer" }],
      ["unshare_resource", { resource_type: "artifact", resource_id: id, principal: { email: "ben@string.example" } }],
      ["list_grants", { resource_type: "artifact", resource_id: id }],
      ["list_agents", {}],
      ["create_agent", { name: "Claude" }]
    ];
    for (const [name, args] of calls) expect(await refusal(ana.key, name, args)).toContain(NOT_ENABLED);
    expect((await rest(ana.key, "GET", `/api/v1/artifacts/${id}/grants`)).status).toBe(503);
    expect((await tool(ana.key, "whoami", {})).grants).toEqual([{ resource_type: "org", resource_id: "team", name: "team", role: "editor", via: "org", expires_at: null }]);
    expect(titles(await tool(ana.key, "list_artifacts", { scope: "shared" }))).toEqual([]);
    // As before roles: a member files into any folder of the organization, and only its creator changes it.
    const bens = await tool(ben.key, "publish_artifact", { title: "Ben's", html: "x", project_id: folder.id });
    expect(bens.project.id).toBe(folder.id);
    expect(await refusal(ben.key, "update_project", { project_id: folder.id, name: "x" })).toBe("Changing this project needs the admin role, and you have editor");
    const agents = await (await page("/agents", ana.cookie)).text();
    expect(agents).toContain('name="acts_as" value="me"');
    expect(agents).not.toContain('value="new"');

    await applyMigrationTo(env.STORE, "0009_principals_grants.sql");
    // Owning a folder now reaches what is filed in it, so what Ben filed in Ana's before roles moves to General.
    expect((await tool(ben.key, "read_artifact", { artifact_id: bens.id })).project.id).toBe("prj_default_team");
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).project.id).toBe(folder.id);
    const moved = await env.STORE.first<{ actor_id: string; detail: string }>("SELECT actor_id, detail FROM events WHERE action = 'artifact.move' AND artifact_id = ?", [bens.id]);
    expect([moved?.actor_id, JSON.parse(moved?.detail ?? "{}")]).toEqual([
      "svc_system",
      { from: folder.id, to: "prj_default_team", reason: "filed under a project someone else made, before roles" }
    ]);
    const agent = await agentOf(ana);
    await share(ana.key, "artifact", id, { principal_id: agent.id }, "viewer");
    expect((await tool(agent.key, "read_artifact", { artifact_id: id })).title).toBe("Before");
  });

  test("callers that send nothing new get the same answers before and after it, whoami's grants, agent fields and list items' analytics aside", async () => {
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
      const http = async (secret: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
        const response = await rest(secret, method, path, body, headers);
        const json = await response.json();
        answers.push([method, path, response.status, json]);
        return json as any;
      };
      const board = await mcp("publish_artifact", { title: "Board", html: "<p>1</p>", visibility: "org" });
      await mcp("publish_artifact", { artifact_id: board.id, html: "<p>2</p>", expected_version: 1 });
      await mcp("read_artifact", { artifact_id: board.id });
      await mcp("list_artifacts", { query: "Board" });
      await mcp("update_artifact_settings", { artifact_id: board.id, visibility: "public" });
      await mcp("list_versions", { artifact_id: board.id });
      await mcp("whoami", {});
      await mcp("delete_artifact", { artifact_id: board.id });
      const created = await http(delegated, "POST", "/api/v1/artifacts", { title: "For Cara", html: "c", visibility: "org" }, forCara);
      await http(delegated, "GET", `/api/v1/artifacts/${created.id}`, undefined, forCara);
      await http(delegated, "PATCH", `/api/v1/artifacts/${created.id}`, { visibility: "public" }, forCara);
      await http(delegated, "GET", "/api/v1/artifacts?scope=all", undefined, forCara);
      await http(delegated, "DELETE", `/api/v1/artifacts/${created.id}`, undefined, forCara);
      return answers;
    }
    const comparable = (answers: unknown[]): unknown => {
      const ids = new Map<string, string>();
      const walk = (node: unknown, key?: string): unknown => {
        if (Array.isArray(node)) return node.map((item) => walk(item));
        if (node !== null && typeof node === "object") return Object.fromEntries(Object.entries(node).filter(([field]) => field !== "analytics").map(([field, value]) => [field, walk(value, field)]));
        if (typeof node !== "string") return node;
        if (key === "next_cursor" || key === "nonce" || key === "purge_after" || key === "public_url") return `<${key}>`;
        if (/^\d{4}-\d\d-\d\dT/.test(node)) return "<time>";
        return node.replace(/\b(art|key|usr|svc|nonce)_[\w-]+/g, (id, kind) => {
          if (!ids.has(id)) ids.set(id, `${kind}_${ids.size + 1}`);
          return ids.get(id) ?? id;
        });
      };
      return walk(answers);
    };
    env = buildEnv({}, "0009");
    const before = await consumerCalls();
    env = buildEnv();
    const after = await consumerCalls();
    expect(comparable(after)).toEqual(comparable(before));
  });
});
