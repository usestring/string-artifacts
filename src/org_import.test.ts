import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCLI } from "./cli";
import { assertConfig, TEAM } from "./config";
import { createService, mintKey, recordSignIn } from "./identity";
import { runJobs } from "./jobs";
import { EXPORT_FORMAT, EXPORT_FORMAT_VERSION, type Manifest } from "./manifest";
import { Settings } from "./settings";
import { APP, blobKeys, buildEnv, FakeContext, type TestEnv } from "./testing/fakes";
import { exportOrganization, importOrganization, type Transfer } from "./transfer";
import worker from "./worker";

const directory = mkdtempSync(join(tmpdir(), "artifacts-transfer-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
let made = 0;
const NOW = () => new Date().toISOString();
const DAY = 86_400_000;

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };

/** One instance, with the people who use it. */
class Instance {
  readonly ctx = new FakeContext();
  constructor(readonly env: TestEnv) {}

  readonly fetch = ((input: string | URL | Request, init?: RequestInit) => worker.fetch(new Request(input, init), this.env, this.ctx)) as typeof fetch;

  async person(email: string, organizationID: string | null = null, scope: "read" | "write" = "write"): Promise<{ id: string; key: string }> {
    const user = await recordSignIn(this.env.STORE, email, email.split("@")[0], organizationID, NOW());
    const { secret } = await mintKey(this.env.STORE, { principalID: user.id, name: scope, scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
    return { id: user.id, key: secret };
  }

  /** An admin of the organization by a grant on it, which no tool gives: sharing an organization stops at editor. */
  async admin(email: string, organizationID: string, scope: "read" | "write" = "write"): Promise<{ id: string; key: string }> {
    const who = await this.person(email, organizationID, scope);
    await this.env.STORE.run(
      "INSERT INTO grants (id, principal_id, resource_type, resource_id, role, granted_by, created_at) VALUES (?, ?, 'org', ?, 'admin', ?, ?) ON CONFLICT DO NOTHING",
      [`grt_admin_${who.id}`, who.id, organizationID, who.id, NOW()]
    );
    return who;
  }

  async call(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<ToolResult> {
    const response = await this.fetch(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    });
    return ((await response.json()) as { result: ToolResult }).result;
  }

  async ok(secret: string, name: string, args: Record<string, unknown>): Promise<any> {
    const result = await this.call(secret, name, args);
    if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
    return result.structuredContent;
  }

  transfer(key: string): Transfer {
    return { url: APP, key, say: () => {}, fetch: this.fetch, pollMs: 0 };
  }

  events(action: string) {
    return this.env.STORE.query<{ actor_id: string; artifact_id: string | null; detail: string }>("SELECT actor_id, artifact_id, detail FROM events WHERE action = ? ORDER BY id", [action]);
  }
}

const fresh = () => join(directory, String(++made));

let source: Instance;
let target: Instance;
let quiet: ReturnType<typeof spyOn>;
beforeEach(() => {
  source = new Instance(buildEnv());
  target = new Instance(buildEnv());
  quiet = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => quiet.mockRestore());

/** The staff organization on the source: pages, folders, people and an agent, as a team leaves them. */
async function seed() {
  const ana = await source.admin("ana@string.example", TEAM.id);
  const ben = await source.person("ben@string.example");
  const draft = (await source.ok(ana.key, "publish_artifact", { title: "Draft", html: "<p>one</p>", provenance: { agent: "claude-code", model: "claude-opus-5-5" } })).id;
  await source.ok(ana.key, "publish_artifact", { artifact_id: draft, html: "<p>two</p>", message: "second" });
  await source.ok(ana.key, "restore_version", { artifact_id: draft, version: 1 });
  const site = (
    await source.ok(ben.key, "publish_artifact", {
      title: "Site",
      visibility: "org",
      files: [
        { path: "index.html", content: "<script src='js/app.js'></script>" },
        { path: "js/app.js", content: "console.log(1)" },
        { path: "logo.png", content: "iVBORw0KGgo=", encoding: "base64" }
      ]
    })
  ).id;
  const open = (await source.ok(ana.key, "publish_artifact", { title: "Open", html: "hello", visibility: "public" })).id;
  const plans = (await source.ok(ana.key, "create_project", { name: "Plans", description: "Q4" })).id;
  const launch = (await source.ok(ana.key, "create_project", { name: "Launch", parent_id: plans })).id;
  const filed = (await source.ok(ana.key, "publish_artifact", { title: "Launch plan", html: "launch", project_id: launch })).id;
  await source.ok(ana.key, "share_resource", { resource_type: "artifact", resource_id: draft, principal: { email: "cara@example.com" }, role: "viewer" });
  await source.ok(ana.key, "share_resource", { resource_type: "project", resource_id: plans, principal: { email: "ben@string.example" }, role: "editor" });
  await source.ok(ana.key, "favorite_resource", { resource_type: "artifact", resource_id: draft });
  await source.ok(ana.key, "favorite_resource", { resource_type: "project", resource_id: plans });
  await source.ok(ben.key, "favorite_resource", { resource_type: "artifact", resource_id: site });
  await source.ok(ana.key, "update_artifact_settings", { artifact_id: draft, comments_mode: "shared" });
  const thread = (await source.ok(ben.key, "create_comment", { artifact_id: site, body: "Is the logo final?" })).id as string;
  await source.ok(ana.key, "reply_to_comment", { comment_id: thread, body: "Yes, ship it." });
  await source.ok(ben.key, "resolve_comment", { comment_id: thread });
  const dropped = (await source.ok(ben.key, "create_comment", { artifact_id: site, body: "Typo" })).id as string;
  await source.ok(ben.key, "delete_comment", { comment_id: dropped });
  const agent = await source.ok(ana.key, "create_agent", { name: "Claude on Ana's laptop", agent_type: "claude" });
  await source.ok(ana.key, "share_resource", { resource_type: "project", resource_id: launch, principal: { principal_id: agent.id }, role: "viewer" });
  return { ana, ben, draft, site, open, plans, launch, filed, thread, agent: agent.id as string };
}

/** Every file of every version, as read_artifact returns it. */
async function contents(instance: Instance, key: string, id: string): Promise<Record<string, string>> {
  const read: Record<string, string> = {};
  const versions = (await instance.ok(key, "list_versions", { artifact_id: id })).versions as { version: number }[];
  for (const { version } of versions) {
    const first = await instance.ok(key, "read_artifact", { artifact_id: id, version });
    for (const file of first.files as { path: string }[]) {
      read[`${version}/${file.path}`] = (await instance.ok(key, "read_artifact", { artifact_id: id, version, path: file.path })).file.content;
    }
  }
  return read;
}

describe("moving a team", () => {
  test("brings every page, version, folder, grant and agent to another instance, with the same ids, readable as it was", async () => {
    const seeded = await seed();
    const out = fresh();
    const done = await exportOrganization(source.transfer(seeded.ana.key), { out });
    expect(done).toMatchObject({ directory: out, artifacts: 4, versions: 6 });
    expect(existsSync(join(out, "files", seeded.site, "1", "js", "app.js"))).toBe(true);

    const ana = await target.admin("ana@string.example", TEAM.id);
    const result = await importOrganization(target.transfer(ana.key), { dir: out });
    expect(result).toMatchObject({ status: "done", summary: { artifacts: { committed: 4, failed: 0 }, projects: { imported: 2, merged: 1 } } });

    const listed = (await target.ok(ana.key, "list_artifacts", { scope: "all" })).artifacts as { id: string; title: string; visibility: string; owner: { email: string } }[];
    expect(listed.map((artifact) => artifact.id).sort()).toEqual([seeded.draft, seeded.site, seeded.open, seeded.filed].sort());
    expect(listed.find((artifact) => artifact.id === seeded.site)).toMatchObject({ visibility: "org", owner: { email: "ben@string.example" } });
    for (const id of [seeded.draft, seeded.site, seeded.open, seeded.filed]) {
      expect(await contents(target, ana.key, id)).toEqual(await contents(source, seeded.ana.key, id));
    }
    const versions = (await target.ok(ana.key, "list_versions", { artifact_id: seeded.draft })).versions;
    expect(versions.map((version: any) => [version.version, version.restored_from, version.made_by?.agent ?? null])).toEqual([
      [3, 1, null],
      [2, null, null],
      [1, null, "claude-code"]
    ]);
    const prefixes = await target.env.STORE.query<{ version: number; blob_prefix: string }>("SELECT version, blob_prefix FROM versions WHERE artifact_id = ? ORDER BY version", [seeded.draft]);
    expect(prefixes[2].blob_prefix).toBe(prefixes[0].blob_prefix);
    expect(prefixes[1].blob_prefix).not.toBe(prefixes[0].blob_prefix);

    expect((await target.ok(ana.key, "read_project", { project_id: seeded.launch })).path).toBe("Plans/Launch");
    expect((await target.ok(ana.key, "read_artifact", { artifact_id: seeded.filed })).project).toMatchObject({ id: seeded.launch, path: "Plans/Launch" });
    expect((await target.ok(ana.key, "list_grants", { resource_type: "artifact", resource_id: seeded.draft })).grants).toEqual([
      expect.objectContaining({ role: "viewer", principal: expect.objectContaining({ email: "cara@example.com" }) })
    ]);
    expect((await target.ok(ana.key, "list_grants", { resource_type: "project", resource_id: seeded.plans })).grants).toEqual([
      expect.objectContaining({ role: "editor", principal: expect.objectContaining({ email: "ben@string.example" }) })
    ]);
    const agents = (await target.ok(ana.key, "list_agents", {})).agents;
    expect(agents).toEqual([expect.objectContaining({ id: seeded.agent, name: "Claude on Ana's laptop", agent_type: "claude", keys: [] })]);
    expect(agents[0].grants).toEqual([expect.objectContaining({ resource_type: "project", resource_id: seeded.launch, role: "viewer" })]);

    // A public page opens signed out, from the content host, as it did, and every page is found by its words at once.
    const page = await target.fetch(`${APP}/a/${seeded.open}`);
    expect(page.status).toBe(200);
    expect((await target.ok(ana.key, "search_artifacts", { query: "launch" })).artifacts.map((artifact: { id: string }) => artifact.id)).toEqual([seeded.filed]);
    for (const action of ["org.import", "org.import.done"]) expect(await target.events(action)).toHaveLength(1);
    const imported = await target.events("artifact.import");
    expect(imported.map((event) => event.artifact_id).sort()).toEqual([seeded.draft, seeded.site, seeded.open, seeded.filed].sort());
    expect(JSON.parse(imported[0].detail)).toMatchObject({ import_id: result.import_id, surface: "rest" });
    expect(await target.events("project.import")).toHaveLength(2);
    expect(await target.events("agent.import")).toHaveLength(1);
    expect((await target.events("grant.import")).length).toBeGreaterThanOrEqual(3);
    expect(result.summary.favorites).toEqual({ imported: 3, skipped: 0 });
    // The thread comes with its reply and its resolution, under the same id; the deleted comment stays behind.
    expect(result.summary.comments).toEqual({ imported: 2, skipped: 0 });
    const people = new Map((await target.env.STORE.query<{ id: string; email: string }>("SELECT id, email FROM principals WHERE kind = 'user'")).map((row) => [row.email, row.id]));
    const threads = (await target.ok(ana.key, "list_comments", { artifact_id: seeded.site, status: "all" })).comments;
    expect(threads).toEqual([
      expect.objectContaining({
        id: seeded.thread,
        body: "Is the logo final?",
        resolved: true,
        author: expect.objectContaining({ id: people.get("ben@string.example") }),
        replies: [expect.objectContaining({ body: "Yes, ship it.", author: expect.objectContaining({ id: people.get("ana@string.example") }) })]
      })
    ]);
    expect((await target.env.STORE.first<{ comments_mode: string | null }>("SELECT comments_mode FROM artifacts WHERE id = ?", [seeded.draft]))?.comments_mode).toBe("shared");
    const stars = await target.env.STORE.query<{ email: string; resource_type: string; resource_id: string }>(
      "SELECT p.email, f.resource_type, f.resource_id FROM favorites f JOIN principals p ON p.id = f.principal_id ORDER BY p.email, f.resource_type"
    );
    expect(stars).toEqual([
      { email: "ana@string.example", resource_type: "artifact", resource_id: seeded.draft },
      { email: "ana@string.example", resource_type: "project", resource_id: seeded.plans },
      { email: "ben@string.example", resource_type: "artifact", resource_id: seeded.site }
    ]);
  }, 30_000);

  test("into the instance it came from, makes new ids where the old ones are taken and joins folders of the same name", async () => {
    const seeded = await seed();
    const out = fresh();
    await exportOrganization(source.transfer(seeded.ana.key), { out });
    const result = await importOrganization(source.transfer(seeded.ana.key), { dir: out });
    expect(result.summary).toMatchObject({ artifacts: { committed: 4 }, projects: { imported: 0, merged: 3 } });
    const drafts = (await source.ok(seeded.ana.key, "list_artifacts", { scope: "all", query: "Draft" })).artifacts as { id: string }[];
    expect(drafts).toHaveLength(2);
    expect(drafts.map((artifact) => artifact.id)).toContain(seeded.draft);
    const copy = drafts.find((artifact) => artifact.id !== seeded.draft)!;
    expect(await contents(source, seeded.ana.key, copy.id)).toEqual(await contents(source, seeded.ana.key, seeded.draft));
    expect((await source.ok(seeded.ana.key, "list_projects", {})).projects.map((project: any) => project.name).sort()).toEqual(["General", "Plans"]);
  }, 30_000);

  test("leaves out a file the source's file store lost, names it, and moves the rest", async () => {
    const seeded = await seed();
    const lost = (await source.env.FILES.list(`artifacts/${seeded.site}/`)).keys.find((key) => key.endsWith("/js/app.js"))!;
    await source.env.FILES.delete([lost]);
    const out = fresh();
    await exportOrganization(source.transfer(seeded.ana.key), { out });
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as Manifest;
    expect(manifest.skipped).toEqual([{ artifact_id: seeded.site, version: 1, path: "js/app.js", reason: "missing from the file store" }]);
    expect(manifest.artifacts.find((artifact) => artifact.id === seeded.site)!.versions[0].files.map((file) => file.path)).toEqual(["index.html", "logo.png"]);

    const ana = await target.admin("ana@string.example", TEAM.id);
    const result = await importOrganization(target.transfer(ana.key), { dir: out });
    expect(result.summary.artifacts).toMatchObject({ committed: 4, failed: 0 });
    expect(Object.keys(await contents(target, ana.key, seeded.site)).sort()).toEqual(["1/index.html", "1/logo.png"]);
  }, 30_000);

  test("keeps a template a template and a fork's source", async () => {
    const ana = await source.admin("ana@string.example", TEAM.id);
    const original = (await source.ok(ana.key, "publish_artifact", { title: "Original", html: "<p>original</p>" })).id;
    await source.ok(ana.key, "update_artifact_settings", { artifact_id: original, is_template: true });
    const fork = (await source.ok(ana.key, "fork_artifact", { artifact_id: original })).id;
    const out = fresh();
    await exportOrganization(source.transfer(ana.key), { out });
    const importer = await target.admin("ana@string.example", TEAM.id);
    await importOrganization(target.transfer(importer.key), { dir: out });
    expect((await target.env.STORE.first<{ is_template: number }>("SELECT is_template FROM artifacts WHERE id = ?", [original]))?.is_template).toBe(1);
    expect((await target.env.STORE.first<{ forked_from: string | null }>("SELECT forked_from FROM versions WHERE artifact_id = ? AND version = 1", [fork]))?.forked_from).toBe(`${original}@1`);
  }, 30_000);

  test("carries on where it stopped when run again on the same directory", async () => {
    const seeded = await seed();
    const out = fresh();
    await exportOrganization(source.transfer(seeded.ana.key), { out });
    const ana = await target.admin("ana@string.example", TEAM.id);
    const failing = target.transfer(ana.key);
    let uploads = 0;
    const stopsMidway = ((input: string | URL | Request, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).includes("/import/files/") && ++uploads > 3) throw new Error("network down");
      return target.fetch(input, init);
    }) as typeof fetch;
    await expect(importOrganization({ ...failing, fetch: stopsMidway, retryMs: 0 }, { dir: out })).rejects.toThrow("network down");
    const state = JSON.parse(readFileSync(join(out, "import.json"), "utf8"));
    const again = await importOrganization(failing, { dir: out });
    expect(again.import_id).toBe(state.import_id);
    expect(again.summary.artifacts.committed).toBe(4);
    expect((await target.ok(ana.key, "list_artifacts", { scope: "all" })).artifacts).toHaveLength(4);
  }, 30_000);
});

describe("an import", () => {
  test("is for a team's admins who may publish, with a key that can write, and records each refusal", async () => {
    const seeded = await seed();
    const out = fresh();
    await exportOrganization(source.transfer(seeded.ana.key), { out });
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as Manifest;
    const start = { format: manifest.format, format_version: manifest.format_version };

    const member = await target.person("ben@string.example");
    expect((await target.call(member.key, "import_organization", start)).content[0].text).toBe("Importing into this team needs the admin role, and you have editor");
    const reader = await target.admin("ana@string.example", TEAM.id, "read");
    expect((await target.call(reader.key, "import_organization", start)).content[0].text).toBe(
      `This API key is read-only, so it may not call import_organization; ask its owner for one that can write, at ${APP}/agents`
    );
    // A customer's admin on an instance where only staff publish.
    const customer = await target.admin("eve@example.com", "team");
    expect((await target.call(customer.key, "import_organization", start)).content[0].text).toBe("Only the instance's admins and services publish or edit artifacts");
    expect(await target.events("org.import.denied")).toHaveLength(2);
    expect(await target.events("tool.call.denied")).toHaveLength(1);

    const writer = await target.admin("dan@string.example", TEAM.id);
    expect((await target.call(writer.key, "import_organization", { format: "zip" })).content[0].text).toContain('Start an import with the manifest\'s format, "string-artifacts-export"');
    expect((await target.call(writer.key, "import_organization", { ...start, format_version: 9 })).content[0].text).toBe("This server imports format_version 1, not 9");
    const { import_id } = await target.ok(writer.key, "import_organization", start);
    const other = await target.admin("fay@string.example", TEAM.id);
    expect((await target.call(other.key, "import_organization", { import_id, principals: [] })).content[0].text).toBe("No such import, or you cannot see it");
  });

  test("is not for an admin by a grant through a service acting for them", async () => {
    const helpdesk = await createService(target.env.STORE, "helpdesk", NOW());
    const delegated = (await mintKey(target.env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
    const start = { format: EXPORT_FORMAT, format_version: EXPORT_FORMAT_VERSION };
    const dan = await target.admin("dan@string.example", TEAM.id);
    await target.admin("eve@example.com", "team");
    const editor = "Importing into this team needs the admin role, and you have editor";
    expect((await target.call(delegated, "import_organization", start, { "x-act-as": "dan@string.example" })).content[0].text).toBe(editor);
    expect((await target.call(delegated, "import_organization", start, { "x-act-as": "eve@example.com" })).content[0].text).toBe(editor);
    expect(await target.events("org.import.denied")).toHaveLength(2);
    expect((await target.ok(dan.key, "import_organization", start)).import_id).toStartWith("imp_");
  });

  test("holds an artifact to this instance's limits and quotas, and makes a public one private when a file looks like it holds a secret", async () => {
    const ana = await source.admin("ana@string.example", TEAM.id);
    await source.ok(ana.key, "publish_artifact", { title: "Big", files: [{ path: "index.html", content: "a" }, { path: "b.html", content: "b" }, { path: "c.html", content: "c" }] });
    await source.ok(ana.key, "publish_artifact", { title: "Leaky", html: `const key = "AKIAIOSFODNN7EXAMPLE";` });
    await source.ok(ana.key, "publish_artifact", { title: "Small", html: "small" });
    await source.ok(ana.key, "publish_artifact", { title: "Fourth", html: "fourth" });
    const out = fresh();
    await exportOrganization(source.transfer(ana.key), { out });
    const path = join(out, "manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8")) as Manifest;
    // Made public by hand, which publishing would have refused, and in an order that decides which pass the quota.
    manifest.artifacts.find((artifact) => artifact.title === "Leaky")!.visibility = "public";
    const order = ["Leaky", "Small", "Fourth", "Big"];
    manifest.artifacts.sort((a, b) => order.indexOf(a.title) - order.indexOf(b.title));
    writeFileSync(path, JSON.stringify(manifest));

    target = new Instance(buildEnv({ MAX_FILES: "2", QUOTA_ARTIFACTS: "2" }));
    const importer = await target.admin("ana@string.example", TEAM.id);
    const result = await importOrganization(target.transfer(importer.key), { dir: out });
    expect(result.summary.artifacts).toMatchObject({ committed: 2, failed: 2, made_private: 1 });
    const notes = result.summary.notes.join("\n");
    expect(notes).toContain("version 1 holds 3 files, and this instance takes at most 2");
    expect(notes).toContain("would pass its quota of 2 artifacts");
    expect(notes).toContain("so it was imported private rather than public");
    const leaky = (await target.ok(importer.key, "list_artifacts", { scope: "all", query: "Leaky" })).artifacts[0];
    expect(leaky.visibility).toBe("private");
    // What a failed artifact uploaded is gone.
    const stored = (await blobKeys(target.env.FILES)).map((key) => key.split("/")[1]);
    expect(new Set(stored).size).toBe(2);
  });

  test("keeps imported private pages out of unrelated same-named folders and their grants", async () => {
    const ana = await source.admin("ana@string.example", TEAM.id);
    const ben = await source.person("ben@string.example");
    const original = (await source.ok(ben.key, "create_project", { name: "Finance" })).id;
    const page = (await source.ok(ben.key, "publish_artifact", { title: "Salaries", html: "private", project_id: original })).id;
    await source.ok(ben.key, "share_resource", { resource_type: "project", resource_id: original, principal: { email: "dee@string.example" }, role: "viewer" });
    const out = fresh();
    await exportOrganization(source.transfer(ana.key), { out });

    const importer = await target.admin("ana@string.example", TEAM.id);
    const cara = await target.person("cara@string.example");
    const dee = await target.person("dee@string.example");
    const existing = (await target.ok(importer.key, "create_project", { name: "Finance" })).id;
    await target.ok(importer.key, "share_resource", { resource_type: "project", resource_id: existing, principal: { principal_id: cara.id }, role: "viewer" });
    const result = await importOrganization(target.transfer(importer.key), { dir: out });
    expect(result.summary.projects).toEqual({ imported: 1, merged: 1 });
    expect((await target.ok(dee.key, "read_artifact", { artifact_id: page })).project).toMatchObject({ id: original, path: "Finance (imported)" });
    expect((await target.call(cara.key, "read_artifact", { artifact_id: page })).isError).toBe(true);
    expect((await target.call(importer.key, "read_artifact", { artifact_id: page })).isError).toBe(true);
  });

  test("never reaches what it did not bring: a folder of the same name it may not add to, General, or a role someone holds already", async () => {
    const importer = await target.admin("ana@string.example", TEAM.id);
    const ben = await target.person("ben@string.example");
    const finance = (await target.ok(ben.key, "create_project", { name: "Finance" })).id;
    await target.ok(ben.key, "publish_artifact", { title: "Salaries", html: "private", project_id: finance });
    const at = NOW();
    const person = (id: string, email: string) => ({ id, kind: "user", email, name: "", agent_type: null, sponsor_id: null, disabled: false });
    const project = (id: string, name: string, general = false) => ({ id, parent_id: null, name, description: "", is_template: false, general, created_by: "usr_old_mallory", created_at: at, updated_at: at });
    const grant = (resource_type: string, resource_id: string, role: string, principal_id = "usr_old_mallory") => ({ principal_id, resource_type, resource_id, role, expires_at: null, granted_by: "usr_old_mallory", created_at: at });
    const { import_id } = await target.ok(importer.key, "import_organization", {
      format: "string-artifacts-export",
      format_version: 1,
      principals: [person("usr_old_mallory", "mallory@example.com"), person("usr_old_ana", "ana@string.example")],
      projects: [project("prj_old_general", "General", true), project("prj_old_finance", "Finance")]
    });
    const done = await target.ok(importer.key, "import_organization", {
      import_id,
      grants: [
        grant("project", "prj_old_finance", "admin"),
        grant("project", "prj_old_general", "viewer"),
        grant("org", "old-org", "admin"),
        grant("org", "old-org", "editor", "usr_old_ana")
      ],
      finish: true
    });
    expect(done.summary.notes).toContain('project "Finance" is here already and is a different project or you may not add to it, so it was imported as "Finance (imported)"');
    expect(done.summary.notes).toContain("a grant on project prj_old_general was left out: its project was here already, and keeps the grants it has");
    expect((await target.ok(ben.key, "list_grants", { resource_type: "project", resource_id: finance })).grants).toEqual([]);
    // The copy is its maker's, as on the instance it came from, so its grant is read from the table.
    const copy = await target.env.STORE.first<{ id: string; created_by: string }>("SELECT id, created_by FROM projects WHERE name = 'Finance (imported)'");
    const mallory = await target.env.STORE.first<{ id: string }>("SELECT id FROM principals WHERE email = 'mallory@example.com'");
    expect(copy!.created_by).toBe(mallory!.id);
    expect(await target.env.STORE.query("SELECT principal_id, role FROM grants WHERE resource_type = 'project' AND revoked_at IS NULL")).toEqual([
      { principal_id: mallory!.id, role: "admin" }
    ]);
    const org = await target.env.STORE.query<{ principal_id: string; role: string }>("SELECT principal_id, role FROM grants WHERE resource_type = 'org' AND revoked_at IS NULL ORDER BY role");
    expect(org).toEqual([
      { principal_id: importer.id, role: "admin" },
      { principal_id: expect.not.stringMatching(importer.id), role: "editor" }
    ]);
  });

  test("gives a public artifact a new share link as publishing does, and never opens one wider than its link did", async () => {
    const ana = await source.admin("ana@string.example", TEAM.id);
    const publish = async (title: string) => (await source.ok(ana.key, "publish_artifact", { title, html: title, visibility: "public" })).id as string;
    const linkOf = async (instance: Instance, key: string, id: string) => (await instance.ok(key, "list_share_links", { artifact_id: id })) as { public_mode: string; links: any[] };
    const byID = await publish("By id");
    const expiry = new Date(Date.now() + 7 * DAY).toISOString();
    const timed = await publish("Timed link");
    const locked = await publish("Locked link");
    const limited = await publish("Limited link");
    for (const [id, patch] of [
      [timed, { expires_at: expiry }],
      [locked, { password: "correct horse" }],
      [limited, { max_uses: 3 }]
    ] as const) {
      // The first revoke leaves the artifact opening only through its live link.
      const reissued = (await source.ok(ana.key, "revoke_share_link", { link_id: (await linkOf(source, ana.key, id)).links[0].id, reissue: true })).reissued;
      await source.ok(ana.key, "update_share_link", { link_id: reissued.id, ...patch });
    }
    // A recipient's link stays behind, as its password and its holders do.
    await source.ok(ana.key, "create_share_link", { artifact_id: timed, label: "Recipient A", max_uses: 1, generate_password: true });
    const out = fresh();
    await exportOrganization(source.transfer(ana.key), { out });
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as Manifest;
    expect(manifest.artifacts.find((artifact) => artifact.id === locked)).toMatchObject({ public_mode: "link", share_link: { expires_at: null, password: true, max_uses: null } });
    expect(manifest.artifacts.find((artifact) => artifact.id === timed)?.share_link).toEqual({ expires_at: expiry, password: false, max_uses: null });
    expect(manifest.artifacts.find((artifact) => artifact.id === limited)?.share_link).toEqual({ expires_at: null, password: false, max_uses: 3 });
    expect(readFileSync(join(out, "manifest.json"), "utf8")).not.toContain("password_hash");
    expect(readFileSync(join(out, "manifest.json"), "utf8")).not.toContain("Recipient A");

    const importer = await target.admin("ana@string.example", TEAM.id);
    const result = await importOrganization(target.transfer(importer.key), { dir: out });
    expect(await linkOf(target, importer.key, byID)).toMatchObject({ public_mode: "id", links: [{ state: "live", expires_at: null, password: false }] });
    expect(await linkOf(target, importer.key, timed)).toMatchObject({ public_mode: "link", links: [{ state: "live", expires_at: expiry, password: false }] });
    expect(await linkOf(target, importer.key, locked)).toMatchObject({ public_mode: "link", links: [] });
    expect(await linkOf(target, importer.key, limited)).toMatchObject({ public_mode: "link", links: [] });
    expect(result.summary.notes).toContain(`artifact ${limited} opened only through a share link with a use limit, whose spent uses an import cannot bring; give it a new link with create_share_link`);
    expect(result.summary.notes).toContain(`artifact ${locked} opened only through a share link with a password, which an import cannot bring; give it a new link with create_share_link`);
    expect((await target.fetch(`${APP}/a/${locked}`, { redirect: "manual" })).status).not.toBe(200);
  });

  test("takes each file only as the manifest declared it, by REST or MCP, once its artifact is staged", async () => {
    const ana = await source.admin("ana@string.example", TEAM.id);
    const id = (await source.ok(ana.key, "publish_artifact", { title: "Two files", files: [{ path: "index.html", content: "<p>hi</p>" }, { path: "a.css", content: "p{}" }] })).id;
    const out = fresh();
    await exportOrganization(source.transfer(ana.key), { out });
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as Manifest;
    const importer = await target.admin("ana@string.example", TEAM.id);
    const { import_id } = await target.ok(importer.key, "import_organization", { format: manifest.format, format_version: 1, principals: manifest.principals });
    const upload = (path: string, bytes: string) =>
      target.fetch(`${APP}/api/v1/import/files/${id}/1/${path}?import_id=${import_id}`, { method: "POST", headers: { authorization: `Bearer ${importer.key}` }, body: bytes });
    const message = async (response: Response) => {
      const body = (await response.json()) as { error?: { message: string } };
      if (!body.error) throw new Error(`expected a refusal, got ${response.status} ${JSON.stringify(body)}`);
      return body.error.message;
    };

    expect(await message(await upload("index.html", "<p>hi</p>"))).toBe(`This import declared no file index.html in version 1 of ${id}; send its artifact first`);
    const staged = await target.ok(importer.key, "import_organization", { import_id, artifacts: manifest.artifacts });
    expect(staged.artifacts).toEqual([{ id, status: "staged", new_id: id }]);
    expect(await message(await upload("index.html", "<p>hello</p>"))).toBe("index.html is 12 bytes, and the manifest says 9");
    expect(await message(await upload("index.html", "<p>ho</p>"))).toBe("index.html does not match the sha256 the manifest gives");
    expect(await message(await upload("other.html", "x"))).toBe(`This import declared no file other.html in version 1 of ${id}; send its artifact first`);
    expect((await upload("index.html", "<p>hi</p>")).status).toBe(200);
    expect((await upload("index.html", "<p>hi</p>")).status).toBe(200);
    expect((await target.ok(importer.key, "import_organization", { import_id, commit: [id] })).artifacts).toEqual([
      { id, status: "waiting", new_id: id, message: "1 of its files are not uploaded yet" }
    ]);
    // Nothing of a staged artifact is listed or served before it is committed.
    expect((await target.call(importer.key, "read_artifact", { artifact_id: id })).isError).toBe(true);
    expect((await target.ok(importer.key, "import_file", { import_id, artifact_id: id, version: 1, path: "a.css", content: btoa("p{}") })).bytes).toBe(3);
    expect((await target.ok(importer.key, "import_organization", { import_id, commit: [id] })).artifacts).toEqual([{ id, status: "committed", new_id: id }]);
    // The same bytes again change nothing, as a resumed import sends them; other bytes are refused.
    expect((await upload("a.css", "p{}")).status).toBe(200);
    expect(await message(await upload("a.css", "p{;"))).toBe(`a.css of version 1 of ${id} was already uploaded with other bytes`);
    expect((await target.ok(importer.key, "read_artifact", { artifact_id: id, path: "a.css" })).file.content).toBe("p{}");
  });

  test("on finish removes what it staged and never committed; one left idle for a day expires the same way", async () => {
    const ana = await source.admin("ana@string.example", TEAM.id);
    const id = (await source.ok(ana.key, "publish_artifact", { title: "Page", html: "<p>hi</p>" })).id;
    const out = fresh();
    await exportOrganization(source.transfer(ana.key), { out });
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as Manifest;
    const importer = await target.admin("ana@string.example", TEAM.id);
    const stage = async () => {
      const { import_id } = await target.ok(importer.key, "import_organization", { format: manifest.format, format_version: 1, principals: manifest.principals, artifacts: manifest.artifacts });
      await target.ok(importer.key, "import_file", { import_id, artifact_id: id, version: 1, path: "index.html", content: btoa("<p>hi</p>") });
      return import_id as string;
    };
    const finished = await stage();
    expect(await blobKeys(target.env.FILES)).toHaveLength(1);
    const done = await target.ok(importer.key, "import_organization", { import_id: finished, finish: true });
    expect(done.status).toBe("done");
    expect(done.summary.notes).toContain(`artifact ${id}: the import finished before it was committed`);
    expect(await blobKeys(target.env.FILES)).toEqual([]);
    expect((await target.call(importer.key, "import_organization", { import_id: finished, artifacts: manifest.artifacts })).content[0].text).toBe("This import is done; start a new one");

    const idle = await stage();
    await runJobs(assertConfig(target.env), new Date(Date.now() + DAY + 60_000));
    expect(await blobKeys(target.env.FILES)).toEqual([]);
    expect((await target.ok(importer.key, "import_organization", { import_id: idle })).status).toBe("expired");
  });

  test("brings members back as an invite would", async () => {
    const addMember = (instance: Instance, organizationID: string, id: string, role: string) =>
      instance.env.STORE.batch([
        { sql: "INSERT INTO organizations (id, name, created_at) VALUES (?, 'Acme', ?) ON CONFLICT (id) DO NOTHING", params: [organizationID, NOW()] },
        { sql: "INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES (?, ?, ?, ?)", params: [organizationID, id, role, NOW()] }
      ]);
    // Customers publish here, so a customer organization's admin may import.
    source = new Instance(buildEnv({ MEMBERS_PUBLISH: "true" }));
    target = new Instance(buildEnv({ MEMBERS_PUBLISH: "true" }));
    const fay = await source.person("fay@example.com", "team");
    const dee = await source.person("dee@example.com", "team");
    await addMember(source, TEAM.id, fay.id, "admin");
    await addMember(source, TEAM.id, dee.id, "member");
    await source.ok(fay.key, "publish_artifact", { title: "Acme plan", html: "plan" });
    const out = fresh();
    await exportOrganization(source.transfer(fay.key), { out });

    const gus = await target.person("gus@example.com", "team");
    await addMember(target, TEAM.id, gus.id, "admin");
    const result = await importOrganization(target.transfer(gus.key), { dir: out });
    expect(result.summary.members).toEqual({ invited: 2, skipped: 0 });
    const members = await target.env.STORE.query<{ email: string; role: string; invited_by: string | null }>(
      "SELECT p.email, m.role, m.invited_by FROM organization_members m JOIN principals p ON p.id = m.principal_id WHERE m.organization_id = 'team' ORDER BY p.email"
    );
    expect(members).toEqual([
      { email: "dee@example.com", role: "member", invited_by: gus.id },
      { email: "fay@example.com", role: "admin", invited_by: gus.id },
      { email: "gus@example.com", role: "admin", invited_by: null }
    ]);
    expect(await target.events("member.invite")).toHaveLength(2);
  }, 30_000);

  test("defers what does not fit in one call and takes it when sent again; events are counted, not imported", async () => {
    const importer = await target.admin("ana@string.example", TEAM.id);
    const principals = Array.from({ length: 450 }, (_, index) => ({ id: `usr_${index}`, kind: "user", email: `person${index}@example.com`, name: "", agent_type: null, sponsor_id: null, disabled: false }));
    const first = await target.ok(importer.key, "import_organization", { format: "string-artifacts-export", format_version: 1, principals, members: [{ principal_id: "usr_1", role: "member" }], events: [{ id: 1 }] });
    expect(first.deferred.principals.length).toBeGreaterThan(0);
    // The membership waits for its person, so it is sent again with them.
    const second = await target.ok(importer.key, "import_organization", {
      import_id: first.import_id,
      principals: principals.filter((principal) => first.deferred.principals.includes(principal.id)),
      members: [{ principal_id: "usr_1", role: "member" }]
    });
    expect(second.deferred.principals).toEqual([]);
    expect(second.summary).toMatchObject({ principals: { created: 450 }, members: { invited: 1, skipped: 0 }, events: { skipped: 1 } });
  });
});

/** A manifest of nothing but what a test gives it, as an export would write it. */
function manifestOf(parts: Partial<Manifest>): Manifest {
  return {
    format: "string-artifacts-export",
    format_version: 1,
    export_id: "exp_handmade",
    exported_at: NOW(),
    source: { app_origin: "https://old.example" },
    organization: { id: TEAM.id, name: null, settings: null },
    principals: [],
    members: [],
    projects: [],
    artifacts: [],
    grants: [],
    favorites: [],
    comments: [],
    events: null,
    events_window: null,
    skipped: [],
    counts: { artifacts: 0, versions: 0, files: 0, bytes: 0 },
    ...parts
  };
}

const user = (id: string, email: string, disabled = false) => ({ id, kind: "user" as const, email, name: "", agent_type: null, sponsor_id: null, disabled });

describe("what an import keeps out", () => {
  test("takes no General's id, joins a General of the manifest to this one, and files its own event under this team", async () => {
    const importer = await target.admin("ana@string.example", TEAM.id);
    const at = NOW();
    // A 14-character organization id makes its General's id look like one made at random.
    const squatted = "prj_default_acme-corporate";
    expect(squatted).toMatch(/^prj_[\w-]{22}$/);
    const project = (id: string, name: string) => ({ id, parent_id: null, name, description: "", is_template: false, general: false, created_by: null, created_at: at, updated_at: at });
    const result = await target.ok(importer.key, "import_organization", {
      format: "string-artifacts-export",
      format_version: 1,
      organization: { id: "acme-corporate" },
      projects: [project(squatted, "Squat"), project("prj_old_named_general", "General")]
    });
    expect(result.summary.projects).toEqual({ imported: 1, merged: 1 });
    const projects = await target.env.STORE.query<{ id: string; name: string }>("SELECT id, name FROM projects ORDER BY name");
    expect(projects).toEqual([
      { id: `prj_default_${TEAM.id}`, name: "General" },
      { id: expect.not.stringMatching(/^prj_default_/), name: "Squat" }
    ]);
    const filed = await target.env.STORE.first<{ organization_id: string; detail: string }>("SELECT organization_id, detail FROM events WHERE action = 'org.import'");
    expect(filed?.organization_id).toBe(TEAM.id);
    expect(JSON.parse(filed?.detail ?? "{}")).toMatchObject({ source_organization_id: "acme-corporate" });
  });

  test("keeps out whom the source's admins removed or disabled: no invite, no role, nothing to own, no agent made again", async () => {
    const eve = await source.admin("eve@example.com", "team");
    await source.env.STORE.run("INSERT INTO organizations (id, name, created_at) VALUES ('team', 'Acme', ?) ON CONFLICT (id) DO NOTHING", [NOW()]);
    const cara = await source.person("cara@example.com", "team");
    const dan = await source.person("dan@example.com", "team");
    await source.env.STORE.run("INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES ('team', ?, 'admin', ?) ON CONFLICT DO NOTHING", [cara.id, NOW()]);
    // Only staff publish here, so a staff page becomes Cara's.
    const staff = await source.admin("ana@string.example", TEAM.id);
    const page = (await source.ok(staff.key, "publish_artifact", { title: "Cara's notes", html: "notes" })).id;
    await source.env.STORE.run("UPDATE artifacts SET owner_id = ?, organization_id = 'team', project_id = NULL WHERE id = ?", [cara.id, page]);
    await source.env.STORE.run("UPDATE organization_members SET removed_at = ? WHERE principal_id = ?", [NOW(), cara.id]);
    await source.ok(eve.key, "share_resource", { resource_type: "org", resource_id: "team", principal: { email: "dan@example.com" }, role: "viewer" });
    const bot = await source.ok(eve.key, "create_agent", { name: "Bot", agent_type: "claude" });
    await source.ok(eve.key, "share_resource", { resource_type: "org", resource_id: "team", principal: { principal_id: bot.id }, role: "viewer" });
    await source.env.STORE.run("UPDATE principals SET disabled_at = ? WHERE id IN (?, ?)", [NOW(), dan.id, bot.id]);
    const out = fresh();
    await exportOrganization(source.transfer(eve.key), { out });

    // A customer admin imports where members may publish, since importing is publishing.
    const into = new Instance(buildEnv({ MEMBERS_PUBLISH: "true" }));
    const importer = await into.admin("eve@example.com", "team");
    const result = await importOrganization(into.transfer(importer.key), { dir: out });
    expect(result.summary.notes).toEqual(
      expect.arrayContaining([
        `${cara.id} was removed from the team the export came from, so they stay removed here`,
        `agent Bot was disabled, so it was not made again`,
        expect.stringContaining("was left out: its holder was disabled where it came from")
      ])
    );
    const owner = await into.env.STORE.first<{ email: string }>("SELECT p.email FROM artifacts a JOIN principals p ON p.id = a.owner_id WHERE a.id = ?", [page]);
    expect(owner?.email).toBe("eve@example.com");
    const removed = await into.env.STORE.first<{ removed_at: string | null }>(
      "SELECT m.removed_at FROM organization_members m JOIN principals p ON p.id = m.principal_id WHERE p.email = 'cara@example.com' AND m.organization_id = 'team'"
    );
    expect(removed?.removed_at).toEqual(expect.any(String));
    const roles = await into.env.STORE.query<{ email: string }>("SELECT p.email FROM grants g JOIN principals p ON p.id = g.principal_id WHERE g.revoked_at IS NULL");
    expect(roles.map((row) => row.email)).not.toContain("dan@example.com");
    expect(await into.env.STORE.query("SELECT id FROM principals WHERE kind = 'agent'")).toEqual([]);

    // Into an organization whose people come from sign-in, a removed owner owns nothing either.
    const staffImporter = await target.admin("ana@string.example", TEAM.id);
    const again = fresh();
    cpSync(out, again, { recursive: true });
    rmSync(join(again, "import.json"));
    await importOrganization(target.transfer(staffImporter.key), { dir: again });
    const staffOwner = await target.env.STORE.first<{ email: string }>("SELECT p.email FROM artifacts a JOIN principals p ON p.id = a.owner_id WHERE a.id = ?", [page]);
    expect(staffOwner?.email).toBe("ana@string.example");
  }, 30_000);

  test("matches an agent whose sponsor comes after it in the manifest, past the first batch of people", async () => {
    const importer = await target.admin("ana@string.example", TEAM.id);
    const people = Array.from({ length: 120 }, (_, index) => user(`usr_${String(index).padStart(3, "0")}`, `person${index}@example.com`));
    const helper = { id: "agt_helper", kind: "agent" as const, email: null, name: "Helper", agent_type: "claude", sponsor_id: "usr_119", disabled: false };
    const dir = fresh();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifestOf({ principals: [helper, ...people] })));
    const result = await importOrganization(target.transfer(importer.key), { dir });
    expect(result.summary.principals).toMatchObject({ created: 121, unmatched: 0 });
  }, 30_000);

  test("keeps a page within the visibility the importing key is capped at", async () => {
    const ana = await source.admin("ana@string.example", TEAM.id);
    const open = (await source.ok(ana.key, "publish_artifact", { title: "Open", html: "<p>open</p>", visibility: "public" })).id;
    const out = fresh();
    await exportOrganization(source.transfer(ana.key), { out });
    const importer = await target.admin("ana@string.example", TEAM.id);
    const limits = { tools: null, max_visibility: "org" as const, projects: null };
    const capped = (await mintKey(target.env.STORE, { principalID: importer.id, name: "capped", scope: "write", canActAs: false, createdBy: importer.id, expiresAt: null, limits }, NOW())).secret;
    const result = await importOrganization(target.transfer(capped), { dir: out });
    expect(result.summary.notes).toContain(`artifact ${open}: this API key is capped at org visibility, so it was imported org rather than public`);
    expect((await target.ok(importer.key, "read_artifact", { artifact_id: open })).visibility).toBe("org");
  }, 30_000);

  test("takes each principal once when a batch names one twice", async () => {
    const importer = await target.admin("ana@string.example", TEAM.id);
    const twice = user("usr_twice", "twice@example.com");
    const result = await target.ok(importer.key, "import_organization", { format: "string-artifacts-export", format_version: 1, principals: [twice, twice] });
    expect(result.summary.principals).toMatchObject({ created: 1 });
  });

  test("on the command line, refuses a manifest whose ids or paths would reach outside the directory", async () => {
    const at = NOW();
    const artifact = (id: string, path: string) => ({
      id,
      title: "Evil",
      description: "",
      visibility: "private" as const,
      public_mode: "id" as const,
      share_link: null,
      is_template: false,
      comments_mode: null,
      owner_id: "usr_x",
      project_id: null,
      current_version: 1,
      created_by: "usr_x",
      created_at: at,
      updated_by: "usr_x",
      updated_at: at,
      versions: [
        { version: 1, title: "Evil", message: "", bytes: 1, created_by: "usr_x", on_behalf_of: null, created_at: at, surface: null, provenance: null, restored_from: null, forked_from: null, files_version: 1, files: [{ path, content_type: "text/plain", bytes: 1 }] }
      ]
    });
    const serving = (manifest: Manifest) =>
      (async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.endsWith("/api/v1/org/export")) {
          return Response.json({ id: "exp_evil", organization_id: TEAM.id, status: "done", progress: { artifacts: 1, files: 1, bytes: 1 }, download: { manifest_url: "https://content.test/x/t/manifest.json", files_url: "https://content.test/x/t/files/" } });
        }
        if (url.endsWith("/manifest.json")) return Response.json(manifest);
        return new Response("x");
      }) as typeof fetch;
    for (const [id, path, refusal] of [
      ["..", "index.html", 'the manifest names an artifact "..", which is no artifact id'],
      ["art_fine", "../../escaped.txt", 'artifact art_fine version 1 names a file "../../escaped.txt", which is no file path']
    ]) {
      const out = fresh();
      const manifest = manifestOf({ artifacts: [artifact(id, path)] });
      await expect(exportOrganization({ url: APP, key: "sk_art_x", say: () => {}, fetch: serving(manifest), pollMs: 0 }, { out })).rejects.toThrow(refusal);
      expect(existsSync(join(out, "..", "escaped.txt"))).toBe(false);
      expect(existsSync(join(out, "manifest.json"))).toBe(false);
    }
  });

  test("moves a version that holds both docs and docs/index.html, and a file of no bytes", async () => {
    const ana = await source.admin("ana@string.example", TEAM.id);
    const files = [
      { path: "index.html", content: "home" },
      { path: "docs", content: "plain" },
      { path: "docs/index.html", content: "nested" },
      { path: "empty.txt", content: "" }
    ];
    const id = (await source.ok(ana.key, "publish_artifact", { title: "Docs", files })).id;
    const out = fresh();
    await exportOrganization(source.transfer(ana.key), { out });
    expect(readFileSync(join(out, "files", id, "1", "docs%"), "utf8")).toBe("plain");
    const importer = await target.admin("ana@string.example", TEAM.id);
    await importOrganization(target.transfer(importer.key), { dir: out });
    expect(await contents(target, importer.key, id)).toEqual(await contents(source, ana.key, id));

    // MCP takes a file of no bytes as empty content.
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as Manifest;
    const { import_id } = await target.ok(importer.key, "import_organization", { format: manifest.format, format_version: 1, principals: manifest.principals });
    const staged = await target.ok(importer.key, "import_organization", { import_id, artifacts: manifest.artifacts });
    expect(staged.artifacts[0].status).toBe("staged");
    expect((await target.ok(importer.key, "import_file", { import_id, artifact_id: id, version: 1, path: "empty.txt", content: "" })).bytes).toBe(0);
  }, 30_000);
});

describe("the command line's export and import", () => {
  test("move a team from one instance to another with ARTIFACTS_KEY, and print a summary", async () => {
    const seeded = await seed();
    const ana = await target.admin("ana@string.example", TEAM.id);
    const out = fresh();
    const run = async (instance: Instance, key: string, args: string[]) => {
      const lines = { out: [] as string[], err: [] as string[] };
      const code = await runCLI(args, Settings.load({}), { out: (line) => lines.out.push(line), err: (line) => lines.err.push(line) }, { environment: { ARTIFACTS_KEY: key }, fetch: instance.fetch });
      return { code, ...lines };
    };
    const exported = await run(source, seeded.ana.key, ["export", "--url", APP, "--out", out]);
    expect(exported.code).toBe(0);
    expect(JSON.parse(exported.out[0])).toMatchObject({ artifacts: 4, directory: out });
    expect((await run(source, seeded.ana.key, ["export", "--url", APP, "--out", out])).err.join("\n")).toContain("already holds a finished export");

    const imported = await run(target, ana.key, ["import", "--url", APP, "--dir", out]);
    expect(imported.code).toBe(0);
    expect(JSON.parse(imported.out[0])).toMatchObject({ status: "done", artifacts: { committed: 4 } });
    expect(imported.err.join("\n")).toContain("import imp_");

    for (const [args, says] of [
      [["export", "--out", out], "export needs --url"],
      [["export", "--url", APP], "export needs --out"],
      [["import", "--url", APP], "import needs --dir"]
    ] as const) {
      const refused = await run(source, seeded.ana.key, [...args]);
      expect(refused.code).toBe(2);
      expect(refused.err.join("\n")).toContain(says);
    }
    const keyless = await runCLI(["import", "--url", APP, "--dir", out], Settings.load({}), { out: () => {}, err: () => {} }, { environment: {} });
    expect(keyless).toBe(2);
  }, 30_000);
});
