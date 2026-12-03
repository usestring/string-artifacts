import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig, TEAM } from "./config";
import { createService, createSession, mintAgentKey, mintKey, recordSignIn } from "./identity";
import { createProject } from "./projects";
import { buildCaller } from "./auth";
import type { KeyLimits } from "./restrictions";
import { createAgent } from "./sharing";
import { APP, buildEnv, FakeContext, notAllowed, readOnlyRefused } from "./testing/fakes";
import { KEY_TOOLS } from "./tools";
import { readKeyLimits } from "./ui";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();
const NO_LIMITS: KeyLimits = { tools: null, max_visibility: null, projects: null };
/** Every tool by name, create_key included, which a key calls only when its tools name it. */
const MAKES_KEYS = KEY_TOOLS.map((tool) => tool.name);
const DAY = 86_400_000;

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string; keyID: string };

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null = TEAM.id, makesKeys = true): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { id, secret } = await keyFor(user.id, makesKeys ? { limits: { tools: MAKES_KEYS } } : {});
  return { id: user.id, email, cookie, key: secret, keyID: id };
}

function keyFor(holderID: string, options: { scope?: "read" | "write"; limits?: Partial<KeyLimits>; expiresAt?: string | null; canActAs?: boolean } = {}) {
  const { scope = "write", limits, expiresAt = null, canActAs = false } = options;
  return mintKey(env.STORE, { principalID: holderID, name: "laptop", scope, canActAs, createdBy: holderID, expiresAt, limits: limits && { ...NO_LIMITS, ...limits } }, NOW());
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

async function refusal(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<{ status: number; message: string }> {
  const result = await callTool(secret, name, args, headers);
  expect({ name, isError: result.isError }).toEqual({ name, isError: true });
  return { status: result.structuredContent.error.status, message: result.content[0].text };
}

const whoami = (secret: string) => tool(secret, "whoami", {});

async function denials(action: string): Promise<Record<string, unknown>[]> {
  const rows = await env.STORE.query<{ detail: string }>("SELECT detail FROM events WHERE action = ? ORDER BY id", [`${action}.denied`]);
  return rows.map((row) => JSON.parse(row.detail));
}

const config = () => assertConfig(env);
const asPerson = async (id: string) => {
  const row = await env.STORE.first<any>("SELECT * FROM principals WHERE id = ?", [id]);
  return buildCaller(config(), row, row, "write", "mcp", row.organization_id);
};

describe("create_key", () => {
  test("makes a read key that acts as its maker, shown once and recorded", async () => {
    const ana = await person("ana@string.example");
    const made = await tool(ana.key, "create_key", { name: "CI publishing" });
    expect(made.secret).toStartWith("sk_art_");
    expect(made.key).toMatchObject({
      name: "CI publishing",
      kind: "key",
      scope: "read",
      restrictions: { tools: MAKES_KEYS, read_only: true, max_visibility: null, projects: null },
      holder: { id: ana.id, kind: "user" },
      current: false,
      revoked_at: null
    });
    expect(made.key.prefix).toBe(made.secret.slice(0, 13));
    expect(await whoami(made.secret)).toMatchObject({ email: ana.email, scope: "read" });
    const [event] = await env.STORE.query<{ actor_id: string; detail: string }>("SELECT actor_id, detail FROM events WHERE action = 'key.create'");
    expect(event.actor_id).toBe(ana.id);
    expect(JSON.parse(event.detail)).toMatchObject({ api_key_id: made.key.id, name: "CI publishing", scope: "read", principal_id: ana.id });
    expect(JSON.stringify(await tool(ana.key, "list_keys", {}))).not.toContain(made.secret);
  });

  test("a write key with limits and an expiry", async () => {
    const ana = await person("ana@string.example");
    const reports = await createProject(config(), await asPerson(ana.id), { name: "Reports" });
    const expires = new Date(Date.now() + 30 * DAY).toISOString();
    const made = await tool(ana.key, "create_key", {
      name: "reports bot",
      scope: "write",
      expires_at: expires,
      tools: ["publish_artifact", "list_artifacts", "publish_artifact"],
      max_visibility: "org",
      projects: [reports.id]
    });
    expect(made.key).toMatchObject({
      scope: "write",
      expires_at: expires,
      restrictions: { tools: ["publish_artifact", "list_artifacts"], read_only: false, max_visibility: "org", projects: [reports.id] }
    });
    expect((await whoami(made.secret)).tools.sort()).toEqual(["list_artifacts", "publish_artifact", "whoami"]);
  });

  test("never does more than the key that makes it: limits left out are copied, wider ones refused", async () => {
    const ana = await person("ana@string.example");
    const expires = new Date(Date.now() + 10 * DAY).toISOString();
    const narrow = await keyFor(ana.id, { limits: { tools: ["create_key", "whoami", "list_artifacts"], max_visibility: "org" }, expiresAt: expires });
    const copied = await tool(narrow.secret, "create_key", { name: "child", scope: "write" });
    expect(copied.key).toMatchObject({ expires_at: expires, restrictions: { tools: ["create_key", "whoami", "list_artifacts"], max_visibility: "org", projects: null } });

    const wider = [
      { tools: ["publish_artifact"] },
      { max_visibility: "public" },
      { expires_at: new Date(Date.now() + 20 * DAY).toISOString() }
    ];
    for (const args of wider) {
      const refused = await refusal(narrow.secret, "create_key", { name: "wider", ...args });
      expect(refused).toMatchObject({ status: 403 });
      expect(refused.message).toStartWith("A key cannot make one that does more than it does");
    }
    expect((await denials("key.create")).map((detail) => detail.status)).toEqual([403, 403, 403]);
    const narrower = await tool(narrow.secret, "create_key", { name: "narrower", tools: ["list_artifacts"], max_visibility: "private" });
    expect(narrower.key.restrictions).toMatchObject({ tools: ["list_artifacts"], max_visibility: "private" });
    // Every key may call whoami, so naming it adds nothing.
    const named = await tool(narrow.secret, "create_key", { name: "named", tools: ["whoami", "list_artifacts"] });
    expect(named.key.restrictions.tools).toEqual(["list_artifacts"]);
  });

  test("a key allowed every tool, as every key made before create_key was, makes no keys; a form that ticks it lists the tools", async () => {
    const ana = await person("ana@string.example");
    const everything = await keyFor(ana.id);
    expect((await refusal(everything.secret, "create_key", { name: "x" })).message).toBe(notAllowed("create_key"));
    expect((await whoami(everything.secret)).tools).not.toContain("create_key");
    const form = new FormData();
    form.set("tools_offered", "1");
    for (const name of MAKES_KEYS) if (name !== "create_key") form.append("tool", name);
    expect(readKeyLimits(form)).toBeUndefined();
    form.append("tool", "create_key");
    expect(readKeyLimits(form)?.tools).toEqual(MAKES_KEYS);
  });

  test("a key with a daily publish quota makes no keys", async () => {
    const ana = await person("ana@string.example");
    await env.STORE.run("UPDATE api_keys SET quota_publishes_per_day = 5 WHERE id = ?", [ana.keyID]);
    expect((await refusal(ana.key, "create_key", { name: "x" })).message).toStartWith("This API key's publishes have a daily quota");
  });

  test("a key that asks a person to review its changes makes keys that ask too, for itself and its agents", async () => {
    const ana = await person("ana@string.example");
    const reviewed = await keyFor(ana.id, { limits: { tools: MAKES_KEYS, review: ["public"] } });
    const own = await tool(reviewed.secret, "create_key", { name: "child", scope: "write" });
    expect(own.key.restrictions).toMatchObject({ review: ["public"] });
    const agent = await createAgent(config(), await asPerson(ana.id), { name: "Codex in CI", agentType: "codex" });
    const agents = await tool(reviewed.secret, "create_key", { name: "agent child", agent_id: agent.id });
    expect(agents.key.restrictions).toMatchObject({ review: ["public"] });
  });

  test("a read-only key and a key without the tool cannot make keys", async () => {
    const ana = await person("ana@string.example");
    const read = await keyFor(ana.id, { scope: "read" });
    expect((await refusal(read.secret, "create_key", { name: "x" })).message).toBe(readOnlyRefused("create_key"));
    const without = await keyFor(ana.id, { limits: { tools: ["whoami", "list_keys"] } });
    expect((await refusal(without.secret, "create_key", { name: "x" })).message).toBe(notAllowed("create_key"));
  });

  test("only a person acting for itself, through a key not limited to projects, makes keys", async () => {
    const ana = await person("ana@string.example");
    const service = await createService(env.STORE, "helpdesk", NOW());
    const serviceKey = await keyFor(service.id, { canActAs: true, limits: { tools: MAKES_KEYS } });
    expect((await refusal(serviceKey.secret, "create_key", { name: "x" })).message).toBe(`Only a person manages API keys; a service's are managed at ${APP}/admin`);
    expect((await refusal(serviceKey.secret, "create_key", { name: "x" }, { "x-act-as": ana.email })).message).toBe("A service acting for someone cannot manage their API keys");

    const agent = await createAgent(config(), await asPerson(ana.id), { name: "Claude", agentType: "claude" });
    const agentKey = await mintAgentKey(env.STORE, { principalID: agent.id, name: "k", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null, limits: { ...NO_LIMITS, tools: MAKES_KEYS } }, NOW());
    expect((await refusal(agentKey!.secret, "create_key", { name: "x" })).message).toBe(`Only a person manages API keys; the person who made this agent manages its keys at ${APP}/agents`);

    const reports = await createProject(config(), await asPerson(ana.id), { name: "Reports" });
    const limited = await keyFor(ana.id, { limits: { tools: MAKES_KEYS, projects: [reports.id] } });
    for (const name of ["create_key", "list_keys"]) {
      expect((await refusal(limited.secret, name, { name: "x" })).message).toBe("This API key reaches only the projects it is limited to and what is inside them (whoami lists them)");
    }
    expect(await denials("key.create")).toHaveLength(4);
  });

  test("someone who may not publish makes keys for their agents only", async () => {
    const bea = await person("bea@example.com", null);
    expect((await refusal(bea.key, "create_key", { name: "x" })).message).toBe("Only someone who may publish makes a key that acts as them; make one for an agent of yours instead");
    const agent = await createAgent(config(), await asPerson(bea.id), { name: "Viewer bot", agentType: "custom" });
    const made = await tool(bea.key, "create_key", { name: "viewer", agent_id: agent.id });
    expect(made.key).toMatchObject({ holder: { id: agent.id, kind: "agent" }, scope: "read" });
    expect(await whoami(made.secret)).toMatchObject({ kind: "agent" });
  });

  test("a key for an agent: its sponsor only, two live at most, never limited to projects", async () => {
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const agent = await createAgent(config(), await asPerson(ana.id), { name: "Codex in CI", agentType: "codex" });
    expect((await refusal(ben.key, "create_key", { name: "x", agent_id: agent.id })).message).toBe("No such agent, or you cannot see it");
    expect((await refusal(ana.key, "create_key", { name: "x", agent_id: agent.id, projects: ["prj_x"] })).message).toBe(
      "projects limits only a key that acts as you; an agent's roles are its limit"
    );
    await tool(ana.key, "create_key", { name: "one", agent_id: agent.id, scope: "write" });
    await tool(ana.key, "create_key", { name: "two", agent_id: agent.id });
    expect(await refusal(ana.key, "create_key", { name: "three", agent_id: agent.id })).toEqual({ status: 409, message: '"Codex in CI" already holds 2 live keys; revoke one first' });
  });

  test("refuses bad arguments and projects the maker cannot see", async () => {
    const ana = await person("ana@string.example");
    // A folder the maker cannot see: one in the trash.
    const bea = await person("bea@example.com", "team");
    const hidden = await createProject(config(), await asPerson(bea.id), { name: "Bea's" });
    await env.STORE.run("UPDATE projects SET deleted_at = ? WHERE id = ?", [new Date().toISOString(), hidden.id]);
    const cases: [Record<string, unknown>, string][] = [
      [{}, "name is required"],
      [{ name: "x".repeat(101) }, "A key's name is 1 to 100 characters, with no control characters"],
      [{ name: "a\nb" }, "A key's name is 1 to 100 characters, with no control characters"],
      [{ name: "x", scope: "admin" }, "scope must be one of read, write"],
      [{ name: "x", tools: ["publish_artifact", "drop_tables"] }, "There is no tool named drop_tables"],
      [{ name: "x", tools: "publish_artifact" }, "tools must be a list of tool names"],
      [{ name: "x", max_visibility: "everyone" }, "max_visibility must be one of private, org, public"],
      [{ name: "x", expires_at: "2001-01-01T00:00:00Z" }, "expires_at must be a time in the future, such as 2026-12-31T00:00:00Z"],
      [{ name: "x", expires_at: "+010000-01-01T00:00:00Z" }, "expires_at must be a time in the future, such as 2026-12-31T00:00:00Z"],
      [{ name: "x", projects: Array.from({ length: 26 }, (_, index) => `prj_${index}`) }, "Limit a key to at most 25 projects"],
      [{ name: "x", projects: [hidden.id] }, "No such project, or you cannot see it"]
    ];
    for (const [args, message] of cases) expect((await refusal(ana.key, "create_key", args)).message).toBe(message);
  });

  test("refuses an empty projects list rather than make a key with no project limit", async () => {
    const ana = await person("ana@string.example");
    const asked = await callTool(ana.key, "create_key", { name: "Everything", scope: "write", projects: [] });
    expect(asked.structuredContent).toMatchObject({ error: { status: 400 } });
    expect((await tool(ana.key, "list_keys", {})).keys.map((key: { name: string }) => key.name)).not.toContain("Everything");
  });

  test("before migration 0010 no key names create_key, so none makes keys", async () => {
    env = buildEnv({}, "0010_key_restrictions.sql");
    const ana = await person("ana@string.example", TEAM.id, false);
    expect((await refusal(ana.key, "create_key", { name: "plain", scope: "write" })).message).toBe(notAllowed("create_key"));
  });

  test("the key forms leave create_key and revoke_key unticked", async () => {
    const ana = await person("ana@string.example");
    const page = await (await send(new Request(`${APP}/agents`, { headers: { cookie: ana.cookie } }))).text();
    for (const name of ["create_key", "revoke_key"]) expect(page).toContain(`<input type="checkbox" name="tool" value="${name}"> `);
    expect(page).toContain('<input type="checkbox" name="tool" value="list_keys" checked>');
    expect(page).toContain('<input type="checkbox" name="tool" value="download_artifact" checked>');
    expect(page).toContain("every tool · makes keys");
  });
});

describe("list_keys and revoke_key", () => {
  test("lists the caller's live keys, never a secret or a digest, and marks the current one", async () => {
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const other = await tool(ana.key, "create_key", { name: "other" });
    const listed = await tool(ana.key, "list_keys", {});
    expect(listed.keys.map((key: { id: string; current: boolean }) => [key.id, key.current]).sort()).toEqual([[ana.keyID, true], [other.key.id, false]].sort());
    expect(JSON.stringify(listed)).not.toMatch(/key_hash|sk_art_[A-Za-z0-9_-]{20,}/);
    expect(listed.keys.some((key: { holder: { id: string } }) => key.holder.id === ben.id)).toBe(false);

    await tool(ana.key, "revoke_key", { key_id: other.key.id });
    expect((await tool(ana.key, "list_keys", {})).keys.map((key: { id: string }) => key.id)).toEqual([ana.keyID]);
    const all = await tool(ana.key, "list_keys", { include_revoked: true });
    expect(all.keys.find((key: { id: string }) => key.id === other.key.id).revoked_at).not.toBeNull();
  });

  test("revoking a key stops it at once; someone else's is not found, and so is one already revoked", async () => {
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const made = await tool(ana.key, "create_key", { name: "ci" });
    expect((await refusal(ben.key, "revoke_key", { key_id: made.key.id })).message).toBe("No such key, or you cannot see it");
    expect(await denials("key.revoke")).toEqual([expect.objectContaining({ api_key_id: made.key.id, status: 404 })]);
    const revoked = await tool(ana.key, "revoke_key", { key_id: made.key.id });
    expect(revoked.key.revoked_at).not.toBeNull();
    const after = await send(new Request(`${APP}/api/v1/me`, { headers: { authorization: `Bearer ${made.secret}` } }));
    expect(after.status).toBe(401);
    expect((await refusal(ana.key, "revoke_key", { key_id: made.key.id })).message).toBe("No such key, or you cannot see it");
    const [event] = await env.STORE.query<{ detail: string }>("SELECT detail FROM events WHERE action = 'key.revoke'");
    expect(JSON.parse(event.detail)).toMatchObject({ api_key_id: made.key.id, principal_id: ana.id });
  });

  test("a key revokes itself, and a sponsor lists and revokes its agent's keys", async () => {
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const agent = await createAgent(config(), await asPerson(ana.id), { name: "Claude", agentType: "claude" });
    const agentKey = await tool(ana.key, "create_key", { name: "laptop", agent_id: agent.id });
    expect((await tool(ana.key, "list_keys", { agent_id: agent.id })).keys.map((key: { id: string }) => key.id)).toEqual([agentKey.key.id]);
    expect((await refusal(ben.key, "list_keys", { agent_id: agent.id })).message).toBe("No such agent, or you cannot see it");
    await tool(ana.key, "revoke_key", { key_id: agentKey.key.id });
    expect((await send(new Request(`${APP}/api/v1/me`, { headers: { authorization: `Bearer ${agentKey.secret}` } }))).status).toBe(401);

    await tool(ana.key, "revoke_key", { key_id: ana.keyID });
    expect((await send(new Request(`${APP}/api/v1/me`, { headers: { authorization: `Bearer ${ana.key}` } }))).status).toBe(401);
  });

  test("REST routes", async () => {
    const ana = await person("ana@string.example");
    const headers = { authorization: `Bearer ${ana.key}`, "content-type": "application/json" };
    const created = await send(new Request(`${APP}/api/v1/keys`, { method: "POST", headers, body: JSON.stringify({ name: "rest", scope: "write" }) }));
    expect(created.status).toBe(201);
    const { key, secret } = (await created.json()) as { key: { id: string }; secret: string };
    expect(secret).toStartWith("sk_art_");
    const listed = (await (await send(new Request(`${APP}/api/v1/keys?include_revoked=true`, { headers }))).json()) as { keys: { id: string }[] };
    expect(listed.keys.map((each) => each.id)).toContain(key.id);
    const revoked = await send(new Request(`${APP}/api/v1/keys/${key.id}/revoke`, { method: "POST", headers: { authorization: headers.authorization } }));
    expect(revoked.status).toBe(200);
    expect(((await revoked.json()) as { key: { revoked_at: string | null } }).key.revoked_at).not.toBeNull();
    const again = await send(new Request(`${APP}/api/v1/keys/${key.id}/revoke`, { method: "POST", headers: { authorization: headers.authorization } }));
    expect(again.status).toBe(404);
  });
});
