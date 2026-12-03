import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { LINKS_TAG } from "./content";
import { base64Encode } from "./crypto_helpers";
import { createService, createSession, mintAgentKey, mintKey, recordSignIn } from "./identity";
import { APP, applyMigrationTo, blobKeys, buildEnv, FakeContext, readOnlyRefused } from "./testing/fakes";
import { asServed } from "./testing/pages";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const NO_SUCH_ARTIFACT = "No such artifact, or you cannot see it";
const NOT_ENABLED = "Templates are not enabled yet: this server's database is waiting for migration 0019_fork_templates.sql";
const AGENT_TARGET = "An agent publishes only into the projects it was granted: pass project_id (whoami lists them)";
const AWS_KEY = ["AK", "IA", "IOSFODNN7EXAMPLE"].join("");
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 255, 1]);
const asCara = { "x-act-as": "cara@example.com" };

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null = null, scope: "read" | "write" = "write"): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: scope, scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, email, cookie, key: secret };
}

async function readKey(holder: Person): Promise<string> {
  return (await mintKey(env.STORE, { principalID: holder.id, name: "read", scope: "read", canActAs: false, createdBy: holder.id, expiresAt: null }, NOW())).secret;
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

function rest(secret: string, method: string, path: string, body?: unknown) {
  return send(
    new Request(`${APP}${path}`, {
      method,
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  );
}

const page = (path: string, cookie?: string) => send(new Request(`${APP}${path}`, { headers: cookie ? { cookie } : {} }));
const post = (path: string, cookie: string, fields: Record<string, string>) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { cookie, origin: APP }, body: new URLSearchParams(fields) }));

/** A file's bytes as the content host serves them, through the Open full page link the viewer page hands a browser, which serves them as published. */
async function served(id: string, cookie: string, path = "index.html"): Promise<Uint8Array> {
  const full = (await (await page(`/a/${id}`, cookie)).text()).match(/<a class="button icon" href="([^"]+)" target="_blank" rel="noopener noreferrer" aria-label="Open full page"/)?.[1];
  if (!full) throw new Error("viewer page has no Open full page link");
  const response = await send(new Request(full.replace(/&amp;/g, "&").replace(/index\.html$/, path)));
  expect(response.status).toBe(200);
  return new Uint8Array(await response.arrayBuffer());
}

const text = async (id: string, cookie: string) => new TextDecoder().decode(await served(id, cookie));
const count = async (table: string) => (await env.STORE.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))?.n;

async function events(action: string): Promise<{ actor_id: string; artifact_id: string | null; detail: Record<string, unknown> }[]> {
  const rows = await env.STORE.query<{ actor_id: string; artifact_id: string | null; detail: string }>(
    "SELECT actor_id, artifact_id, detail FROM events WHERE action = ? ORDER BY id",
    [action]
  );
  return rows.map((row) => ({ ...row, detail: JSON.parse(row.detail) as Record<string, unknown> }));
}

/** An agent `sponsor` made over MCP, and a key for it as the Agents page would mint. */
async function agentOf(sponsor: Person): Promise<{ id: string; key: string }> {
  const agent = await tool(sponsor.key, "create_agent", { name: "Claude", agent_type: "claude" });
  const minted = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "write", canActAs: false, createdBy: sponsor.id, expiresAt: null }, NOW());
  if (!minted) throw new Error("no key minted");
  return { id: agent.id, key: minted.secret };
}

const share = (secret: string, type: string, id: string, principal: Record<string, string>, role: string) =>
  tool(secret, "share_resource", { resource_type: type, resource_id: id, principal, role });

const SITE = [
  { path: "index.html", content: '<link rel="stylesheet" href="assets/site.css"><img src="assets/logo.png"><h1>Weekly report</h1>' },
  { path: "assets/site.css", content: "h1 { color: #0647d4; }" },
  { path: "assets/logo.png", content: base64Encode(PNG), encoding: "base64" }
];

describe("fork_artifact", () => {
  let ana: Person;
  let ben: Person;

  beforeEach(async () => {
    ana = await person("ana@string.example");
    ben = await person("ben@string.example");
  });

  test("copies a version's files byte for byte to a new link the forker owns, private, in General", async () => {
    const source = await tool(ana.key, "publish_artifact", { title: "Weekly report", description: "Every Monday.", visibility: "org", files: SITE });
    const before = await blobKeys(env.FILES);
    const copy = await tool(ben.key, "fork_artifact", { artifact_id: source.id });

    expect(copy.id).not.toBe(source.id);
    expect(copy).toMatchObject({
      title: "Weekly report",
      description: "Every Monday.",
      visibility: "private",
      version: 1,
      owner: { name: "ben", kind: "user" },
      project: { name: "General", path: "General" },
      is_template: false,
      warnings: []
    });
    expect(copy.url).toBe(`${APP}/a/${copy.id}`);
    expect(copy.forked_from).toEqual({ artifact_id: source.id, version: 1, title: "Weekly report", url: `${APP}/a/${source.id}?v=1` });
    expect(await text(copy.id, ben.cookie)).toBe(asServed(SITE[0].content));
    expect(new TextDecoder().decode(await served(copy.id, ben.cookie, "assets/site.css"))).toBe(SITE[1].content);
    expect(await served(copy.id, ben.cookie, "assets/logo.png")).toEqual(PNG);

    // The copy has files of its own, so deleting or purging the source never takes them.
    const added = (await blobKeys(env.FILES)).filter((key) => !before.includes(key));
    expect(added).toHaveLength(3);
    for (const key of added) expect(key.startsWith(`artifacts/${copy.id}/`)).toBe(true);
    const [original, copied] = await Promise.all([tool(ana.key, "read_artifact", { artifact_id: source.id }), tool(ben.key, "read_artifact", { artifact_id: copy.id })]);
    expect(copied.files).toEqual(original.files);
    expect(copied.version).toMatchObject({ version: 1, message: "", surface: "mcp", forked_from: copy.forked_from });

    const fork = await events("artifact.fork");
    expect(fork).toEqual([{ actor_id: ben.id, artifact_id: source.id, detail: { version: 1, to: copy.id, surface: "mcp", key_id: expect.any(String) } }]);
    const created = (await events("artifact.create")).find((event) => event.artifact_id === copy.id);
    expect(created?.detail).toMatchObject({ version: 1, visibility: "private", organization_id: "team", project_id: "prj_default_team", forked_from: `${source.id}@1` });
  });

  test("forks over REST with a 201: an older version, into a folder, under a title, and shared with the organization", async () => {
    const first = await tool(ana.key, "publish_artifact", { title: "Report", html: "one" });
    await tool(ana.key, "publish_artifact", { artifact_id: first.id, html: "two" });
    const kit = await tool(ana.key, "create_project", { name: "Kit" });
    const response = await rest(ana.key, "POST", `/api/v1/artifacts/${first.id}/fork`, { version: 1, project_id: kit.id, title: "Report, again", visibility: "org" });
    expect(response.status).toBe(201);
    const copy = (await response.json()) as any;
    expect(copy).toMatchObject({ title: "Report, again", visibility: "org", version: 1, project: { id: kit.id, path: "Kit" }, forked_from: { artifact_id: first.id, version: 1 } });
    expect(await text(copy.id, ben.cookie)).toBe(asServed("one"));

    expect((await rest(ana.key, "POST", `/api/v1/artifacts/${first.id}/fork`, { version: 3 })).status).toBe(400);
    expect(await refusal(ana.key, "fork_artifact", { artifact_id: first.id, version: 3 })).toBe("Version 3 does not exist; the current version is 2");
    expect(await refusal(ana.key, "fork_artifact", { artifact_id: first.id, title: "x".repeat(201) })).toBe("title is longer than 200 characters");
  });

  test("a later version of the fork keeps its source, which only its first version records", async () => {
    const source = await tool(ana.key, "publish_artifact", { title: "Report", html: "one", visibility: "org" });
    const copy = await tool(ben.key, "fork_artifact", { artifact_id: source.id });
    const next = await tool(ben.key, "publish_artifact", { artifact_id: copy.id, html: "mine now" });
    expect(next.forked_from).toEqual(copy.forked_from);
    const { versions } = await tool(ben.key, "list_versions", { artifact_id: copy.id });
    expect(versions.map((version: { version: number; forked_from: unknown }) => [version.version, version.forked_from])).toEqual([
      [2, null],
      [1, copy.forked_from]
    ]);
    const listed = (await tool(ben.key, "list_artifacts", { scope: "mine" })).artifacts;
    expect(listed.map((artifact: { id: string; forked_from: unknown }) => [artifact.id, artifact.forked_from])).toEqual([[copy.id, copy.forked_from]]);
    expect((await tool(ana.key, "read_artifact", { artifact_id: source.id })).forked_from).toBeNull();
  });

  test("search finds a copy by what its pages say and by its own title, and says where it came from", async () => {
    const source = await tool(ana.key, "publish_artifact", { title: "Weekly report", html: "<p>Pangolin sightings by region.</p>", visibility: "org" });
    const copy = await tool(ben.key, "fork_artifact", { artifact_id: source.id, title: "Field notes" });
    const found = async (secret: string, query: string, args: Record<string, unknown> = {}) =>
      (await tool(secret, "search_artifacts", { query, ...args })).artifacts.map((artifact: { id: string }) => artifact.id);
    expect(await found(ben.key, "pangolin", { scope: "mine" })).toEqual([copy.id]);
    expect(await found(ana.key, "pangolin")).toEqual([source.id]);
    const [hit] = (await tool(ben.key, "search_artifacts", { query: "field notes" })).artifacts;
    expect(hit).toMatchObject({ id: copy.id, forked_from: { artifact_id: source.id, version: 1 } });
  });

  test("someone who cannot open the source learns only that the page was copied", async () => {
    const secret = await tool(ana.key, "publish_artifact", { title: "Secret plan", html: "plan" });
    const copy = await tool(ana.key, "fork_artifact", { artifact_id: secret.id, title: "Shared plan", visibility: "org" });
    const hidden = { artifact_id: null, version: null, title: null, url: null };
    expect((await tool(ben.key, "read_artifact", { artifact_id: copy.id })).forked_from).toEqual(hidden);
    expect((await tool(ben.key, "list_versions", { artifact_id: copy.id })).versions[0].forked_from).toEqual(hidden);
    const listed = (await tool(ben.key, "list_artifacts", { scope: "org" })).artifacts.find((artifact: { id: string }) => artifact.id === copy.id);
    expect(listed.forked_from).toEqual(hidden);
    const viewer = await (await page(`/a/${copy.id}`, ben.cookie)).text();
    expect(viewer).toContain("forked from a page you cannot open");
    expect(viewer).not.toContain(secret.id);
    expect(viewer).not.toContain("Secret plan");

    const own = await (await page(`/a/${copy.id}`, ana.cookie)).text();
    expect(own).toContain(`forked from <a href="${APP}/a/${secret.id}?v=1">Secret plan v1</a>`);
    await tool(ana.key, "update_artifact_settings", { artifact_id: secret.id, visibility: "org" });
    expect((await tool(ben.key, "read_artifact", { artifact_id: copy.id })).forked_from).toEqual({
      artifact_id: secret.id,
      version: 1,
      title: "Secret plan",
      url: `${APP}/a/${secret.id}?v=1`
    });
    // A source in the trash opens for no one, so its forks stop naming it.
    await tool(ana.key, "delete_artifact", { artifact_id: secret.id });
    expect((await tool(ben.key, "read_artifact", { artifact_id: copy.id })).forked_from).toEqual(hidden);
  });

  test("a page the key cannot read cannot be forked: the same 404 as reading it, and nothing is written", async () => {
    const privatePage = await tool(ana.key, "publish_artifact", { title: "Mine", html: "x" });
    const [artifacts, keys] = [await count("artifacts"), await blobKeys(env.FILES)];
    expect(await refusal(ben.key, "fork_artifact", { artifact_id: privatePage.id })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(ben.key, "fork_artifact", { artifact_id: "art_missing" })).toBe(NO_SUCH_ARTIFACT);
    const response = await rest(ben.key, "POST", `/api/v1/artifacts/${privatePage.id}/fork`, {});
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: { message: NO_SUCH_ARTIFACT } });
    expect(await count("artifacts")).toBe(artifacts);
    expect(await blobKeys(env.FILES)).toEqual(keys);
    expect((await events("artifact.read.denied")).map((event) => [event.actor_id, event.artifact_id])).toEqual([
      [ben.id, privatePage.id],
      [ben.id, privatePage.id]
    ]);

    await tool(ana.key, "delete_artifact", { artifact_id: privatePage.id });
    expect(await refusal(ana.key, "fork_artifact", { artifact_id: privatePage.id })).toContain("This artifact was deleted on");
  });

  test("a read-only key cannot fork, even what it can read, and nothing is written", async () => {
    const source = await tool(ana.key, "publish_artifact", { title: "Report", html: "x", visibility: "org" });
    const reader = await readKey(ben);
    expect((await tool(reader, "read_artifact", { artifact_id: source.id })).file.content).toBe("x");
    const artifacts = await count("artifacts");
    expect(await refusal(reader, "fork_artifact", { artifact_id: source.id })).toBe(readOnlyRefused("fork_artifact"));
    expect((await rest(reader, "POST", `/api/v1/artifacts/${source.id}/fork`, {})).status).toBe(403);
    expect(await count("artifacts")).toBe(artifacts);
    expect((await blobKeys(env.FILES)).filter((key) => !key.startsWith(`artifacts/${source.id}/`))).toEqual([]);
    const denied = await events("tool.call.denied");
    expect(denied[0].detail).toMatchObject({ result: "denied", deny_reason: readOnlyRefused("fork_artifact"), tool: "fork_artifact" });
    expect(denied.map((event) => event.artifact_id)).toEqual([source.id, source.id]);
  });

  test("someone who cannot publish cannot fork, and their viewer page offers no Clone", async () => {
    const helpdesk = (await mintKey(env.STORE, { principalID: (await createService(env.STORE, "helpdesk", NOW())).id, name: "helpdesk", scope: "write", canActAs: true, createdBy: ana.id, expiresAt: null }, NOW())).secret;
    const report = await tool(helpdesk, "publish_artifact", { title: "Your report", html: "for cara", visibility: "public" }, asCara);
    const cara = await person("cara@example.com", "team");
    expect(await refusal(cara.key, "fork_artifact", { artifact_id: report.id })).toBe("Only the instance's admins and services publish or edit artifacts");
    expect(await (await page(`/a/${report.id}`, cara.cookie)).text()).not.toContain(`action="/a/${report.id}/fork"`);
    expect(await (await page(`/a/${report.id}`)).text()).not.toContain(`action="/a/${report.id}/fork"`);
    // A public page from another organization is someone else's work, which staff may still copy into their own.
    const copy = await tool(ana.key, "fork_artifact", { artifact_id: report.id });
    expect(copy).toMatchObject({ visibility: "private", owner: { name: "ana" }, project: { path: "General" } });
    expect(await text(copy.id, ana.cookie)).toBe(asServed("for cara"));
  });

  test("an agent forks only what it can read, into a project where it may publish", async () => {
    const reading = await tool(ana.key, "create_project", { name: "Reading" });
    const writing = await tool(ana.key, "create_project", { name: "Writing" });
    const elsewhere = await tool(ana.key, "create_project", { name: "Elsewhere" });
    const readable = await tool(ana.key, "publish_artifact", { title: "Readable", html: "r", project_id: reading.id });
    const unreadable = await tool(ana.key, "publish_artifact", { title: "Unreadable", html: "u", project_id: elsewhere.id });
    const agent = await agentOf(ana);
    await share(ana.key, "project", reading.id, { principal_id: agent.id }, "viewer");
    await share(ana.key, "project", writing.id, { principal_id: agent.id }, "editor");

    const copy = await tool(agent.key, "fork_artifact", { artifact_id: readable.id, project_id: writing.id });
    expect(copy).toMatchObject({ owner: { kind: "agent", name: "Claude" }, project: { id: writing.id }, forked_from: { artifact_id: readable.id } });
    expect(await refusal(agent.key, "fork_artifact", { artifact_id: readable.id })).toBe(AGENT_TARGET);
    expect(await refusal(agent.key, "fork_artifact", { artifact_id: readable.id, project_id: reading.id })).toBe(
      `Forking into this project needs the editor role, and you have viewer. The person who made this agent can give it a role on project ${reading.id} at ${APP}/agents/${agent.id}`
    );
    expect(await refusal(agent.key, "fork_artifact", { artifact_id: unreadable.id, project_id: writing.id })).toBe(
      `${NO_SUCH_ARTIFACT}. The person who made this agent can give it a role on artifact ${unreadable.id} at ${APP}/agents/${agent.id}`
    );
  });

  test("a public copy may hold no secrets, and a private one is made with warnings", async () => {
    const source = await tool(ana.key, "publish_artifact", { title: "Notes", files: [{ path: "index.html", content: "ok" }, { path: ".env", content: `KEY=${AWS_KEY}` }] });
    const keys = await blobKeys(env.FILES);
    const refused = await refusal(ana.key, "fork_artifact", { artifact_id: source.id, visibility: "public" });
    expect(refused).toContain("This looks like it holds secrets, so it cannot be public: .env line 1: aws_access_key_id (AKIA…)");
    expect(await blobKeys(env.FILES)).toEqual(keys);
    expect(await count("artifacts")).toBe(1);

    const copy = await tool(ana.key, "fork_artifact", { artifact_id: source.id });
    expect(copy.warnings).toEqual([{ path: ".env", line: 1, kind: "aws_access_key_id", masked: "AKIA…" }]);
    expect((await events("artifact.secret_warning")).map((event) => event.artifact_id)).toEqual([source.id, copy.id]);
  });

  test("a copy counts against its organization's quotas and the instance's limits", async () => {
    env = buildEnv({ QUOTA_ARTIFACTS: "2", MAX_FILES: "2" });
    ana = await person("ana@string.example");
    const site = await tool(ana.key, "publish_artifact", { title: "Site", files: SITE.slice(0, 2) });
    await tool(ana.key, "fork_artifact", { artifact_id: site.id });
    expect(await refusal(ana.key, "fork_artifact", { artifact_id: site.id })).toBe(
      "This team has reached its quota of 2 artifacts (quota_artifacts); delete some now (not just to the trash) or ask an admin to raise it"
    );

    env = buildEnv({ MAX_FILES: "3" });
    ana = await person("ana@string.example");
    const big = await tool(ana.key, "publish_artifact", { title: "Big", files: SITE });
    env = { ...env, MAX_FILES: "2" };
    expect(await refusal(ana.key, "fork_artifact", { artifact_id: big.id })).toBe("At most 2 files per artifact");
  });
});

describe("templates", () => {
  let ana: Person;
  let ben: Person;

  beforeEach(async () => {
    ana = await person("ana@string.example");
    ben = await person("ben@string.example");
  });

  /** Marks a template a moment after the last, so newest first is one order. */
  async function mark(type: "artifact" | "project", id: string, template = true): Promise<any> {
    const marked = await tool(ana.key, "set_template", { resource_type: type, resource_id: id, template });
    await Bun.sleep(2);
    return marked;
  }

  test("an admin makes a page or a folder a template, and list_templates lists the ones the caller can see", async () => {
    const weekly = await tool(ana.key, "publish_artifact", { title: "Weekly report", html: "w", visibility: "org" });
    const draft = await tool(ana.key, "publish_artifact", { title: "Draft template", html: "d" });
    const kit = await tool(ana.key, "create_project", { name: "Launch kit", description: "Everything a launch needs." });
    expect(await mark("artifact", weekly.id)).toMatchObject({ id: weekly.id, is_template: true });
    await mark("artifact", draft.id);
    expect(await mark("project", kit.id)).toMatchObject({ id: kit.id, is_template: true });

    const seen = (await tool(ben.key, "list_templates", {})).templates;
    expect(seen.map((template: { resource_type: string; id: string }) => [template.resource_type, template.id])).toEqual([
      ["project", kit.id],
      ["artifact", weekly.id]
    ]);
    expect(seen[0]).toMatchObject({ name: "Launch kit", description: "Everything a launch needs.", is_template: true, path: "Launch kit" });
    expect(seen[1]).toMatchObject({ title: "Weekly report", is_template: true, owner: { name: "ana" } });
    const response = await rest(ben.key, "GET", "/api/v1/templates");
    expect(response.status).toBe(200);
    expect(((await response.json()) as { templates: unknown[] }).templates).toEqual(seen);
    expect((await tool(ana.key, "list_templates", {})).templates.map((template: { id: string }) => template.id)).toEqual([kit.id, draft.id, weekly.id]);

    // Someone outside the team is listed only the templates shared with them.
    const cara = await person("cara@example.com", null);
    expect((await tool(cara.key, "list_templates", {})).templates).toEqual([]);
    await share(ana.key, "artifact", draft.id, { email: "cara@example.com" }, "viewer");
    expect((await tool(cara.key, "list_templates", {})).templates.map((template: { id: string }) => template.id)).toEqual([draft.id]);

    expect((await mark("artifact", weekly.id, false)).is_template).toBe(false);
    expect((await tool(ben.key, "list_templates", {})).templates.map((template: { id: string }) => template.id)).toEqual([kit.id]);
    const set = await events("template.set");
    expect(set.map((event) => [event.artifact_id, event.detail.resource_type, event.detail.project_id ?? null, event.detail.template])).toEqual([
      [weekly.id, "artifact", null, true],
      [draft.id, "artifact", null, true],
      [null, "project", kit.id, true],
      [weekly.id, "artifact", null, false]
    ]);
    // Setting what is already set changes and records nothing.
    await tool(ana.key, "set_template", { resource_type: "project", resource_id: kit.id, template: true });
    expect(await events("template.set")).toHaveLength(4);
  });

  test("a template an admin took down leaves list_templates and the Templates tab until it is reinstated", async () => {
    const weekly = await tool(ana.key, "publish_artifact", { title: "Weekly report", html: "w", visibility: "org" });
    await mark("artifact", weekly.id);
    const listed = async (secret: string) => (await tool(secret, "list_templates", {})).templates.map((template: { id: string }) => template.id);
    expect(await listed(ben.key)).toEqual([weekly.id]);

    expect((await post(`/admin/artifacts/${weekly.id}/takedown`, ana.cookie, { reason: "Phishing" })).status).toBe(303);
    expect(await listed(ben.key)).toEqual([]);
    // Its owner cannot fork it either, so it leaves their list too.
    expect(await listed(ana.key)).toEqual([]);
    const tab = await (await page("/?tab=templates", ben.cookie)).text();
    expect(tab).not.toContain(`action="/a/${weekly.id}/fork"`);
    expect(tab).toContain("No templates yet.");

    expect((await post(`/admin/artifacts/${weekly.id}/reinstate`, ana.cookie, {})).status).toBe(303);
    expect(await listed(ben.key)).toEqual([weekly.id]);
  });

  test("PATCH takes is_template beside the other settings, for an artifact and a project", async () => {
    const report = await tool(ana.key, "publish_artifact", { title: "Report", html: "r" });
    const kit = await tool(ana.key, "create_project", { name: "Kit" });
    const patched = await rest(ana.key, "PATCH", `/api/v1/artifacts/${report.id}`, { title: "Report template", is_template: true });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ title: "Report template", is_template: true });
    const settings = await events("artifact.settings");
    expect(settings.at(-1)?.detail).toMatchObject({ title: "Report template" });
    expect(settings.at(-1)?.detail).not.toHaveProperty("is_template");
    const project = await rest(ana.key, "PATCH", `/api/v1/projects/${kit.id}`, { is_template: true, description: "Start here." });
    expect(await project.json()).toMatchObject({ is_template: true, description: "Start here." });
    expect((await rest(ana.key, "PATCH", `/api/v1/projects/${kit.id}`, { is_template: "yes" })).status).toBe(400);
  });

  test("only an admin of it makes something a template", async () => {
    const report = await tool(ana.key, "publish_artifact", { title: "Report", html: "r", visibility: "org" });
    const kit = await tool(ana.key, "create_project", { name: "Kit" });
    expect(await refusal(ben.key, "set_template", { resource_type: "artifact", resource_id: report.id, template: true })).toBe(
      "Changing whether this artifact is a template needs the admin role, and you have viewer"
    );
    await share(ana.key, "artifact", report.id, { email: ben.email }, "editor");
    expect(await refusal(ben.key, "set_template", { resource_type: "artifact", resource_id: report.id, template: true })).toBe(
      "Changing whether this artifact is a template needs the admin role, and you have editor"
    );
    expect(await refusal(ben.key, "update_artifact_settings", { artifact_id: report.id, title: "Mine", is_template: true })).toBe(
      "Changing whether this artifact is a template needs the admin role, and you have editor"
    );
    expect((await tool(ana.key, "read_artifact", { artifact_id: report.id })).title).toBe("Report");
    expect(await refusal(ben.key, "set_template", { resource_type: "project", resource_id: kit.id, template: true })).toBe(
      "Changing whether this project is a template needs the admin role, and you have viewer"
    );
    expect(await refusal(await readKey(ana), "set_template", { resource_type: "artifact", resource_id: report.id, template: true })).toBe(readOnlyRefused("set_template"));
    expect(await refusal(ana.key, "set_template", { resource_type: "project", resource_id: "prj_default_team", template: true })).toBe(
      '"General" is where artifacts published without a project land, so it cannot be changed'
    );
    expect(await refusal(ana.key, "set_template", { resource_type: "org", resource_id: "team", template: true })).toBe("resource_type must be one of artifact, project");
    expect(await refusal(ana.key, "set_template", { resource_type: "artifact", resource_id: report.id })).toBe("template is required");
    expect(await refusal(ben.key, "set_template", { resource_type: "artifact", resource_id: "art_missing", template: true })).toBe(NO_SUCH_ARTIFACT);
    expect((await events("artifact.template.denied")).length).toBe(3);
    expect((await events("tool.call.denied")).length).toBe(1);
  });

  test("list_templates pages with one cursor across artifacts and projects, and narrows to a project", async () => {
    const outer = await tool(ana.key, "create_project", { name: "Outer" });
    const made: string[] = [];
    for (const [index, kind] of ["artifact", "project", "artifact", "project", "artifact"].entries()) {
      const id =
        kind === "artifact"
          ? (await tool(ana.key, "publish_artifact", { title: `Page ${index}`, html: "x", visibility: "org", ...(index === 4 ? { project_id: outer.id } : {}) })).id
          : (await tool(ana.key, "create_project", { name: `Folder ${index}`, ...(index === 3 ? { parent_id: outer.id } : {}) })).id;
      await mark(kind as "artifact" | "project", id);
      made.unshift(id);
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const result = await tool(ben.key, "list_templates", { limit: 2, ...(cursor ? { cursor } : {}) });
      expect(result.templates.length).toBeLessThanOrEqual(2);
      seen.push(...result.templates.map((template: { id: string }) => template.id));
      cursor = result.next_cursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(made);

    const inside = (await tool(ben.key, "list_templates", { project_id: outer.id })).templates;
    expect(inside.map((template: { id: string }) => template.id)).toEqual([made[0], made[1]]);
    const folders = (await tool(ben.key, "list_templates", { query: "FOLDER" })).templates;
    expect(folders.map((template: { id: string }) => template.id)).toEqual([made[1], made[3]]);
    const pages = await rest(ben.key, "GET", "/api/v1/templates?q=page%202");
    expect(((await pages.json()) as { templates: { id: string }[] }).templates.map((template) => template.id)).toEqual([made[2]]);
    expect((await rest(ben.key, "GET", `/api/v1/templates?project_id=${outer.id}&limit=1`)).status).toBe(200);
    expect(await refusal(ben.key, "list_templates", { project_id: "prj_missing" })).toBe("No such project, or you cannot see it");
  });

  test("list_templates and the Templates tab find titles and names past the 50 bytes D1 takes in a LIKE pattern", async () => {
    const name = "Quarterly business review kit for regional sales teams";
    const kit = await tool(ana.key, "create_project", { name });
    const deck = await tool(ana.key, "publish_artifact", { title: `${name}, slides`, html: "x", visibility: "org" });
    await mark("project", kit.id);
    await mark("artifact", deck.id);
    const ids = (templates: { id: string }[]) => templates.map((template) => template.id);
    expect(ids((await tool(ben.key, "list_templates", { query: name.toUpperCase() })).templates)).toEqual([deck.id, kit.id]);
    expect(ids((await tool(ben.key, "list_templates", { query: `${name}, slides` })).templates)).toEqual([deck.id]);
    const viaREST = await rest(ben.key, "GET", `/api/v1/templates?${new URLSearchParams({ q: name.repeat(4) })}`);
    expect(viaREST.status).toBe(200);
    expect(((await viaREST.json()) as { templates: unknown[] }).templates).toEqual([]);
    const tab = await page(`/?${new URLSearchParams({ tab: "templates", q: name })}`, ben.cookie);
    expect(tab.status).toBe(200);
    expect(await tab.text()).toContain(`/a/${deck.id}`);
  });
});

describe("fork_project", () => {
  let ana: Person;
  let ben: Person;
  let dan: Person;
  let kit: { id: string };

  beforeEach(async () => {
    ana = await person("ana@string.example");
    ben = await person("ben@string.example");
    dan = await person("dan@string.example");
    kit = await tool(ana.key, "create_project", { name: "Launch kit", description: "Everything a launch needs." });
    await tool(ana.key, "publish_artifact", { title: "Checklist", html: "check", visibility: "org", project_id: kit.id });
    await tool(ana.key, "publish_artifact", { title: "Brief", files: SITE, visibility: "org", project_id: kit.id });
    await share(ana.key, "project", kit.id, { email: ben.email }, "editor");
    await tool(ben.key, "publish_artifact", { title: "Ben's notes", html: "notes", project_id: kit.id });
    const old = await tool(ana.key, "create_project", { name: "Old", parent_id: kit.id });
    await tool(ana.key, "publish_artifact", { title: "Archived", html: "old", visibility: "org", project_id: old.id });
  });

  test("copies every artifact filed in it that the caller can open into a new folder, each private, and not the folders inside it", async () => {
    const forked = await tool(dan.key, "fork_project", { project_id: kit.id, name: "Dan's launch" });
    expect(forked.project).toMatchObject({ name: "Dan's launch", path: "Dan's launch", parent_id: null, description: "Everything a launch needs.", is_template: false });
    expect(forked.artifacts.map((artifact: { title: string }) => artifact.title).sort()).toEqual(["Brief", "Checklist"]);
    for (const artifact of forked.artifacts) {
      expect(artifact).toMatchObject({ visibility: "private", owner: { name: "dan" }, project: { id: forked.project.id }, forked_from: { version: 1, title: artifact.title } });
    }
    const brief = forked.artifacts.find((artifact: { title: string }) => artifact.title === "Brief");
    expect(await served(brief.id, dan.cookie, "assets/logo.png")).toEqual(PNG);
    expect((await tool(dan.key, "list_projects", {})).projects.map((project: { name: string }) => project.name)).toContain("Dan's launch");
    expect((await tool(dan.key, "list_projects", { parent_id: forked.project.id })).projects).toEqual([]);
    const created = (await events("project.create")).find((event) => event.detail.project_id === forked.project.id);
    expect(created?.detail).toMatchObject({ name: "Dan's launch", forked_from: kit.id, organization_id: "team" });
    expect((await events("artifact.fork")).map((event) => event.detail.to).sort()).toEqual(forked.artifacts.map((artifact: { id: string }) => artifact.id).sort());

    // Ana owns the folder, so her copy takes Ben's private notes too; inside a folder of hers, over REST.
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const response = await rest(ana.key, "POST", `/api/v1/projects/${kit.id}/fork`, { name: "Q4 launch", parent_id: reports.id });
    expect(response.status).toBe(201);
    const copied = (await response.json()) as any;
    expect(copied.project).toMatchObject({ path: "Reports/Q4 launch", parent_id: reports.id });
    expect(copied.artifacts.map((artifact: { title: string }) => artifact.title).sort()).toEqual(["Ben's notes", "Brief", "Checklist"]);
  });

  test("is refused for a name taken, a read-only key, someone who cannot publish and too many files, writing nothing", async () => {
    const before = { artifacts: await count("artifacts"), projects: await count("projects"), keys: await blobKeys(env.FILES) };
    expect(await refusal(dan.key, "fork_project", { project_id: kit.id, name: "Launch kit" })).toBe('There is already a project named "Launch kit" there; pick another name');
    expect(await refusal(await readKey(dan), "fork_project", { project_id: kit.id, name: "Copy" })).toBe(readOnlyRefused("fork_project"));
    expect(await refusal(dan.key, "fork_project", { project_id: "prj_missing", name: "Copy" })).toBe("No such project, or you cannot see it");
    expect(await refusal(dan.key, "fork_project", { project_id: kit.id })).toBe("name is required");
    await share(ana.key, "project", kit.id, { email: "cara@example.com" }, "viewer");
    const cara = await person("cara@example.com", "team");
    expect(await refusal(cara.key, "fork_project", { project_id: kit.id, name: "Copy" })).toBe("Only the instance's admins and services publish or edit artifacts");
    env = { ...env, MAX_FILES: "3" };
    expect(await refusal(dan.key, "fork_project", { project_id: kit.id, name: "Copy" })).toBe(
      '"Launch kit" holds 4 files and 133 B you can open, and a project forks whole with at most 3 files and 25.0 MB, as much as one publish; fork its artifacts one at a time with fork_artifact'
    );
    expect({ artifacts: await count("artifacts"), projects: await count("projects"), keys: await blobKeys(env.FILES) }).toEqual(before);
  });

  test("spends one of the key's daily publishes for every artifact it copies", async () => {
    env = { ...env, QUOTA_PUBLISHES_PER_DAY: "3" };
    // Ben has spent one on his notes, and sees three pages to copy.
    expect(await refusal(ben.key, "fork_project", { project_id: kit.id, name: "Ben's copy" })).toBe(
      "This API key's quota of 3 publishes a day (quota_publishes_per_day) has no room left today for the 3 this makes; try again later or ask an admin to raise it"
    );
    expect((await tool(dan.key, "fork_project", { project_id: kit.id, name: "Dan's copy" })).artifacts).toHaveLength(2);
    const checklist = (await tool(dan.key, "list_artifacts", { project_id: kit.id })).artifacts.find((artifact: { title: string }) => artifact.title === "Checklist");
    await tool(dan.key, "fork_artifact", { artifact_id: checklist.id });
    expect(await refusal(dan.key, "fork_artifact", { artifact_id: checklist.id })).toBe(
      "This API key has used its quota of 3 publishes a day (quota_publishes_per_day); try again later or ask an admin to raise it"
    );
  });
});

describe("the gallery and the viewer page", () => {
  let ana: Person;
  let ben: Person;

  beforeEach(async () => {
    ana = await person("ana@string.example");
    ben = await person("ben@string.example");
  });

  test("Clone copies the version in view into a page of the viewer's, for anyone who can read it and publish", async () => {
    const source = await tool(ana.key, "publish_artifact", { title: "Report", html: "one", visibility: "org" });
    await tool(ana.key, "publish_artifact", { artifact_id: source.id, html: "two" });
    const viewer = await (await page(`/a/${source.id}?v=1`, ben.cookie)).text();
    expect(viewer).toContain('<summary class="button">Clone</summary>');
    expect(viewer).toContain(`action="/a/${source.id}/fork"`);
    expect(viewer).toContain('<input type="hidden" name="version" value="1">');
    // Clone lands where a new page does, so the page loads no folders for it.
    expect(viewer).not.toContain('name="project_id"');

    const cloned = await post(`/a/${source.id}/fork`, ben.cookie, { version: "1", title: "My report" });
    expect(cloned.status).toBe(303);
    const copyID = cloned.headers.get("location")?.match(/^\/a\/(art_[\w-]+)$/)?.[1];
    if (!copyID) throw new Error(`no copy: ${cloned.headers.get("location")}`);
    expect(await text(copyID, ben.cookie)).toBe(asServed("one"));
    const copy = await (await page(`/a/${copyID}`, ben.cookie)).text();
    expect(copy).toContain(`forked from <a href="${APP}/a/${source.id}?v=1">Report v1</a>`);
    expect(copy).toContain('<span class="muted small">forked from Report v1</span>');
    expect(await tool(ben.key, "read_artifact", { artifact_id: copyID })).toMatchObject({ title: "My report", project: { path: "General" } });
  });

  test("the Templates tab lists templates with Use template, which forks a page or a folder", async () => {
    const weekly = await tool(ana.key, "publish_artifact", { title: "Weekly report", html: "w", visibility: "org" });
    const kit = await tool(ana.key, "create_project", { name: "Launch kit" });
    await tool(ana.key, "publish_artifact", { title: "Checklist", html: "check", visibility: "org", project_id: kit.id });
    await tool(ana.key, "set_template", { resource_type: "artifact", resource_id: weekly.id, template: true });
    await tool(ana.key, "set_template", { resource_type: "project", resource_id: kit.id, template: true });

    const tab = await (await page("/?tab=templates", ben.cookie)).text();
    expect(tab).toContain('class="on">Templates</a>');
    // A template folder opens on the tab that lists its pages: Org, since it is Ana's and Ben holds no grant on it.
    expect(tab).toContain(`href="/?tab=org&amp;project=${kit.id}">Launch kit</a>`);
    expect(await (await page(`/?tab=org&project=${kit.id}`, ben.cookie)).text()).toContain("Checklist");
    expect(tab).toContain("Weekly report");
    expect(tab).toContain(`action="/a/${weekly.id}/fork"`);
    expect(tab).toContain(`action="/projects/${kit.id}/fork"`);
    expect(tab).toContain('<option value="">Top level</option>');
    expect(tab).toContain('<option value="prj_default_team">General</option>');
    expect(await (await page("/?tab=mine", ben.cookie)).text()).not.toContain("Weekly report");
    const searched = await (await page("/?tab=templates&q=launch", ben.cookie)).text();
    expect(searched).toContain(`action="/projects/${kit.id}/fork"`);
    expect(searched).not.toContain(`action="/a/${weekly.id}/fork"`);

    const used = await post(`/projects/${kit.id}/fork`, ben.cookie, { name: "Ben's launch", parent_id: "" });
    expect(used.status).toBe(303);
    const projectID = new URL(used.headers.get("location") ?? "", APP).searchParams.get("project");
    const copies = (await tool(ben.key, "list_artifacts", { project_id: projectID })).artifacts;
    expect(copies.map((artifact: { title: string; visibility: string }) => [artifact.title, artifact.visibility])).toEqual([["Checklist", "private"]]);

    const cara = await person("cara@example.com", "team");
    await share(ana.key, "artifact", weekly.id, { email: cara.email }, "viewer");
    const customers = await (await page("/?tab=templates", cara.cookie)).text();
    expect(customers).toContain("Weekly report");
    expect(customers).not.toContain(`action="/a/${weekly.id}/fork"`);
  });
});

describe("a database a person has not migrated to 0019 yet", () => {
  test("still forks, with the source only in its events; templates answer that they are not enabled; once migrated both work", async () => {
    env = buildEnv({}, "0019");
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const source = await tool(ana.key, "publish_artifact", { title: "Report", files: SITE, visibility: "org" });
    const copy = await tool(ben.key, "fork_artifact", { artifact_id: source.id });
    expect(copy).toMatchObject({ forked_from: null, is_template: false, owner: { name: "ben" } });
    expect(await served(copy.id, ben.cookie, "assets/logo.png")).toEqual(PNG);
    expect((await tool(ben.key, "list_versions", { artifact_id: copy.id })).versions[0].forked_from).toBeNull();
    expect((await events("artifact.create")).find((event) => event.artifact_id === copy.id)?.detail).toMatchObject({ forked_from: `${source.id}@1` });
    expect((await events("artifact.fork")).map((event) => event.detail.to)).toEqual([copy.id]);

    expect(await refusal(ana.key, "set_template", { resource_type: "artifact", resource_id: source.id, template: true })).toBe(NOT_ENABLED);
    expect(await refusal(ana.key, "update_artifact_settings", { artifact_id: source.id, title: "Renamed", is_template: true })).toBe(NOT_ENABLED);
    expect((await tool(ana.key, "read_artifact", { artifact_id: source.id })).title).toBe("Report");
    expect(await refusal(ana.key, "list_templates", {})).toBe(NOT_ENABLED);
    expect((await rest(ana.key, "GET", "/api/v1/templates")).status).toBe(503);
    expect((await rest(ana.key, "PATCH", `/api/v1/artifacts/${source.id}`, { is_template: true })).status).toBe(503);
    expect(await (await page("/?tab=templates", ana.cookie)).text()).toContain("Templates are not enabled yet.");
    expect((await tool(ana.key, "update_artifact_settings", { artifact_id: source.id, title: "Renamed" })).title).toBe("Renamed");
    const kit = await tool(ana.key, "create_project", { name: "Kit" });
    await tool(ana.key, "publish_artifact", { title: "In the kit", html: "k", project_id: kit.id });
    expect((await tool(ana.key, "fork_project", { project_id: kit.id, name: "Kit copy" })).artifacts).toHaveLength(1);

    await applyMigrationTo(env.STORE, "0019_fork_templates.sql");
    const after = await tool(ben.key, "fork_artifact", { artifact_id: source.id });
    expect(after.forked_from).toMatchObject({ artifact_id: source.id, version: 1 });
    expect((await tool(ben.key, "read_artifact", { artifact_id: copy.id })).forked_from).toBeNull();
    expect((await tool(ana.key, "set_template", { resource_type: "artifact", resource_id: source.id, template: true })).is_template).toBe(true);
    expect((await tool(ben.key, "list_templates", {})).templates.map((template: { id: string }) => template.id)).toEqual([source.id]);
  });
});
