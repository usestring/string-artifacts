import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig, TEAM } from "./config";
import { createService, createSession, keyStatement, mintKey, recordSignIn } from "./identity";
import { runJobs } from "./jobs";
import type { Manifest } from "./manifest";
import { codeStatement, issueTokens } from "./oauth/tokens";
import { advanceExport, EXCLUDED_TABLES, EXPORTED_TABLES } from "./org_export";
import { APP, blobKeys, buildEnv, CONTENT, FakeContext, type TestEnv } from "./testing/fakes";
import worker from "./worker";

let env: TestEnv;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();
const DAY = 86_400_000;

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; key: string; reader: string; cookie: string };

async function person(email: string, organizationID: string | null = null): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const key = async (scope: "read" | "write") =>
    (await mintKey(env.STORE, { principalID: user.id, name: scope, scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW())).secret;
  return { id: user.id, key: await key("write"), reader: await key("read"), cookie: `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}` };
}

/** An admin of the organization by a grant on it, which no tool gives: sharing an organization stops at editor. */
async function makeAdmin(who: Person, organizationID: string): Promise<void> {
  await env.STORE.run("INSERT INTO grants (id, principal_id, resource_type, resource_id, role, granted_by, created_at) VALUES (?, ?, 'org', ?, 'admin', ?, ?)", [
    `grt_admin_${who.id}`,
    who.id,
    organizationID,
    who.id,
    NOW()
  ]);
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

const rest = (secret: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  send(
    new Request(`${APP}${path}`, {
      method,
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  );

async function publish(who: Person, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<string> {
  const result = await callTool(who.key, "publish_artifact", args, headers);
  if (result.isError) throw new Error(result.content[0].text);
  return result.structuredContent.id;
}

async function exported(secret: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await callTool(secret, "export_organization", args);
  if (result.isError) throw new Error(result.content[0].text);
  return result.structuredContent;
}

async function finished(secret: string, id: string): Promise<any> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const job = (await callTool(secret, "get_export", { export_id: id })).structuredContent;
    if (job.status !== "running") return job;
  }
  throw new Error(`export ${id} never finished`);
}

async function manifestOf(job: any): Promise<Manifest> {
  const response = await send(new Request(job.download.manifest_url));
  expect(response.status).toBe(200);
  return (await response.json()) as Manifest;
}

const download = (job: any, path: string) => send(new Request(`${job.download.files_url}${path}`));

const events = async (action: string) =>
  env.STORE.query<{ actor_id: string; detail: string }>("SELECT actor_id, detail FROM events WHERE action = ? ORDER BY id", [action]);

// Ana and Ben are staff, who act in the staff organization; Ana administers it. Dee is a customer in
// organization 42, and Eve is its admin.
let ana: Person;
let ben: Person;
let dee: Person;
let eve: Person;

let quiet: ReturnType<typeof spyOn>;
beforeEach(async () => {
  env = buildEnv();
  ctx = new FakeContext();
  quiet = spyOn(console, "log").mockImplementation(() => {});
  ana = await person("ana@string.example");
  ben = await person("ben@string.example");
  dee = await person("dee@example.com", "team");
  eve = await person("eve@example.com", "team");
  await makeAdmin(ana, TEAM.id);
  await makeAdmin(eve, TEAM.id);
});
afterEach(() => quiet.mockRestore());

describe("who may export", () => {
  test("only a team's admins, through MCP and REST, with a key that can write and reaches the team; everyone else is refused and recorded", async () => {
    expect((await callTool(ana.reader, "export_organization", {})).content[0].text).toBe(
      `This API key is read-only, so it may not call export_organization; ask its owner for one that can write, at ${APP}/agents`
    );
    await publish(ana, { title: "Page", html: "x" });
    const limits = { tools: null, max_visibility: null, projects: [`prj_default_${TEAM.id}`] };
    const folder = (await mintKey(env.STORE, { principalID: ana.id, name: "folder", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null, limits }, NOW())).secret;
    expect((await callTool(folder, "export_organization", {})).content[0].text).toBe(
      "This API key reaches only the projects it is limited to and what is inside them (whoami lists them)"
    );
    const job = await exported(ana.key);
    expect(job).toMatchObject({ organization_id: TEAM.id, status: "done", include_events: false });
    expect(job.download.manifest_url).toStartWith(`${CONTENT}/x/`);

    const member = await callTool(ben.key, "export_organization", {});
    expect(member.isError).toBe(true);
    expect(member.content[0].text).toBe("Exporting this team needs the admin role, and you have editor");
    const customer = await rest(dee.key, "POST", "/api/v1/org/export", {});
    expect(customer.status).toBe(403);
    expect(await events("org.export.denied")).toHaveLength(3);
    expect(await events("tool.call.denied")).toHaveLength(1);

    // A missing export is a not-found.
    expect((await rest(ana.key, "GET", "/api/v1/org/export/exp_missing")).status).toBe(404);
    expect((await callTool(ben.key, "get_export", { export_id: job.id })).content[0].text).toBe("Exporting this team needs the admin role, and you have editor");

    const [recorded] = await events("org.export");
    expect(recorded.actor_id).toBe(ana.id);
    expect(JSON.parse(recorded.detail)).toMatchObject({ export_id: job.id, organization_id: TEAM.id, surface: "mcp" });
  });

  test("an admin by a grant exports through their own key, never through a service acting for them", async () => {
    const service = await createService(env.STORE, "helpdesk", NOW());
    const helpdesk = (await mintKey(env.STORE, { principalID: service.id, name: "helpdesk", scope: "write", canActAs: true, createdBy: ana.id, expiresAt: null }, NOW())).secret;
    const forEve = { "x-act-as": "eve@example.com" };
    const editor = "Exporting this team needs the admin role, and you have editor";
    expect((await callTool(helpdesk, "export_organization", {}, forEve)).content[0].text).toBe(editor);
    expect((await rest(helpdesk, "POST", "/api/v1/org/export", {}, forEve)).status).toBe(403);

    const job = await exported(eve.key);
    expect(job.status).toBe("done");
    expect((await callTool(helpdesk, "get_export", { export_id: job.id }, forEve)).content[0].text).toBe(editor);
    expect((await rest(helpdesk, "GET", `/api/v1/org/export/${job.id}`, undefined, forEve)).status).toBe(403);
    expect(await events("org.export")).toHaveLength(1);
    expect(await events("org.export.denied")).toHaveLength(4);
    expect((await finished(eve.key, job.id)).download.manifest_url).toStartWith(`${CONTENT}/x/`);
  });

  test("an admin by membership exports, with the team's name and members in the manifest, while they stay one", async () => {
    const fay = await person("fay@example.com", "team");
    await env.STORE.run("INSERT INTO organizations (id, name, created_at) VALUES ('team', 'Acme', ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name", [NOW()]);
    for (const [who, role, joined] of [
      [fay, "admin", "2026-10-01T00:00:00.000Z"],
      [dee, "member", "2026-10-02T00:00:00.000Z"]
    ] as const) {
      await env.STORE.run("INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES ('team', ?, ?, ?)", [who.id, role, joined]);
    }
    expect((await callTool(dee.key, "export_organization", {})).content[0].text).toBe("Exporting this team needs the admin role, and you have editor");
    const job = await finished(fay.key, (await exported(fay.key)).id);
    const manifest = await manifestOf(job);
    expect(manifest.organization).toEqual({ id: "team", name: "Acme", settings: {} });
    expect(manifest.members).toEqual([
      { principal_id: fay.id, role: "admin", removed_at: null },
      { principal_id: dee.id, role: "member", removed_at: null }
    ]);
    expect(manifest.principals.map((principal) => principal.email)).toEqual(expect.arrayContaining(["fay@example.com", "dee@example.com"]));
    await env.STORE.run("UPDATE organization_members SET role = 'member' WHERE principal_id = ?", [fay.id]);
    expect((await send(new Request(job.download.manifest_url))).status).toBe(404);
  });

  test("someone with no team has nothing to export", async () => {
    // A customer whose organization was never recorded.
    const loner = await person("lone@example.com");
    expect((await callTool(loner.key, "export_organization", {})).content[0].text).toBe("lone@example.com has no team, so there is nothing to export");
  });

  test("one export runs at a time in a team, and ten a week", async () => {
    await env.STORE.run("INSERT INTO exports (id, organization_id, status, created_by, created_at) VALUES ('exp_running', ?, 'running', ?, ?)", [TEAM.id, ana.id, NOW()]);
    expect((await callTool(ana.key, "export_organization", {})).content[0].text).toBe("An export of this team is running, exp_running; follow it with get_export");
    await env.STORE.run("UPDATE exports SET status = 'done' WHERE id = 'exp_running'");
    for (let made = 1; made < 10; made++) await exported(ana.key);
    expect((await callTool(ana.key, "export_organization", {})).content[0].text).toBe(
      "This team has made 10 exports in the last 7 days; use one of those, or wait for the oldest to expire"
    );
  });
});

describe("an export", () => {
  test("holds every live artifact of the team with every version, private ones included, and leaves out the trash, takedowns and other teams", async () => {
    const draft = await publish(ana, { title: "Draft", html: "<p>one</p>" });
    await callTool(ana.key, "publish_artifact", { artifact_id: draft, html: "<p>two</p>", message: "second" });
    await callTool(ana.key, "restore_version", { artifact_id: draft, version: 1 });
    const site = await publish(ben, {
      title: "Site",
      visibility: "org",
      files: [
        { path: "index.html", content: "<script src='app.js'></script>" },
        { path: "app.js", content: "console.log(1)" },
        { path: "logo.png", content: "iVBORw0KGgo=", encoding: "base64" }
      ]
    });
    const open = await publish(ana, { title: "Open", html: "hello", visibility: "public" });
    const trashed = await publish(ana, { title: "Trashed", html: "x" });
    await callTool(ana.key, "delete_artifact", { artifact_id: trashed });
    const takenDown = await publish(ana, { title: "Phish", html: "x", visibility: "public" });
    await env.STORE.run("UPDATE artifacts SET taken_down_at = ?, takedown_reason = 'phishing' WHERE id = ?", [NOW(), takenDown]);
    await callTool(ana.key, "share_resource", { resource_type: "artifact", resource_id: draft, principal: { email: "cara@example.com" }, role: "viewer" });
    for (const [who, type, id] of [
      [ana, "artifact", draft],
      [ana, "project", `prj_default_${TEAM.id}`],
      [dee, "artifact", open]
    ] as const) {
      expect((await callTool(who.key, "favorite_resource", { resource_type: type, resource_id: id })).isError).toBeUndefined();
    }

    const job = await finished(ana.key, (await exported(ana.key)).id);
    expect(job).toMatchObject({ status: "done", progress: { artifacts: 3, files: 6 } });
    expect(job.download.manifest_url).toStartWith(`${CONTENT}/x/`);
    const manifest = await manifestOf(job);
    expect(manifest).toMatchObject({ format: "string-artifacts-export", format_version: 1, export_id: job.id, organization: { id: TEAM.id }, events: null });
    expect(manifest.artifacts.map((artifact) => artifact.id).sort()).toEqual([draft, open, site].sort());
    expect(manifest.skipped).toEqual(
      expect.arrayContaining([
        { artifact_id: trashed, reason: "in the trash" },
        { artifact_id: takenDown, reason: "taken down" }
      ])
    );
    const restored = manifest.artifacts.find((artifact) => artifact.id === draft)!;
    expect(restored.current_version).toBe(3);
    expect(restored.versions.map((version) => [version.version, version.files_version, version.restored_from])).toEqual([
      [1, 1, null],
      [2, 2, null],
      [3, 1, 1]
    ]);
    expect(manifest.counts).toEqual({ artifacts: 3, versions: 5, files: 6, bytes: expect.any(Number) });
    expect(manifest.grants).toHaveLength(3);
    expect(manifest.grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ resource_type: "org", resource_id: TEAM.id, principal_id: ana.id, role: "admin" }),
        expect.objectContaining({ resource_type: "org", resource_id: TEAM.id, principal_id: eve.id, role: "admin" }),
        expect.objectContaining({ resource_type: "artifact", resource_id: draft, role: "viewer" })
      ])
    );
    const cara = manifest.principals.find((principal) => principal.email === "cara@example.com");
    expect(cara).toMatchObject({ kind: "user", disabled: false });
    // A star names no one new: Dee's on the public page stays here, and so does Dee.
    expect(manifest.favorites.map((favorite) => [favorite.principal_id, favorite.resource_type, favorite.resource_id])).toEqual([
      [ana.id, "artifact", draft],
      [ana.id, "project", `prj_default_${TEAM.id}`]
    ]);
    expect(manifest.principals.map((principal) => principal.email)).not.toContain("dee@example.com");
    expect(manifest.projects).toEqual([expect.objectContaining({ id: `prj_default_${TEAM.id}`, general: true })]);

    // Each file once, a restore sharing its files with the version it brought back.
    expect(await (await download(job, `${draft}/1/index.html`)).text()).toBe("<p>one</p>");
    expect(await (await download(job, `${draft}/2/index.html`)).text()).toBe("<p>two</p>");
    expect((await download(job, `${draft}/3/index.html`)).status).toBe(404);
    expect(new Uint8Array(await (await download(job, `${site}/1/logo.png`)).arrayBuffer())).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    // Nothing secret leaves: no key digest, session or key.
    const text = JSON.stringify(manifest);
    for (const secret of ["key_hash", "token_hash", "sk_art_", ana.key.slice(7)]) expect(text).not.toContain(secret);
  });

  test("carries no OAuth connection's tokens, code or digests, events included", async () => {
    await publish(ana, { title: "Page", html: "x" });
    const at = new Date();
    await env.STORE.run("INSERT INTO oauth_clients (client_id, source, client_name, redirect_uris, created_at, fetched_at) VALUES ('cli_test', 'dcr', 'Test client', ?, ?, ?)", [
      JSON.stringify(["https://client.test/cb"]),
      at.toISOString(),
      at.toISOString()
    ]);
    const connection = await keyStatement(env.STORE, { principalID: ana.id, name: "Test client", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null, clientID: "cli_test" }, at.toISOString());
    const tokens = await issueTokens({ id: connection.id, scope: "write", expires_at: null }, at);
    const code = await codeStatement({ keyID: connection.id, redirectURI: "https://client.test/cb", challenge: "c".repeat(43) }, at);
    await env.STORE.batch([connection.statement, ...tokens.statements, code.statement]);

    const text = JSON.stringify(await manifestOf(await finished(ana.key, (await exported(ana.key, { include_events: true })).id)));
    for (const secret of [tokens.response.access_token, tokens.response.refresh_token, code.code, connection.secret, "code_hash", "token_hash"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(/\b(oat|ort|oac|sk_art)_[\w-]{20,}/);
  });

  test("downloads only from the content host, as attachments, for whoever asked while they may still export", async () => {
    await publish(ana, { title: "Page", html: "<script>alert(1)</script>" });
    const job = await finished(ana.key, (await exported(ana.key)).id);
    const [artifact] = (await manifestOf(job)).artifacts;
    const file = await download(job, `${artifact.id}/1/index.html`);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("application/octet-stream");
    expect(file.headers.get("content-disposition")).toBe('attachment; filename="index.html"');
    expect(file.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(file.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    const token = job.download.manifest_url.split("/")[4];
    expect((await send(new Request(`${APP}/x/${token}/manifest.json`, { redirect: "manual" }))).status).not.toBe(200);
    for (const path of ["export.json", `files/${artifact.id}/1/`, `files/${artifact.id}/index.html`, `files/${artifact.id}/1/a%20b.html`, `files/${artifact.id}/1/.%2e`]) {
      expect((await send(new Request(`${CONTENT}/x/${token}/${path}`))).status).toBe(404);
    }
    const [exportID, principalID, keyID, expires, signature] = token.split(".");
    expect(token.split(".")).toHaveLength(5);
    expect((await send(new Request(`${CONTENT}/x/${[exportID, ben.id, keyID, expires, signature].join(".")}/manifest.json`))).status).toBe(404);
    expect((await send(new Request(`${CONTENT}/x/${[exportID, principalID, keyID, Number(expires) + 1, signature].join(".")}/manifest.json`))).status).toBe(404);

    // Losing the admin role, or being disabled, ends the links already handed out.
    await env.STORE.run("DELETE FROM grants WHERE id = ?", [`grt_admin_${ana.id}`]);
    expect((await send(new Request(job.download.manifest_url))).status).toBe(404);
    await makeAdmin(ana, TEAM.id);
    expect((await send(new Request(job.download.manifest_url))).status).toBe(200);
    await env.STORE.run("UPDATE principals SET disabled_at = ? WHERE id = ?", [NOW(), ana.id]);
    expect((await send(new Request(job.download.manifest_url))).status).toBe(404);
    await env.STORE.run("UPDATE principals SET disabled_at = NULL WHERE id = ?", [ana.id]);
    expect((await send(new Request(job.download.manifest_url))).status).toBe(200);
    // A page taken down since stops downloading, and so do the links once the key that asked for them is revoked.
    await env.STORE.run("UPDATE artifacts SET taken_down_at = ?, takedown_reason = 'phishing' WHERE id = ?", [NOW(), artifact.id]);
    expect((await download(job, `${artifact.id}/1/index.html`)).status).toBe(404);
    expect((await send(new Request(job.download.manifest_url))).status).toBe(200);
    await env.STORE.run("UPDATE api_keys SET revoked_at = ? WHERE id = ?", [NOW(), keyID]);
    expect((await send(new Request(job.download.manifest_url))).status).toBe(404);
    expect((await events("org.export.download")).length).toBeGreaterThan(0);
  });

  test("gives no links to an export made by staff, with all of each version's provenance, to an admin who is not staff", async () => {
    await env.STORE.run(
      "INSERT INTO exports (id, organization_id, status, manifest_key, created_by, created_at, finished_at, full_provenance) VALUES ('exp_staff', 'team', 'done', ?, ?, ?, ?, 1)",
      ["exports/team/exp_staff/manifest.json", ana.id, NOW(), NOW()]
    );
    expect((await callTool(eve.key, "get_export", { export_id: "exp_staff" })).content[0].text).toBe("This export holds what only the instance's admins may read; export again to get one for you");
  });

  test("gives staff everything a version declared and other admins only its agent and model, and adds events on request", async () => {
    const provenance = { agent: "helpdesk", model: "claude-opus-5-5", conversation_url: "https://helpdesk.example/c/1", session_id: "s-1" };
    const staffPage = await publish(ana, { title: "Staff page", html: "x", provenance });
    await env.STORE.run("INSERT INTO principals (id, kind, name, created_at) VALUES ('svc_helpdesk', 'service', 'helpdesk', ?)", [NOW()]);
    const { secret } = await mintKey(env.STORE, { principalID: "svc_helpdesk", name: "helpdesk", scope: "write", canActAs: true, createdBy: ana.id, expiresAt: null }, NOW());
    const customerPage = await publish({ ...ana, key: secret }, { title: "For Dee", html: "x", provenance }, { "x-act-as": "dee@example.com" });

    const staff = await manifestOf(await finished(ana.key, (await exported(ana.key, { include_events: true })).id));
    expect(staff.artifacts.find((artifact) => artifact.id === staffPage)!.versions[0].provenance).toEqual(provenance);
    expect(staff.events!.map((event) => event.action)).toContain("artifact.create");
    expect(staff.events_window).toEqual({ since: null, truncated: false });

    const later = new Date(Date.now() + 60_000).toISOString();
    const customer = await manifestOf(await finished(eve.key, (await exported(eve.key, { include_events: true, since: later })).id));
    expect(customer.artifacts.map((artifact) => artifact.id).sort()).toEqual([staffPage, customerPage].sort());
    for (const artifact of customer.artifacts) expect(artifact.versions[0].provenance).toEqual({ agent: "helpdesk", model: "claude-opus-5-5" });
    expect(customer.events).toEqual([]);
    expect(customer.events_window).toEqual({ since: later, truncated: false });
    const all = await manifestOf(await finished(eve.key, (await exported(eve.key, { include_events: true })).id));
    const created = all.events!.find((event) => event.action === "artifact.create")!;
    expect(created.detail.provenance).toEqual({ agent: "helpdesk", model: "claude-opus-5-5" });
    expect((await callTool(eve.key, "export_organization", { since: "yesterday" })).content[0].text).toBe("since must be a time, such as 2026-10-01T00:00:00Z");
  });

  test("resumes a step at a time, one runner at a time, and records a file the store lost", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 3; index++) {
      ids.push(await publish(ana, { title: `Page ${index}`, files: Array.from({ length: 6 }, (_, file) => ({ path: file === 0 ? "index.html" : `part${file}.html`, content: `${index}.${file}` })) }));
    }
    // Artifacts are copied in id order, so the one that lost a file is the last.
    const last = [...ids].sort().at(-1)!;
    await env.FILES.delete([(await env.FILES.list(`artifacts/${last}/`)).keys.find((key) => key.endsWith("part5.html"))!]);
    // A job with nothing done yet, as one that ran out of time would be.
    await env.STORE.run("INSERT INTO exports (id, organization_id, status, created_by, created_at) VALUES ('exp_steps', ?, 'running', ?, ?)", [TEAM.id, ana.id, NOW()]);
    const config = assertConfig(env);
    const progress = async () => JSON.parse((await env.STORE.first<{ progress: string }>("SELECT progress FROM exports WHERE id = 'exp_steps'"))!.progress);
    await Promise.all([advanceExport(config, "exp_steps", Date.now() + 10_000, { copies: 1 }), advanceExport(config, "exp_steps", Date.now() + 10_000, { copies: 1 })]);
    expect((await progress()).files).toBe(1);
    for (let step = 0; step < 10; step++) await advanceExport(config, "exp_steps", Date.now() + 10_000, { copies: 1 });

    const job = await finished(ana.key, "exp_steps");
    expect(job.status).toBe("done");
    const manifest = await manifestOf(job);
    expect(manifest.artifacts).toHaveLength(3);
    expect(manifest.skipped).toEqual([{ artifact_id: last, version: 1, path: "part5.html", reason: "missing from the file store" }]);
    expect((await progress()).missing).toEqual([]);
    expect((await blobKeys(env.FILES)).filter((key) => key.startsWith("exports/")).length).toBe(17 + 1);
  });

  test("leaves out an artifact whose version lost its index.html, and names it in skipped", async () => {
    const whole = await publish(ana, { title: "Whole", html: "<p>whole</p>" });
    const broken = await publish(ana, { title: "Broken", files: [{ path: "index.html", content: "<p>gone</p>" }, { path: "a.css", content: "p{}" }] });
    const entry = (await env.FILES.list(`artifacts/${broken}/`)).keys.find((key) => key.endsWith("/index.html"));
    if (entry) await env.FILES.delete([entry]);
    const job = await finished(ana.key, (await exported(ana.key)).id);
    const manifest = await manifestOf(job);
    expect(manifest.artifacts.map((artifact) => artifact.id)).toEqual([whole]);
    expect(manifest.skipped).toEqual(
      expect.arrayContaining([{ artifact_id: broken, version: 1, reason: "version 1 lost its index.html from the file store" }])
    );
    expect((await download(job, `${broken}/1/a.css`)).status).toBe(404);
  });

  test("keeps an artifact deleted and restored while it is copied, with every file", async () => {
    for (const title of ["One", "Two", "Three", "Four"]) await publish(ana, { title, html: `<p>${title}</p>` });
    await env.STORE.run("INSERT INTO exports (id, organization_id, status, created_by, created_at) VALUES ('exp_trash', ?, 'running', ?, ?)", [TEAM.id, ana.id, NOW()]);
    const config = assertConfig(env);
    // A step of one copy takes the first page into the export and copies the first artifact; in the store's own order,
    // the third is then deleted, a step of two copies goes past it, and it is restored before the export finishes.
    await advanceExport(config, "exp_trash", Date.now() + 10_000, { copies: 1 });
    const order = (await env.STORE.query<{ artifact_id: string }>("SELECT artifact_id FROM export_items WHERE export_id = 'exp_trash' ORDER BY artifact_id")).map(
      (row) => row.artifact_id
    );
    expect(order).toHaveLength(4);
    const third = order[2];
    await callTool(ana.key, "delete_artifact", { artifact_id: third });
    await advanceExport(config, "exp_trash", Date.now() + 10_000, { copies: 2 });
    await callTool(ana.key, "restore_artifact", { artifact_id: third });
    const job = await finished(ana.key, "exp_trash");
    expect((await manifestOf(job)).artifacts.map((artifact) => artifact.id).sort()).toEqual([...order].sort());
    expect((await download(job, `${third}/1/index.html`)).status).toBe(200);
  });

  test("fails after five failed steps in a row, and the scheduled job removes what it copied", async () => {
    await publish(ana, { title: "Page", html: "x" });
    await publish(ana, { title: "Other", html: "y" });
    const config = assertConfig(env);
    const log = spyOn(console, "error").mockImplementation(() => {});
    const get = env.FILES.get.bind(env.FILES);
    let reads = 0;
    const broken = spyOn(env.FILES, "get").mockImplementation(async (key, range) => {
      if (key.startsWith("artifacts/") && ++reads > 1) throw new Error("storage could not read (HTTP 503 SlowDown)");
      return get(key, range);
    });
    await env.STORE.run("INSERT INTO exports (id, organization_id, status, created_by, created_at) VALUES ('exp_broken', ?, 'running', ?, ?)", [TEAM.id, ana.id, NOW()]);
    const failures = async () => JSON.parse((await env.STORE.first<{ progress: string }>("SELECT progress FROM exports WHERE id = 'exp_broken'"))?.progress ?? "{}").failures;
    await advanceExport(config, "exp_broken", Date.now() + 10_000);
    // A failed step holds the export for a while, so the next one waits rather than failing at once.
    await advanceExport(config, "exp_broken", Date.now() + 10_000);
    expect(await failures()).toBe(1);
    for (let step = 1; step < 5; step++) {
      await env.STORE.run("UPDATE exports SET claimed_until = NULL WHERE id = 'exp_broken'");
      await advanceExport(config, "exp_broken", Date.now() + 10_000);
    }
    broken.mockRestore();
    log.mockRestore();
    expect((await callTool(ana.key, "get_export", { export_id: "exp_broken" })).structuredContent).toMatchObject({
      status: "failed",
      error: "storage could not read (HTTP 503 SlowDown)",
      download: null
    });
    expect((await blobKeys(env.FILES)).some((key) => key.startsWith("exports/"))).toBe(true);
    await runJobs(config, new Date());
    expect((await blobKeys(env.FILES)).some((key) => key.startsWith("exports/"))).toBe(false);
  });

  test("clears missing-file details when an export fails and when old progress is purged", async () => {
    const page = await publish(ana, { title: "Lost", html: "x" });
    await env.FILES.delete((await env.FILES.list(`artifacts/${page}/`)).keys);
    const missing = Array.from({ length: 1000 }, (_, index) => ({ artifact_id: page, version: 1, path: `lost-${index}.html`, reason: "missing from the file store" }));
    const progress = JSON.stringify({ artifacts: 0, files: 7, bytes: 14, missing });
    await env.STORE.run("INSERT INTO exports (id, organization_id, status, created_by, created_at, progress) VALUES ('exp_missing', ?, 'running', ?, ?, ?)", [TEAM.id, ana.id, NOW(), progress]);
    const config = assertConfig(env);
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      await advanceExport(config, "exp_missing", Date.now() + 10_000);
    } finally {
      log.mockRestore();
    }
    const failed = await env.STORE.first<{ status: string; progress: string }>("SELECT status, progress FROM exports WHERE id = 'exp_missing'");
    expect(failed?.status).toBe("failed");
    expect(JSON.parse(failed?.progress ?? "{}")).toMatchObject({ files: 7, bytes: 14, missing: [] });
    await env.STORE.run("INSERT INTO exports (id, organization_id, status, created_by, created_at, progress) VALUES ('exp_legacy', ?, 'running', ?, ?, ?)", [TEAM.id, ana.id, NOW(), progress]);
    await runJobs(config, new Date(Date.now() + 8 * DAY));
    const purged = await env.STORE.query<{ progress: string; purged_at: string | null }>("SELECT progress, purged_at FROM exports WHERE id IN ('exp_missing', 'exp_legacy')");
    expect(purged).toHaveLength(2);
    for (const row of purged) {
      expect(row.purged_at).not.toBeNull();
      expect(JSON.parse(row.progress)).toMatchObject({ files: 7, bytes: 14, missing: [] });
    }
  });

  test("expires after seven days: its files go, its links answer 410 and get_export says so", async () => {
    await publish(ana, { title: "Page", html: "x" });
    const job = await finished(ana.key, (await exported(ana.key)).id);
    const config = assertConfig(env);
    await runJobs(config, new Date(Date.now() + 6 * DAY));
    expect((await send(new Request(job.download.manifest_url))).status).toBe(200);
    await runJobs(config, new Date(Date.now() + 7 * DAY + 60_000));
    expect((await send(new Request(job.download.manifest_url))).status).toBe(410);
    expect((await blobKeys(env.FILES)).some((key) => key.startsWith("exports/"))).toBe(false);
    expect((await callTool(ana.key, "get_export", { export_id: job.id })).structuredContent).toMatchObject({ status: "expired", download: null });
  });
});

describe("purging an artifact", () => {
  test("removes its copies from every export, files and manifest both", async () => {
    const gone = await publish(ana, { title: "Gone", html: "x" });
    const kept = await publish(ana, { title: "Kept", html: "y" });
    await callTool(ana.key, "share_resource", { resource_type: "artifact", resource_id: gone, principal: { email: "ben@string.example" }, role: "viewer" });
    const job = await finished(ana.key, (await exported(ana.key)).id);
    expect((await manifestOf(job)).artifacts).toHaveLength(2);

    await callTool(ana.key, "purge_artifact", { artifact_id: gone });
    await runJobs(assertConfig(env), new Date(Date.now() + 60_000));
    expect((await blobKeys(env.FILES)).filter((key) => key.includes(`/files/${gone}/`))).toEqual([]);
    const manifest = await manifestOf(job);
    expect(manifest.artifacts.map((artifact) => artifact.id)).toEqual([kept]);
    expect(manifest.grants.filter((grant) => grant.resource_type === "artifact")).toEqual([]);
    expect(manifest.counts.artifacts).toBe(1);
    expect(await env.STORE.query("SELECT * FROM export_items WHERE artifact_id = ?", [gone])).toEqual([]);
  });

  test("taken down after an export, it leaves the export's manifest and files at the next run", async () => {
    const phish = await publish(ana, { title: "Phish", html: "x", visibility: "public" });
    const kept = await publish(ana, { title: "Kept", html: "y" });
    const job = await finished(ana.key, (await exported(ana.key)).id);
    await env.STORE.run("UPDATE artifacts SET taken_down_at = ?, takedown_reason = 'phishing' WHERE id = ?", [NOW(), phish]);
    await runJobs(assertConfig(env), new Date(Date.now() + 60_000));
    const manifest = await manifestOf(job);
    expect(manifest.artifacts.map((artifact) => artifact.id)).toEqual([kept]);
    expect(manifest.skipped).toEqual(expect.arrayContaining([{ artifact_id: phish, reason: "taken down" }]));
    expect((await blobKeys(env.FILES)).some((key) => key.startsWith("exports/") && key.includes(`/files/${phish}/`))).toBe(false);
  });

  test("is not recorded until its copies in exports are gone too, so a failure there is tried again", async () => {
    const gone = await publish(ana, { title: "Gone", html: "x" });
    await finished(ana.key, (await exported(ana.key)).id);
    await callTool(ana.key, "purge_artifact", { artifact_id: gone });
    const config = assertConfig(env);
    const remove = env.FILES.delete.bind(env.FILES);
    const log = spyOn(console, "error").mockImplementation(() => {});
    const broken = spyOn(env.FILES, "delete").mockImplementation(async (keys) => {
      if (keys.some((key) => key.startsWith("exports/"))) throw new Error("storage could not delete (HTTP 503)");
      return remove(keys);
    });
    await runJobs(config, new Date(Date.now() + 60_000));
    broken.mockRestore();
    log.mockRestore();
    expect((await env.STORE.first<{ purged_at: string | null }>("SELECT purged_at FROM artifacts WHERE id = ?", [gone]))?.purged_at).toBeNull();
    expect((await blobKeys(env.FILES)).some((key) => key.includes(`/files/${gone}/`))).toBe(true);
    await runJobs(config, new Date(Date.now() + 120_000));
    expect((await env.STORE.first<{ purged_at: string | null }>("SELECT purged_at FROM artifacts WHERE id = ?", [gone]))?.purged_at).toEqual(expect.any(String));
    expect((await blobKeys(env.FILES)).some((key) => key.includes(`/files/${gone}/`))).toBe(false);
  });
});

describe("a database a person has not migrated to 0021 yet", () => {
  test("answers 503 to export and import, and the scheduled jobs and the purge run as before", async () => {
    env = buildEnv({}, "0021_exports.sql");
    ana = await person("ana@string.example");
    await makeAdmin(ana, TEAM.id);
    const enabled = "Exports and imports are not enabled yet: this server's database is waiting for migration 0021_exports.sql";
    for (const [tool, args] of [
      ["export_organization", {}],
      ["get_export", { export_id: "exp_x" }],
      ["import_organization", { format: "string-artifacts-export", format_version: 1 }],
      ["import_file", { import_id: "imp_x", artifact_id: "art_x", version: 1, path: "index.html", content: "eA==" }]
    ] as const) {
      expect((await callTool(ana.key, tool, args)).content[0].text).toBe(enabled);
    }
    expect((await rest(ana.key, "POST", "/api/v1/org/export", {})).status).toBe(503);
    const id = await publish(ana, { title: "Page", html: "x" });
    await callTool(ana.key, "purge_artifact", { artifact_id: id });
    const results = await runJobs(assertConfig(env), new Date(Date.now() + 60_000));
    expect(results).toMatchObject({ "purge-trash": { purged: 1 }, exports: { skipped: "migration 0021_exports.sql is not applied" } });
    expect(await blobKeys(env.FILES)).toEqual([]);
  });
});

describe("the schema", () => {
  test("has no table an export neither carries nor leaves out on purpose", async () => {
    const tables = (
      await (env.STORE.dialect === "postgres"
        ? env.STORE.query<{ name: string; sql: null }>("SELECT table_name AS name, NULL AS sql FROM information_schema.tables WHERE table_schema = current_schema() AND table_name <> '_migrations'")
        : env.STORE.query<{ name: string; sql: string | null }>("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_migrations'"))
    );
    // FTS5 keeps a virtual table's contents in shadow tables named after it, which go wherever it goes.
    const virtual = tables.filter((table) => table.sql?.startsWith("CREATE VIRTUAL TABLE")).map((table) => table.name);
    const shadow = (name: string) => virtual.some((owner) => /^_(data|idx|content|docsize|config)$/.test(name.slice(owner.length)) && name.startsWith(owner));
    const unhandled = tables.map((table) => table.name).filter((table) => !EXPORTED_TABLES.includes(table) && !(table in EXCLUDED_TABLES) && !shadow(table));
    expect(unhandled, `add each to the export (src/org_export.ts) and the import (src/org_import.ts), or to EXCLUDED_TABLES with why`).toEqual([]);
  });
});
