import { beforeEach, describe, expect, test } from "bun:test";

import { publishArtifact } from "./artifacts";
import { createShareLink, revokeShareLink } from "./links";
import { assertKeyCaller, SESSION_COOKIE } from "./auth";
import { assertConfig } from "./config";
import { createService, createSession, mintKey, recordSignIn } from "./identity";
import type { KeyLimits } from "./restrictions";
import { APP, applyMigrationTo, buildEnv, FakeContext, notAllowed, readOnlyRefused as readOnly } from "./testing/fakes";
import { NAMED_ONLY, TOOLS } from "./tools";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const NO_SUCH_ARTIFACT = "No such artifact, or you cannot see it";
const NO_SUCH_PROJECT = "No such project, or you cannot see it";
const KEY_PROJECTS = "This API key reaches only the projects it is limited to and what is inside them (whoami lists them)";
const KEY_TARGET = "This API key publishes only into the projects it is limited to: pass project_id (whoami lists them)";
const NOT_ENABLED = "waiting for migration 0010_key_restrictions.sql";
const NO_LIMITS: KeyLimits = { tools: null, max_visibility: null, projects: null };

const ALL_TOOLS = TOOLS.map((tool) => tool.name);
/** The tools a key allowed every tool may call: all but those its tools must name. */
const EVERY_TOOL = ALL_TOOLS.filter((name) => !NAMED_ONLY.has(name));
const READ_TOOLS = TOOLS.filter((tool) => tool.annotations.readOnlyHint).map((tool) => tool.name);
const capped = (cap: string, visibility: string, page = "agents") =>
  `This API key is capped at ${cap} visibility, so it may not make or change a ${visibility} page; ask its owner for a key with a higher cap at ${APP}/${page}`;

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  return { id: user.id, email, cookie, key: await keyFor(user.id) };
}

/** A key acting as `holderID`; with `limits`, restricted as the key forms make one. */
async function keyFor(holderID: string, scope: "read" | "write" = "write", limits?: Partial<KeyLimits>, canActAs = false): Promise<string> {
  const key = { principalID: holderID, name: "test", scope, canActAs, createdBy: holderID, expiresAt: null, limits: limits && { ...NO_LIMITS, ...limits } };
  return (await mintKey(env.STORE, key, NOW())).secret;
}

async function rpc(secret: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<any> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: unknown }).result;
}

const callTool = (secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<ToolResult> =>
  rpc(secret, "tools/call", { name, arguments: args }, headers);

const listed = async (secret: string, headers: Record<string, string> = {}): Promise<string[]> =>
  (await rpc(secret, "tools/list", {}, headers)).tools.map((tool: { name: string }) => tool.name);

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

function rest(secret: string, method: string, path: string, body?: unknown) {
  return send(
    new Request(`${APP}${path}`, {
      method,
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  );
}

async function restError(response: Response): Promise<{ status: number; message: string }> {
  return { status: response.status, message: ((await response.json()) as { error: { message: string } }).error.message };
}

const page = async (path: string, cookie: string) => (await send(new Request(`${APP}${path}`, { headers: { cookie } }))).text();

/** A form post that may repeat a field, as a list of checkboxes does. */
const postForm = (path: string, cookie: string, fields: [string, string][]) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { cookie, origin: APP }, body: new URLSearchParams(fields) }));

const shownKey = async (response: Response) => (await response.text()).match(/value="(sk_art_[^"]+)"/)?.[1] ?? "";

const titles = (result: { artifacts: { title: string }[] }) => result.artifacts.map((artifact) => artifact.title).sort();
const names = (result: { projects: { name: string }[] }) => result.projects.map((project) => project.name).sort();

async function deniedEvents(action: string): Promise<{ artifact_id: string | null; detail: Record<string, unknown> }[]> {
  const rows = await env.STORE.query<{ artifact_id: string | null; detail: string }>("SELECT artifact_id, detail FROM events WHERE action = ? ORDER BY id", [action]);
  return rows.map((row) => ({ ...row, detail: JSON.parse(row.detail) as Record<string, unknown> }));
}

/** Makes `person` an admin of `organizationID`, as a sign-in records staff, so they read its audit log. */
async function admin(person: Person, organizationID: string): Promise<void> {
  await env.STORE.run("INSERT INTO organizations (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING", [organizationID, organizationID, NOW()]);
  await env.STORE.run("INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES (?, ?, 'admin', ?)", [organizationID, person.id, NOW()]);
}

const star = (secret: string, name: string, type: string, id: string) => tool(secret, name, { resource_type: type, resource_id: id });

describe("a key's tools", () => {
  test("tools/list shows only the tools a key may call, none that write for a read-only key, and whoami to every key", async () => {
    const ana = await person("ana@string.example", null);
    expect(await listed(ana.key)).toEqual(EVERY_TOOL);
    expect(await listed(await keyFor(ana.id, "read"))).toEqual(READ_TOOLS);
    expect(await listed(await keyFor(ana.id, "write", { tools: ["list_artifacts", "read_artifact"] }))).toEqual(["read_artifact", "list_artifacts", "whoami"]);
    expect(await listed(await keyFor(ana.id, "read", { tools: ["read_artifact", "delete_artifact"] }))).toEqual(["read_artifact", "whoami"]);
    expect(await listed(await keyFor(ana.id, "write", { tools: [] }))).toEqual(["whoami"]);
  });

  test("a call to a hidden tool is refused with the reason over MCP and 403 over REST, before it runs, and is recorded", async () => {
    const ana = await person("ana@string.example", null);
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: "x" })).id;
    const limited = await keyFor(ana.id, "write", { tools: ["read_artifact", "list_artifacts"] });

    expect(await refusal(limited, "delete_artifact", { artifact_id: id })).toBe(notAllowed("delete_artifact"));
    // Never a not-found, even for an artifact that does not exist.
    expect(await refusal(limited, "delete_artifact", { artifact_id: "art_missing" })).toBe(notAllowed("delete_artifact"));
    expect(await restError(await rest(limited, "DELETE", `/api/v1/artifacts/${id}`))).toEqual({ status: 403, message: notAllowed("delete_artifact") });
    expect(await restError(await rest(limited, "POST", "/api/v1/artifacts", { title: "New", html: "x" }))).toEqual({ status: 403, message: notAllowed("publish_artifact") });
    expect(await restError(await rest(limited, "GET", "/api/v1/projects"))).toEqual({ status: 403, message: notAllowed("list_projects") });

    expect((await tool(limited, "read_artifact", { artifact_id: id })).file.content).toBe("x");
    expect((await rest(limited, "GET", `/api/v1/artifacts?scope=mine`)).status).toBe(200);
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).version.version).toBe(1);
    const denied = await deniedEvents("tool.call.denied");
    expect(denied.map((event) => [event.detail.tool, event.detail.surface])).toEqual([
      ["delete_artifact", "mcp"],
      ["delete_artifact", "mcp"],
      ["delete_artifact", "rest"],
      ["publish_artifact", "rest"],
      ["list_projects", "rest"]
    ]);
    expect(denied[0].detail).toMatchObject({ result: "denied", deny_reason: notAllowed("delete_artifact"), status: 403, key_id: expect.any(String), artifact_id: id });
    expect(denied[2].detail).toMatchObject({ path: `/api/v1/artifacts/${id}` });
  });

  test("a hidden tool is refused before its arguments are read, and its refusals spend none of the key's writes", async () => {
    env = buildEnv({ KEY_WRITES_PER_MINUTE: "2" });
    const ana = await person("ana@string.example", null);
    const limited = await keyFor(ana.id, "write", { tools: ["publish_artifact"] });
    expect(await restError(await rest(limited, "DELETE", "/api/v1/artifacts/art_x?purge=yes"))).toEqual({ status: 403, message: notAllowed("delete_artifact") });
    const malformed = await rpc(limited, "tools/call", { name: "delete_artifact", arguments: "art_x" });
    expect(malformed).toEqual({
      content: [{ type: "text", text: notAllowed("delete_artifact") }],
      structuredContent: { error: { status: 403, message: notAllowed("delete_artifact") } },
      isError: true
    });
    for (let call = 0; call < 3; call++) expect(await refusal(limited, "purge_artifact", { artifact_id: "art_x" })).toBe(notAllowed("purge_artifact"));
    expect((await tool(limited, "publish_artifact", { title: "Still mine to write", html: "x" })).version).toBe(1);
  });

  test("a read-only key cannot publish, change settings, share, delete or manage share links, over MCP or REST", async () => {
    const ana = await person("ana@string.example", null);
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: "x", visibility: "org" })).id;
    const open = (await tool(ana.key, "publish_artifact", { title: "Open", html: "x", visibility: "public" })).id;
    const [link] = (await tool(ana.key, "list_share_links", { artifact_id: open })).links;
    for (const reader of [await keyFor(ana.id, "read"), await keyFor(ana.id, "read", {})]) {
      const writes: [string, Record<string, unknown>][] = [
        ["publish_artifact", { title: "New", html: "x" }],
        ["publish_artifact", { artifact_id: id, html: "y" }],
        ["update_artifact_settings", { artifact_id: id, visibility: "public" }],
        ["share_resource", { resource_type: "artifact", resource_id: id, principal: { email: "ben@string.example" }, role: "viewer" }],
        ["unshare_resource", { resource_type: "artifact", resource_id: id, principal: { email: "ben@string.example" } }],
        ["delete_artifact", { artifact_id: id }],
        ["purge_artifact", { artifact_id: id }],
        ["create_share_link", { artifact_id: open }],
        ["update_share_link", { link_id: link.id, password: "a long password" }],
        ["revoke_share_link", { link_id: link.id, reissue: true }],
        ["revoke_share_link", { link_id: link.id }]
      ];
      for (const [name, args] of writes) expect(await refusal(reader, name, args)).toBe(readOnly(name));
      const routes: [string, string, unknown?][] = [
        ["POST", "/api/v1/artifacts", { title: "New", html: "x" }],
        ["POST", `/api/v1/artifacts/${id}/versions`, { html: "y" }],
        ["PATCH", `/api/v1/artifacts/${id}`, { visibility: "public" }],
        ["POST", `/api/v1/artifacts/${id}/grants`, { principal: { email: "ben@string.example" }, role: "viewer" }],
        ["DELETE", `/api/v1/artifacts/${id}`],
        ["DELETE", `/api/v1/artifacts/${id}?purge=true`],
        ["POST", `/api/v1/artifacts/${open}/links`, {}],
        ["PATCH", `/api/v1/artifacts/${open}/links/${link.id}`, { expires_at: "" }],
        ["POST", `/api/v1/artifacts/${open}/links/${link.id}/revoke`, { reissue: true }]
      ];
      for (const [method, path, body] of routes) expect({ method, path, status: (await rest(reader, method, path, body)).status }).toEqual({ method, path, status: 403 });
    }
    expect((await tool(ana.key, "list_share_links", { artifact_id: open })).links.map((listed: { state: string }) => listed.state)).toEqual(["live"]);
    // Listing links changes nothing, so a read-only key of the page's admin may, as tools/list says.
    expect((await tool(await keyFor(ana.id, "read"), "list_share_links", { artifact_id: open })).links).toHaveLength(1);
    expect(await tool(ana.key, "read_artifact", { artifact_id: id })).toMatchObject({ visibility: "org", version: { version: 1 } });
    expect((await tool(ana.key, "list_grants", { resource_type: "artifact", resource_id: id })).grants).toEqual([]);
  });

  test("authorize still refuses a read-only key when a call reaches it without the tool check", async () => {
    const ana = await person("ana@string.example", null);
    const reader = await keyFor(ana.id, "read", { tools: ["publish_artifact"] });
    const config = assertConfig(env);
    const caller = await assertKeyCaller(config, new Request(`${APP}/mcp`, { headers: { authorization: `Bearer ${reader}` } }), ctx, "mcp");
    expect(caller.key?.restrictions).toEqual({ tools: ["publish_artifact"], read_only: true, max_visibility: null, projects: null, review: null });
    await expect(publishArtifact(config, caller, { title: "Sneaky", files: [{ path: "index.html", content: "x" }] })).rejects.toThrow("This API key is read-only");
    const open = (await tool(ana.key, "publish_artifact", { title: "Open", html: "x", visibility: "public" })).id;
    const [link] = (await tool(ana.key, "list_share_links", { artifact_id: open })).links;
    await expect(createShareLink(config, caller, open, { expiresAt: null, password: null })).rejects.toThrow("This API key is read-only");
    await expect(revokeShareLink(config, caller, link.id, { reissue: true })).rejects.toThrow("This API key is read-only");
    await expect(revokeShareLink(config, caller, link.id, { reissue: false })).rejects.toThrow("This API key is read-only");
  });

  test("a stored restriction of the wrong shape makes the key unusable, never unrestricted, and one marked read-only is read-only", async () => {
    const ana = await person("ana@string.example", null);
    const key = await keyFor(ana.id, "write", {});
    const id = (await env.STORE.first<{ id: string }>("SELECT id FROM api_keys WHERE restrictions IS NOT NULL"))!.id;
    await env.STORE.run("UPDATE api_keys SET restrictions = ? WHERE id = ?", [JSON.stringify({ tools: "every" }), id]);
    expect(await restError(await rest(key, "GET", "/api/v1/me"))).toEqual({ status: 403, message: "This API key's restrictions cannot be read; ask its owner for a new key" });
    expect(await page("/agents", ana.cookie)).toContain("restrictions unreadable");
    await env.STORE.run("UPDATE api_keys SET restrictions = ? WHERE id = ?", [JSON.stringify({ max_visibility: "toString" }), id]);
    expect((await rest(key, "GET", "/api/v1/me")).status).toBe(403);
    // A field this code does not know, misspelt or from newer code, is refused rather than ignored.
    await env.STORE.run("UPDATE api_keys SET restrictions = ? WHERE id = ?", [JSON.stringify({ tools: null, maxVisibility: "private" }), id]);
    expect((await rest(key, "GET", "/api/v1/me")).status).toBe(403);
    await expect(env.STORE.run("UPDATE api_keys SET restrictions = 'not json' WHERE id = ?", [id])).rejects.toThrow();

    await env.STORE.run("UPDATE api_keys SET restrictions = ? WHERE id = ?", [JSON.stringify({ read_only: true }), id]);
    expect(await listed(key)).toEqual(READ_TOOLS);
    expect(await refusal(key, "publish_artifact", { title: "New", html: "x" })).toBe(readOnly("publish_artifact"));
  });

  test("starring is a write: a read-only key, or one whose tools leave it out, neither stars nor unstars, and either lists the stars", async () => {
    const ana = await person("ana@string.example", null);
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: "x" })).id;
    await star(ana.key, "favorite_resource", "artifact", id);
    const reader = await keyFor(ana.id, "read");
    const lister = await keyFor(ana.id, "write", { tools: ["list_artifacts"] });
    for (const name of ["favorite_resource", "unfavorite_resource"]) {
      expect(await refusal(reader, name, { resource_type: "artifact", resource_id: id })).toBe(readOnly(name));
      expect(await refusal(lister, name, { resource_type: "artifact", resource_id: id })).toBe(notAllowed(name));
    }
    expect(await restError(await rest(reader, "PUT", `/api/v1/favorites/artifact/${id}`))).toEqual({ status: 403, message: readOnly("favorite_resource") });
    expect(await restError(await rest(lister, "DELETE", `/api/v1/favorites/artifact/${id}`))).toEqual({ status: 403, message: notAllowed("unfavorite_resource") });
    for (const secret of [reader, lister]) {
      expect(await listed(secret)).not.toContain("favorite_resource");
      expect(titles(await tool(secret, "list_artifacts", { favorite: true }))).toEqual(["Plan"]);
    }
  });
});

describe("a visibility cap", () => {
  test("a key capped at org cannot publish or switch a page to public, and may always make one less visible", async () => {
    const ana = await person("ana@string.example", null);
    const key = await keyFor(ana.id, "write", { max_visibility: "org" });
    expect(await refusal(key, "publish_artifact", { title: "Out", html: "x", visibility: "public" })).toBe(capped("org", "public"));
    expect(await restError(await rest(key, "POST", "/api/v1/artifacts", { title: "Out", html: "x", visibility: "public" }))).toEqual({ status: 403, message: capped("org", "public") });

    const own = await tool(key, "publish_artifact", { title: "In", html: "x", visibility: "org" });
    expect(await refusal(key, "update_artifact_settings", { artifact_id: own.id, visibility: "public" })).toBe(capped("org", "public"));
    expect(await restError(await rest(key, "PATCH", `/api/v1/artifacts/${own.id}`, { visibility: "public" }))).toEqual({ status: 403, message: capped("org", "public") });
    expect(await refusal(key, "publish_artifact", { artifact_id: own.id, html: "y", visibility: "public" })).toBe(capped("org", "public"));
    expect((await tool(key, "update_artifact_settings", { artifact_id: own.id, visibility: "private" })).visibility).toBe("private");
    expect((await tool(key, "publish_artifact", { artifact_id: own.id, html: "z" })).version).toBe(2);

    // A page someone else made public is out of its reach until it is less visible again.
    const open = await tool(ana.key, "publish_artifact", { title: "Open", html: "v1", visibility: "public" });
    await tool(ana.key, "publish_artifact", { artifact_id: open.id, html: "v2" });
    expect(await refusal(key, "publish_artifact", { artifact_id: open.id, html: "v3" })).toBe(capped("org", "public"));
    expect(await refusal(key, "update_artifact_settings", { artifact_id: open.id, title: "Renamed" })).toBe(capped("org", "public"));
    expect(await refusal(key, "restore_version", { artifact_id: open.id, version: 1 })).toBe(capped("org", "public"));
    expect((await tool(key, "delete_artifact", { artifact_id: open.id })).deleted).toBe(true);
    expect(await refusal(key, "restore_artifact", { artifact_id: open.id })).toBe(capped("org", "public"));
    expect((await tool(ana.key, "restore_artifact", { artifact_id: open.id })).visibility).toBe("public");
    expect((await tool(key, "update_artifact_settings", { artifact_id: open.id, visibility: "org" })).visibility).toBe("org");
    expect((await tool(key, "restore_version", { artifact_id: open.id, version: 1 })).version).toBe(3);

    const denied = await deniedEvents("artifact.visibility.denied");
    expect(denied[0]).toEqual({
      artifact_id: null,
      detail: { result: "denied", deny_reason: capped("org", "public"), status: 403, visibility: "public", max_visibility: "org", surface: "mcp", key_id: expect.any(String) }
    });
    expect(denied.at(-1)?.artifact_id).toBe(open.id);
    expect(await tool(ana.key, "read_artifact", { artifact_id: open.id })).toMatchObject({ title: "Open", version: { version: 3 } });
  });

  test("a key capped below public cannot make, reissue or widen a share link, and may still narrow or revoke one", async () => {
    const ana = await person("ana@string.example", null);
    const key = await keyFor(ana.id, "write", { max_visibility: "org" });
    const open = await tool(ana.key, "publish_artifact", { title: "Open", html: "x", visibility: "public" });
    const [link] = (await tool(key, "list_share_links", { artifact_id: open.id })).links;
    expect(link.state).toBe("live");
    expect(await refusal(key, "create_share_link", { artifact_id: open.id })).toBe(capped("org", "public"));
    expect(await restError(await rest(key, "POST", `/api/v1/artifacts/${open.id}/links`, {}))).toEqual({ status: 403, message: capped("org", "public") });
    expect(await refusal(key, "revoke_share_link", { link_id: link.id, reissue: true })).toBe(capped("org", "public"));
    expect(await refusal(key, "update_share_link", { link_id: link.id, expires_at: "" })).toBe(capped("org", "public"));
    expect((await tool(key, "update_share_link", { link_id: link.id, password: "a long password" })).password).toBe(true);
    expect((await tool(key, "update_share_link", { link_id: link.id, expires_at: "2099-01-01T00:00:00Z" })).expires_at).toBe("2099-01-01T00:00:00.000Z");
    expect(await refusal(key, "update_share_link", { link_id: link.id, password: "" })).toBe(capped("org", "public"));
    expect(await refusal(key, "update_share_link", { link_id: link.id, expires_at: "2100-01-01T00:00:00Z" })).toBe(capped("org", "public"));
    // A recipient's link is one more way in; a lower use limit or a new password narrows one.
    expect(await refusal(key, "create_share_link", { artifact_id: open.id, label: "Recipient A", max_uses: 1, generate_password: true })).toBe(capped("org", "public"));
    expect((await tool(key, "update_share_link", { link_id: link.id, max_uses: 5 })).max_uses).toBe(5);
    expect((await tool(key, "update_share_link", { link_id: link.id, max_uses: 2 })).max_uses).toBe(2);
    expect(await refusal(key, "update_share_link", { link_id: link.id, max_uses: 3 })).toBe(capped("org", "public"));
    expect(await refusal(key, "update_share_link", { link_id: link.id, max_uses: 0 })).toBe(capped("org", "public"));
    expect((await tool(key, "update_share_link", { link_id: link.id, generate_password: true })).generated_password).toMatch(/^[0-9a-z]{4}(-[0-9a-z]{4}){3}$/);
    const config = assertConfig(env);
    const caller = await assertKeyCaller(config, new Request(`${APP}/mcp`, { headers: { authorization: `Bearer ${key}` } }), ctx, "mcp");
    await expect(createShareLink(config, caller, open.id, { expiresAt: null, password: null })).rejects.toThrow(capped("org", "public"));
    expect((await tool(key, "list_share_links", { artifact_id: open.id })).links.map((listed: { state: string }) => listed.state)).toEqual(["live"]);
    expect((await tool(key, "revoke_share_link", { link_id: link.id })).revoked.state).toBe("revoked");
    expect((await deniedEvents("artifact.visibility.denied")).map((event) => event.artifact_id)).toEqual(Array(10).fill(open.id));
  });

  test("a key capped at private publishes only private pages, and the cap binds a service acting for someone", async () => {
    const ana = await person("ana@string.example", null);
    const key = await keyFor(ana.id, "write", { max_visibility: "private" });
    expect(await refusal(key, "publish_artifact", { title: "Team", html: "x", visibility: "org" })).toBe(capped("private", "org"));
    expect((await tool(key, "publish_artifact", { title: "Mine", html: "x" })).visibility).toBe("private");
    // Lowering a page alone needs no cap; lowering it while changing anything else is a change at the new visibility.
    const open = await tool(ana.key, "publish_artifact", { title: "Open", html: "x", visibility: "public" });
    expect(await refusal(key, "update_artifact_settings", { artifact_id: open.id, visibility: "org", comments_mode: "off" })).toBe(capped("private", "org"));
    expect((await tool(key, "update_artifact_settings", { artifact_id: open.id, visibility: "org" })).visibility).toBe("org");

    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = await keyFor(helpdesk.id, "write", { tools: ["publish_artifact", "read_artifact"], max_visibility: "org" }, true);
    await person("cara@example.com", "team");
    const asCara = { "x-act-as": "cara@example.com" };
    expect(await listed(delegated, asCara)).toEqual(["publish_artifact", "read_artifact", "whoami"]);
    expect(await refusal(delegated, "publish_artifact", { title: "Report", html: "x", visibility: "public" }, asCara)).toBe(capped("org", "public", "admin"));
    expect((await tool(delegated, "publish_artifact", { title: "Report", html: "x", visibility: "org" }, asCara)).owner.email).toBe("cara@example.com");
    expect(await refusal(delegated, "list_artifacts", {}, asCara)).toBe(notAllowed("list_artifacts", "admin"));
  });

  test("a capped key may always make a page less visible, though it may not edit one above its cap", async () => {
    const ana = await person("ana@string.example", null);
    const key = await keyFor(ana.id, "write", { max_visibility: "private" });
    const open = (await tool(ana.key, "publish_artifact", { title: "Open", html: "x", visibility: "public" })).id;
    expect(await refusal(key, "update_artifact_settings", { artifact_id: open, title: "Renamed" })).toBe(capped("private", "public"));
    expect(await refusal(key, "update_artifact_settings", { artifact_id: open, visibility: "org", title: "Renamed" })).toBe(capped("private", "org"));
    expect((await tool(key, "update_artifact_settings", { artifact_id: open, visibility: "org" })).visibility).toBe("org");
    expect((await tool(key, "update_artifact_settings", { artifact_id: open, visibility: "private" })).visibility).toBe("private");
  });
});

describe("a visibility cap and stars", () => {
  test("a capped key may star a page above its cap, since a star shows it to no one else", async () => {
    const ana = await person("ana@string.example", null);
    const key = await keyFor(ana.id, "write", { max_visibility: "private" });
    const open = (await tool(ana.key, "publish_artifact", { title: "Open", html: "x", visibility: "public" })).id;
    expect((await star(key, "favorite_resource", "artifact", open)).favorite).toBe(true);
    expect(titles(await tool(key, "list_artifacts", { favorite: true }))).toEqual(["Open"]);
    expect((await star(key, "unfavorite_resource", "artifact", open)).favorite).toBe(false);
    expect(await deniedEvents("artifact.visibility.denied")).toEqual([]);
  });
});

describe("a visibility cap and forks", () => {
  test("a capped key forks only into a page within its cap, and marks only such a page a template", async () => {
    const ana = await person("ana@string.example", null);
    const key = await keyFor(ana.id, "write", { max_visibility: "org" });
    const open = (await tool(ana.key, "publish_artifact", { title: "Open", html: "x", visibility: "public" })).id;
    expect(await refusal(key, "fork_artifact", { artifact_id: open, visibility: "public" })).toBe(capped("org", "public"));
    expect(await restError(await rest(key, "POST", `/api/v1/artifacts/${open}/fork`, { visibility: "public" }))).toEqual({ status: 403, message: capped("org", "public") });
    const copy = await tool(key, "fork_artifact", { artifact_id: open, visibility: "org" });
    expect(copy).toMatchObject({ visibility: "org", forked_from: { artifact_id: open } });
    expect(await refusal(key, "set_template", { resource_type: "artifact", resource_id: open, template: true })).toBe(capped("org", "public"));
    expect((await tool(key, "set_template", { resource_type: "artifact", resource_id: copy.id, template: true })).is_template).toBe(true);
    expect((await tool(ana.key, "list_artifacts", {})).artifacts).toHaveLength(2);
  });
});

describe("forks and templates for other restricted keys", () => {
  test("a read-only key lists templates but neither forks nor marks them, nor may a key whose tools leave them out", async () => {
    const ana = await person("ana@string.example", null);
    const page = (await tool(ana.key, "publish_artifact", { title: "Plan", html: "x" })).id;
    await tool(ana.key, "set_template", { resource_type: "artifact", resource_id: page, template: true });
    const reader = await keyFor(ana.id, "read");
    const lister = await keyFor(ana.id, "write", { tools: ["list_templates"] });
    expect((await tool(reader, "list_templates", {})).templates.map((template: { title: string }) => template.title)).toEqual(["Plan"]);
    expect((await tool(lister, "list_templates", {})).templates).toHaveLength(1);
    const writes: [string, Record<string, unknown>][] = [
      ["fork_artifact", { artifact_id: page }],
      ["fork_project", { project_id: "prj_x", name: "Copy" }],
      ["set_template", { resource_type: "artifact", resource_id: page, template: false }]
    ];
    for (const [name, args] of writes) {
      expect(await refusal(reader, name, args)).toBe(readOnly(name));
      expect(await refusal(lister, name, args)).toBe(notAllowed(name));
    }
    expect((await rest(reader, "POST", `/api/v1/artifacts/${page}/fork`, {})).status).toBe(403);
    expect((await tool(ana.key, "list_artifacts", {})).artifacts).toHaveLength(1);
  });
});

describe("a key limited to projects", () => {
  let ana: Person;
  let projects: Record<"A" | "A1" | "B", { id: string }>;
  let pages: Record<"A" | "A1" | "B" | "General", string>;
  let limited: string;

  beforeEach(async () => {
    ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const a = await tool(ana.key, "create_project", { name: "A" });
    projects = { A: a, A1: await tool(ana.key, "create_project", { name: "A1", parent_id: a.id }), B: await tool(ana.key, "create_project", { name: "B" }) };
    pages = {
      A: (await tool(ana.key, "publish_artifact", { title: "In A", html: "A", project_id: projects.A.id })).id,
      A1: (await tool(ana.key, "publish_artifact", { title: "In A1", html: "A1", project_id: projects.A1.id })).id,
      B: (await tool(ana.key, "publish_artifact", { title: "In B", html: "B", project_id: projects.B.id })).id,
      General: (await tool(ana.key, "publish_artifact", { title: "In General", html: "G" })).id
    };
    await tool(ben.key, "publish_artifact", { title: "Ben's org page", html: "x", visibility: "org" });
    const bens = await tool(ben.key, "create_project", { name: "Ben's" });
    await tool(ben.key, "share_resource", { resource_type: "project", resource_id: bens.id, principal: { email: ana.email }, role: "viewer" });
    limited = await keyFor(ana.id, "write", { projects: [projects.A.id] });
  });

  test("lists and opens only what is inside its projects, and nothing its organization shares elsewhere", async () => {
    expect(titles(await tool(limited, "list_artifacts", {}))).toEqual(["In A", "In A1"]);
    expect(titles(await tool(limited, "list_artifacts", { scope: "org" }))).toEqual([]);
    expect(titles(await tool(limited, "list_artifacts", { project_id: projects.A.id }))).toEqual(["In A", "In A1"]);
    expect(await refusal(limited, "list_artifacts", { project_id: projects.B.id })).toBe(NO_SUCH_PROJECT);
    expect((await tool(limited, "read_artifact", { artifact_id: pages.A1 })).file.content).toBe("A1");
    for (const id of [pages.B, pages.General]) expect(await refusal(limited, "read_artifact", { artifact_id: id })).toBe(NO_SUCH_ARTIFACT);
    expect((await rest(limited, "GET", `/api/v1/artifacts/${pages.B}`)).status).toBe(404);
    expect(names(await tool(limited, "list_projects", {}))).toEqual(["A"]);
    expect(names(await tool(limited, "list_projects", { parent_id: projects.A.id }))).toEqual(["A1"]);
    expect(await refusal(limited, "read_project", { project_id: projects.B.id })).toBe(NO_SUCH_PROJECT);
    expect(titles(await tool(ana.key, "list_artifacts", {}))).toEqual(["Ben's org page", "In A", "In A1", "In B", "In General"]);
  });

  test("publishes and changes only inside its projects", async () => {
    expect((await tool(limited, "publish_artifact", { title: "New", html: "x", project_id: projects.A1.id })).project.path).toBe("A/A1");
    expect(await refusal(limited, "publish_artifact", { title: "New", html: "x", project_id: projects.B.id })).toBe(NO_SUCH_PROJECT);
    expect(await refusal(limited, "publish_artifact", { title: "New", html: "x" })).toBe(KEY_TARGET);
    expect(await refusal(limited, "publish_artifact", { artifact_id: pages.B, html: "y" })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(limited, "delete_artifact", { artifact_id: pages.General })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(limited, "move_artifact", { artifact_id: pages.A, project_id: projects.B.id })).toBe(NO_SUCH_PROJECT);
    expect((await tool(limited, "move_artifact", { artifact_id: pages.A, project_id: projects.A1.id })).project.path).toBe("A/A1");
    expect((await tool(limited, "create_project", { name: "Inside", parent_id: projects.A.id })).path).toBe("A/Inside");
    expect(await refusal(limited, "create_project", { name: "Top" })).toBe(KEY_PROJECTS);
    expect(await refusal(limited, "update_project", { project_id: projects.A1.id, parent_id: "" })).toBe(KEY_PROJECTS);
    expect(await refusal(limited, "share_resource", { resource_type: "org", resource_id: "team", principal: { email: "cy@string.example" }, role: "viewer" })).toBe(KEY_PROJECTS);
    expect(await refusal(limited, "list_grants", { resource_type: "artifact", resource_id: pages.B })).toBe(NO_SUCH_ARTIFACT);
    expect((await tool(limited, "share_resource", { resource_type: "artifact", resource_id: pages.A, principal: { email: "cy@string.example" }, role: "viewer" })).role).toBe("viewer");
  });

  test("leaves nothing outside its projects, and whoami reports only what it reaches", async () => {
    const bens = (await tool(ana.key, "whoami", {})).grants.find((grant: { name: string }) => grant.name === "Ben's");
    expect(bens).toMatchObject({ resource_type: "project", role: "viewer" });
    expect(await refusal(limited, "unshare_resource", { resource_type: "project", resource_id: bens.resource_id, principal: { email: ana.email } })).toBe(NO_SUCH_PROJECT);
    const me = await tool(limited, "whoami", {});
    expect(me.restrictions).toEqual({ tools: null, read_only: false, max_visibility: null, projects: [projects.A.id], review: null });
    expect(me.grants).toEqual([]);
    expect((await tool(ana.key, "whoami", {})).grants.map((grant: { name: string }) => grant.name)).toEqual(["team", "Ben's"]);
  });

  test("neither lists nor makes agents, which sit outside every project", async () => {
    await tool(ana.key, "create_agent", { name: "Claude" });
    expect(await refusal(limited, "list_agents", {})).toBe(KEY_PROJECTS);
    expect(await refusal(limited, "create_agent", { name: "Another" })).toBe(KEY_PROJECTS);
    expect((await rest(limited, "GET", "/api/v1/agents")).status).toBe(403);
    expect((await tool(ana.key, "list_agents", {})).agents.map((agent: { name: string }) => agent.name)).toEqual(["Claude"]);
  });

  test("cannot bring a page back into General when its folder is gone", async () => {
    const solo = await tool(ana.key, "create_project", { name: "Solo" });
    const page = (await tool(ana.key, "publish_artifact", { title: "Alone", html: "x", project_id: solo.id })).id;
    const soloKey = await keyFor(ana.id, "write", { projects: [solo.id] });
    await tool(soloKey, "delete_artifact", { artifact_id: page });
    await tool(soloKey, "delete_project", { project_id: solo.id });
    expect(await refusal(soloKey, "restore_artifact", { artifact_id: page })).toBe("This would move the page to General, outside the projects this API key is limited to");
    expect((await tool(ana.key, "restore_artifact", { artifact_id: page })).project.name).toBe("General");
  });

  test("forks, lists templates and marks them only inside its projects", async () => {
    for (const id of [pages.A1, pages.B]) await tool(ana.key, "set_template", { resource_type: "artifact", resource_id: id, template: true });
    await tool(ana.key, "set_template", { resource_type: "project", resource_id: projects.B.id, template: true });
    expect((await tool(limited, "list_templates", {})).templates.map((template: { id: string }) => template.id)).toEqual([pages.A1]);

    expect((await tool(limited, "fork_artifact", { artifact_id: pages.A1, project_id: projects.A.id })).project.path).toBe("A");
    expect(await refusal(limited, "fork_artifact", { artifact_id: pages.B, project_id: projects.A.id })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(limited, "fork_artifact", { artifact_id: pages.A1, project_id: projects.B.id })).toBe(NO_SUCH_PROJECT);
    expect(await refusal(limited, "fork_artifact", { artifact_id: pages.A1 })).toBe(KEY_TARGET);
    expect((await tool(limited, "fork_project", { project_id: projects.A1.id, name: "A1 copy", parent_id: projects.A.id })).project.path).toBe("A/A1 copy");
    expect(await refusal(limited, "fork_project", { project_id: projects.B.id, name: "B copy", parent_id: projects.A.id })).toBe(NO_SUCH_PROJECT);
    expect(await refusal(limited, "fork_project", { project_id: projects.A1.id, name: "Top copy" })).toBe(KEY_PROJECTS);
    expect(await refusal(limited, "set_template", { resource_type: "artifact", resource_id: pages.B, template: false })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(limited, "set_template", { resource_type: "project", resource_id: projects.B.id, template: false })).toBe(NO_SUCH_PROJECT);
    expect((await tool(ana.key, "list_templates", {})).templates).toHaveLength(3);
  });

  test("searches only inside its projects", async () => {
    const inside = (await tool(ana.key, "publish_artifact", { title: "Okapi inside", html: "<p>okapi</p>", project_id: projects.A1.id })).id;
    await tool(ana.key, "publish_artifact", { title: "Okapi outside", html: "<p>okapi</p>", project_id: projects.B.id });
    await tool(ana.key, "publish_artifact", { title: "Okapi in General", html: "<p>okapi</p>" });
    const ids = async (secret: string) => (await tool(secret, "search_artifacts", { query: "okapi" })).artifacts.map((artifact: { id: string }) => artifact.id);
    expect(await ids(limited)).toEqual([inside]);
    expect(await ids(ana.key)).toHaveLength(3);
  });

  test("stars, unstars and lists stars only inside its projects, even a public page starred elsewhere", async () => {
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = await keyFor(helpdesk.id, "write", undefined, true);
    const asCara = { "x-act-as": "cara@example.com" };
    const elsewhere = (await tool(delegated, "publish_artifact", { title: "Cara's launch", html: "x", visibility: "public" }, asCara)).id;
    for (const id of [pages.A1, pages.B, pages.General, elsewhere]) await star(ana.key, "favorite_resource", "artifact", id);
    for (const project of [projects.A1, projects.B]) await star(ana.key, "favorite_resource", "project", project.id);

    expect(titles(await tool(limited, "list_artifacts", { favorite: true }))).toEqual(["In A1"]);
    expect(titles(await tool(limited, "list_artifacts", { scope: "public", favorite: true }))).toEqual([]);
    expect(names(await tool(limited, "list_projects", { favorite: true }))).toEqual(["A1"]);
    expect(titles(await tool(ana.key, "list_artifacts", { favorite: true }))).toEqual(["Cara's launch", "In A1", "In B", "In General"]);

    expect((await star(limited, "favorite_resource", "artifact", pages.A)).favorite).toBe(true);
    expect((await star(limited, "unfavorite_resource", "project", projects.A1.id)).favorite).toBe(false);
    for (const name of ["favorite_resource", "unfavorite_resource"]) {
      for (const id of [pages.B, elsewhere]) expect(await refusal(limited, name, { resource_type: "artifact", resource_id: id })).toBe(NO_SUCH_ARTIFACT);
      expect(await refusal(limited, name, { resource_type: "project", resource_id: projects.B.id })).toBe(NO_SUCH_PROJECT);
    }
    expect((await rest(limited, "DELETE", `/api/v1/favorites/artifact/${pages.General}`)).status).toBe(404);
    // What it could not reach stays starred.
    expect(titles(await tool(ana.key, "list_artifacts", { favorite: true }))).toEqual(["Cara's launch", "In A", "In A1", "In B", "In General"]);
    expect(names(await tool(ana.key, "list_projects", { favorite: true }))).toEqual(["B"]);
  });

  test("neither manages its organization nor reads its audit log, which sit outside every project", async () => {
    await admin(ana, "team");
    expect((await tool(ana.key, "list_members", {})).members).toHaveLength(1);
    const calls: [string, Record<string, unknown>][] = [
      ["list_members", {}],
      ["list_audit_events", {}],
      ["invite_member", { email: "new@example.com" }],
      ["set_member_role", { principal: { email: "ben@string.example" }, role: "admin" }],
      ["remove_member", { principal: { email: "ben@string.example" } }]
    ];
    for (const [name, args] of calls) expect(await refusal(limited, name, args)).toBe(KEY_PROJECTS);
    expect(await restError(await rest(limited, "GET", "/api/v1/org/audit"))).toEqual({ status: 403, message: KEY_PROJECTS });
    expect((await deniedEvents("org.members.denied")).map((event) => event.detail.organization_id)).toEqual(["team"]);
  });

  test("a project inside the limit whose parent is outside it is at the top level", async () => {
    const childOnly = await keyFor(ana.id, "write", { projects: [projects.A1.id] });
    expect(names(await tool(childOnly, "list_projects", {}))).toEqual(["A1"]);
    expect(titles(await tool(childOnly, "list_artifacts", {}))).toEqual(["In A1"]);
    expect(await refusal(childOnly, "read_project", { project_id: projects.A.id })).toBe(NO_SUCH_PROJECT);
  });

  test("binds its projects once, so a key at the most folders the forms allow stays within D1's 100 values a statement", async () => {
    const folders: string[] = [];
    for (let index = 0; index < 25; index++) folders.push((await tool(ana.key, "create_project", { name: `F${index}`, parent_id: projects.A.id })).id);
    const most = await keyFor(ana.id, "write", { projects: folders });
    let bound = 0;
    const store = env.STORE;
    const count = (params: unknown[] = []) => (bound = Math.max(bound, params.length));
    env.STORE = new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        if (property === "batch") return (statements: { params: unknown[] }[]) => (statements.forEach((one) => count(one.params)), value.call(target, statements));
        if (property === "query" || property === "first" || property === "run") return (sql: string, params?: unknown[]) => (count(params), value.call(target, sql, params));
        return value.bind(target);
      }
    });
    const firstPage = await tool(most, "list_projects", { limit: 1 });
    expect(firstPage.projects.map((project: { name: string }) => project.name)).toEqual(["F0"]);
    await tool(most, "list_projects", { limit: 1, cursor: firstPage.next_cursor });
    await tool(most, "list_artifacts", { scope: "all", owner: ana.email, query: "In", project_id: folders[0], limit: 1 });
    await tool(most, "list_artifacts", { favorite: true, owner: ana.email, query: "In", project_id: folders[0], limit: 1 });
    await tool(most, "list_projects", { favorite: true, limit: 1 });
    expect(titles(await tool(most, "list_artifacts", {}))).toEqual([]);
    expect(bound).toBeGreaterThan(25);
    expect(bound).toBeLessThanOrEqual(100);
  });
});

describe("whoami", () => {
  test("reports the key's restrictions and the tools it may call, over MCP and REST", async () => {
    const ana = await person("ana@string.example", null);
    const reader = await keyFor(ana.id, "read");
    const limited = await keyFor(ana.id, "write", { tools: ["read_artifact"], max_visibility: "org" });
    expect(await tool(ana.key, "whoami", {})).toMatchObject({ restrictions: { tools: null, read_only: false, max_visibility: null, projects: null }, tools: EVERY_TOOL });
    expect(await tool(reader, "whoami", {})).toMatchObject({ restrictions: { tools: null, read_only: true, max_visibility: null, projects: null }, tools: READ_TOOLS });
    const viaREST = (await (await rest(limited, "GET", "/api/v1/me")).json()) as Record<string, unknown>;
    expect(viaREST).toMatchObject({ scope: "write", restrictions: { tools: ["read_artifact"], read_only: false, max_visibility: "org", projects: null }, tools: ["read_artifact", "whoami"] });
  });
});

describe("the audit log", () => {
  test("holds a restriction's refusals under what they were about, with the key, as it holds any refusal", async () => {
    const ana = await person("ana@string.example", null);
    await admin(ana, "team");
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: "x", visibility: "org" })).id;
    const limited = await keyFor(ana.id, "write", { tools: ["read_artifact"] });
    const cappedKey = await keyFor(ana.id, "write", { max_visibility: "org" });
    await refusal(limited, "delete_artifact", { artifact_id: id });
    expect((await rest(limited, "DELETE", `/api/v1/artifacts/${id}`)).status).toBe(403);
    await refusal(cappedKey, "update_artifact_settings", { artifact_id: id, visibility: "public" });
    await refusal(limited, "list_members", {});

    const log = await tool(ana.key, "list_audit_events", { result: "denied", artifact_id: id });
    expect(log.events.map((event: any) => [event.action, event.surface, event.deny_reason])).toEqual([
      ["artifact.visibility.denied", "mcp", capped("org", "public")],
      ["tool.call.denied", "rest", notAllowed("delete_artifact")],
      ["tool.call.denied", "mcp", notAllowed("delete_artifact")]
    ]);
    expect(log.events[2]).toMatchObject({ result: "denied", actor: { email: ana.email }, key: { name: "test" }, artifact: { id, title: "Plan" } });
    // A refusal about the team is in the team's log, as authorize's are.
    expect(await env.STORE.query("SELECT organization_id FROM events WHERE action = 'tool.call.denied' AND artifact_id IS NULL")).toEqual([{ organization_id: "team" }]);
  });

  test("records a new key's restrictions with its creation, and only an id a refused call names", async () => {
    const ana = await person("ana@string.example", null);
    await admin(ana, "team");
    const fields: [string, string][] = [["name", "laptop"], ["acts_as", "me"], ["scope", "write"], ["max_visibility", "org"], ["tools_offered", "1"], ["tool", "read_artifact"]];
    const secret = await shownKey(await postForm("/agents/keys", ana.cookie, fields));
    const [created] = (await tool(ana.key, "list_audit_events", { action: "key.create" })).events;
    expect(created.detail).toMatchObject({ scope: "write", restrictions: { tools: ["read_artifact"], max_visibility: "org", projects: null } });

    await refusal(secret, "delete_artifact", { artifact_id: "x".repeat(5000) });
    expect(await env.STORE.query("SELECT artifact_id, organization_id FROM events WHERE action = 'tool.call.denied'")).toEqual([{ artifact_id: null, organization_id: "team" }]);
  });
});

describe("keys with no restrictions", () => {
  test("work as before: every tool, any visibility, anywhere, with nothing stored for them", async () => {
    const ana = await person("ana@string.example", null);
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = await keyFor(helpdesk.id, "write", undefined, true);
    const asCara = { "x-act-as": "cara@example.com" };
    expect(await listed(delegated, asCara)).toEqual(EVERY_TOOL);
    expect((await tool(delegated, "publish_artifact", { title: "Report", html: "x", visibility: "public" }, asCara)).visibility).toBe("public");
    expect((await tool(ana.key, "publish_artifact", { title: "Plan", html: "x", visibility: "public" })).visibility).toBe("public");
    expect(await env.STORE.query("SELECT restrictions FROM api_keys")).toEqual([{ restrictions: null }, { restrictions: null }]);
  });
});

describe("the key forms", () => {
  const base: [string, string][] = [
    ["name", "laptop"],
    ["expires_days", "90"]
  ];
  const limits = (...tools: string[]): [string, string][] => [["tools_offered", "1"], ...tools.map((name): [string, string] => ["tool", name])];

  test("offer tools grouped read and write, deleting unticked, read only, a cap that starts at org, and folders for a key that acts as you", async () => {
    const ana = await person("ana@string.example", null);
    const folder = await tool(ana.key, "create_project", { name: "Reports" });
    const html = await page("/agents", ana.cookie);
    expect(html).toContain('<select name="scope" aria-label="Scope"><option value="read" selected>Read only</option><option value="write">Read + write</option></select>');
    expect(html).toContain('<select name="max_visibility" aria-label="Most visible page it may publish"><option value="private">Private pages only</option><option value="org" selected>Up to team pages</option>');
    expect(html).toContain('<p class="label">Read</p><label class="check"><input type="checkbox" name="tool" value="read_artifact" checked> Read an artifact');
    expect(html).toContain('<p class="label">Write</p><label class="check"><input type="checkbox" name="tool" value="publish_artifact" checked> Publish an artifact');
    for (const name of ["delete_artifact", "purge_artifact", "delete_project", "unshare_resource", "revoke_share_link", "share_resource", "remove_member", "set_member_role"]) {
      expect(html).toContain(`<input type="checkbox" name="tool" value="${name}">`);
    }
    for (const name of ["favorite_resource", "unfavorite_resource", "invite_member", "list_audit_events"]) {
      expect(html).toContain(`<input type="checkbox" name="tool" value="${name}" checked>`);
    }
    expect(html).not.toContain('value="whoami"');
    expect(html).toContain(`<input type="checkbox" name="projects" value="${folder.id}"> Reports</label>`);
  });

  test("the admin's service-key form starts with no limits, and a key with every tool and no cap stores none", async () => {
    const ana = await person("ana@string.example", null);
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const admin = await page("/admin/keys", ana.cookie);
    expect(admin).toContain('<option value="public" selected>Up to public pages</option>');
    // Every box but those a key must name starts ticked.
    expect([...admin.matchAll(/<input type="checkbox" name="tool" value="(\w+)">/g)].map((match) => match[1])).toEqual([...NAMED_ONLY]);
    const every = TOOLS.filter((one) => one.name !== "whoami" && !NAMED_ONLY.has(one.name)).map((one): [string, string] => ["tool", one.name]);
    const fields: [string, string][] = [...base, ["scope", "write"], ["can_act_as", "1"], ["max_visibility", "public"], ["tools_offered", "1"], ...every];
    const minted = await shownKey(await postForm(`/admin/services/${helpdesk.id}/keys`, ana.cookie, fields));
    expect((await tool(minted, "whoami", {})).restrictions).toEqual({ tools: null, read_only: false, max_visibility: null, projects: null, review: null });
    expect(await env.STORE.first<{ restrictions: string | null }>("SELECT restrictions FROM api_keys WHERE principal_id = ?", [helpdesk.id])).toEqual({ restrictions: null });
    // Every tool ticked, with a cap, keeps every tool, those added later included.
    const cappedKey = await shownKey(await postForm("/agents/keys", ana.cookie, [...base, ["acts_as", "me"], ["scope", "write"], ["max_visibility", "org"], ["tools_offered", "1"], ...every]));
    expect((await tool(cappedKey, "whoami", {})).restrictions).toEqual({ tools: null, read_only: false, max_visibility: "org", projects: null, review: null });
  });

  test("make a key that acts as you with what was picked, and list it with its limits", async () => {
    const ana = await person("ana@string.example", null);
    const folder = await tool(ana.key, "create_project", { name: "Reports" });
    const fields: [string, string][] = [...base, ["acts_as", "me"], ["scope", "write"], ["max_visibility", "org"], ...limits("read_artifact", "publish_artifact", "list_artifacts"), ["projects", folder.id]];
    const secret = await shownKey(await postForm("/agents/keys", ana.cookie, fields));
    const me = await tool(secret, "whoami", {});
    expect(me.restrictions).toEqual({ tools: ["publish_artifact", "read_artifact", "list_artifacts"], read_only: false, max_visibility: "org", projects: [folder.id], review: null });
    expect(me.tools).toEqual(["publish_artifact", "read_artifact", "list_artifacts", "whoami"]);
    expect(await page("/agents", ana.cookie)).toContain(`4 of ${TOOLS.length} tools · pages up to org · 1 folder`);
  });

  test("an agent's key leaves folders out, and the agent's page and the admin page offer the same limits", async () => {
    const ana = await person("ana@string.example", null);
    const folder = await tool(ana.key, "create_project", { name: "Reports" });
    const fields: [string, string][] = [...base, ["acts_as", "new"], ["agent_name", "Bot"], ["agent_type", "claude"], ["scope", "read"], ["max_visibility", "private"], ...limits("read_artifact"), ["projects", folder.id]];
    const agentKey = await shownKey(await postForm("/agents/keys", ana.cookie, fields));
    expect((await tool(agentKey, "whoami", {})).restrictions).toEqual({ tools: ["read_artifact"], read_only: true, max_visibility: "private", projects: null, review: null });

    const agentID = (await tool(ana.key, "list_agents", {})).agents[0].id;
    const agentPage = await page(`/agents/${agentID}`, ana.cookie);
    expect(agentPage).toContain('<select name="max_visibility"');
    expect(agentPage).toContain('<input type="checkbox" name="tool" value="delete_artifact">');
    expect(agentPage).not.toContain('name="projects"');
    const rotated = await shownKey(await postForm(`/agents/${agentID}/keys`, ana.cookie, [...base, ["scope", "write"], ["max_visibility", "public"], ...limits("publish_artifact")]));
    expect((await tool(rotated, "whoami", {})).restrictions).toEqual({ tools: ["publish_artifact"], read_only: false, max_visibility: null, projects: null, review: null });

    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    expect(await page("/admin/keys", ana.cookie)).toContain('<details class="limits"><summary>Limits</summary>');
    const serviceKey = await shownKey(
      await postForm(`/admin/services/${helpdesk.id}/keys`, ana.cookie, [...base, ["scope", "write"], ["max_visibility", "org"], ...limits("publish_artifact", "read_artifact"), ["projects", folder.id]])
    );
    expect((await tool(serviceKey, "whoami", {})).restrictions).toEqual({ tools: ["publish_artifact", "read_artifact"], read_only: false, max_visibility: "org", projects: null, review: null });
  });

  test("refuse a tool that does not exist, a cap that is not a visibility, and a folder its maker cannot see", async () => {
    const ana = await person("ana@string.example", null);
    // A folder its maker cannot see: one in the trash.
    const cara = await person("cara@example.com", "team");
    const carasFolder = await tool(cara.key, "create_project", { name: "Cara's" });
    await tool(cara.key, "delete_project", { project_id: carasFolder.id });
    const keys = async () => (await env.STORE.query("SELECT id FROM api_keys")).length;
    const before = await keys();
    expect((await postForm("/agents/keys", ana.cookie, [...base, ["acts_as", "me"], ...limits("drop_tables")])).status).toBe(400);
    expect((await postForm("/agents/keys", ana.cookie, [...base, ["acts_as", "me"], ["max_visibility", "everyone"]])).status).toBe(400);
    expect((await postForm("/agents/keys", ana.cookie, [...base, ["acts_as", "me"], ["projects", carasFolder.id]])).status).toBe(404);
    expect((await deniedEvents("key.create.denied")).map((event) => event.detail.projects)).toEqual([[carasFolder.id]]);
    // Someone who may not make a key that acts as them hears that first, whatever limits they picked.
    const refused = await postForm("/agents/keys", cara.cookie, [...base, ["acts_as", "me"], ["projects", carasFolder.id], ...limits("read_artifact")]);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("API keys are for people who can publish");
    expect(await keys()).toBe(before);
  });
});

describe("before migration 0010", () => {
  beforeEach(() => {
    env = buildEnv({}, "0010");
  });

  test("keys work as before, read only by their scope, and the forms offer no limits until a person applies it", async () => {
    const ana = await person("ana@string.example", null);
    const reader = await keyFor(ana.id, "read");
    expect(await listed(ana.key)).toEqual(EVERY_TOOL);
    expect(await listed(reader)).toEqual(READ_TOOLS);
    expect(await refusal(reader, "delete_artifact", { artifact_id: "art_missing" })).toBe(readOnly("delete_artifact"));
    expect((await tool(reader, "whoami", {})).restrictions).toEqual({ tools: null, read_only: true, max_visibility: null, projects: null, review: null });
    await expect(mintKey(env.STORE, { principalID: ana.id, name: "x", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null, limits: NO_LIMITS }, NOW())).rejects.toThrow(NOT_ENABLED);

    const html = await page("/agents", ana.cookie);
    expect(html).toContain("Tool, visibility and folder limits start with migration 0010.");
    expect(html).toContain('<select name="scope" aria-label="Scope">');
    expect(html).not.toContain('name="tool"');
    expect(html).not.toContain('name="max_visibility"');
    const scopeOnly = await postForm("/agents/keys", ana.cookie, [["name", "k"], ["acts_as", "me"], ["scope", "write"], ["expires_days", "30"]]);
    expect((await tool(await shownKey(scopeOnly), "whoami", {})).scope).toBe("write");
    // A form that asks for limits is refused rather than making a key without them, and makes no agent either.
    const limited = await postForm("/agents/keys", ana.cookie, [["name", "k"], ["acts_as", "new"], ["agent_name", "Bot"], ["tools_offered", "1"], ["tool", "read_artifact"]]);
    expect(limited.status).toBe(503);
    expect(await limited.text()).toContain(NOT_ENABLED);
    expect((await tool(ana.key, "list_agents", {})).agents).toEqual([]);

    await applyMigrationTo(env.STORE, "0010_key_restrictions.sql");
    expect(await page("/agents", ana.cookie)).toContain('name="max_visibility"');
    const after = await shownKey(await postForm("/agents/keys", ana.cookie, [["name", "k"], ["acts_as", "me"], ["scope", "write"], ["tools_offered", "1"], ["tool", "read_artifact"]]));
    expect(await listed(after)).toEqual(["read_artifact", "whoami"]);
    expect(await listed(ana.key)).toEqual(EVERY_TOOL);
  });

  test("with every later migration applied but 0010, keys, links, search, stars and the forms work as before it", async () => {
    env = buildEnv();
    await env.STORE.run("ALTER TABLE api_keys DROP COLUMN restrictions");
    const ana = await person("ana@string.example", null);
    expect(await listed(ana.key)).toEqual(EVERY_TOOL);
    expect((await tool(ana.key, "whoami", {})).restrictions).toEqual({ tools: null, read_only: false, max_visibility: null, projects: null, review: null });
    expect(await page("/agents", ana.cookie)).toContain("Tool, visibility and folder limits start with migration 0010.");
    const open = await tool(ana.key, "publish_artifact", { title: "Open", html: "<p>okapi</p>", visibility: "public" });
    expect((await tool(ana.key, "list_share_links", { artifact_id: open.id })).links).toHaveLength(1);
    expect((await tool(ana.key, "search_artifacts", { query: "okapi" })).artifacts.map((found: { id: string }) => found.id)).toEqual([open.id]);
    expect((await star(ana.key, "favorite_resource", "artifact", open.id)).favorite).toBe(true);
    expect((await postForm("/agents/keys", ana.cookie, [["name", "k"], ["acts_as", "me"], ["scope", "write"], ["tools_offered", "1"], ["tool", "read_artifact"]])).status).toBe(503);
  });
});
