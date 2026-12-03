import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { TEAM } from "./config";
import { createService, createSession, getUserByEmail, mintAgentKey, mintKey, recordSignIn } from "./identity";
import type { Value } from "./store/store";
import { FakeClerk, sessionCookieFrom } from "./testing/fake_clerk";
import { FakeIssuer } from "./testing/fake_issuer";
import { APP, applyMigrationTo, buildEnv, FakeContext, readOnlyRefused } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
let clerk: FakeClerk;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

beforeEach(async () => {
  env = buildEnv();
  ctx = new FakeContext();
  clerk = await FakeClerk.create();
});

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };

/** Signs in through Clerk, which puts them in the team, and mints them a key of their own. */
async function signIn(email: string, scope: "read" | "write" = "write"): Promise<Person> {
  const name = email.split("@")[0];
  const response = await clerk.signIn(send, { sub: `user_${name}`, email, emailVerified: true, name });
  const cookie = sessionCookieFrom(response);
  const user = await getUserByEmail(env.STORE, email);
  if (!cookie || !user) throw new Error(`${email} did not sign in: ${response.status}`);
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "own", scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, email, cookie, key: secret };
}

/** Nothing names the first admin of a customer's organization, so a test appoints one as an operator would. */
async function appoint(person: Person, organizationID: string): Promise<void> {
  await env.STORE.run("UPDATE organization_members SET role = 'admin' WHERE organization_id = ? AND principal_id = ?", [organizationID, person.id]);
}

/** An admin of the organization by a grant on it, which no tool gives: sharing an organization stops at editor. */
async function grantAdmin(person: Person, organizationID: string): Promise<void> {
  await env.STORE.run("INSERT INTO grants (id, principal_id, resource_type, resource_id, role, granted_by, created_at) VALUES (?, ?, 'org', ?, 'admin', ?, ?)", [
    `grt_admin_${person.id}`,
    person.id,
    organizationID,
    person.id,
    NOW()
  ]);
}

/** A service key that may act for people, as Helpdesk holds. */
async function helpdeskKey(): Promise<string> {
  const helpdesk = await createService(env.STORE, "helpdesk", NOW());
  return (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
}

async function callTool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<ToolResult> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  if (response.status !== 200) return { isError: true, content: [{ text: `HTTP ${response.status}: ${await response.text()}` }] };
  return ((await response.json()) as { result: ToolResult }).result;
}

async function tool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<any> {
  const result = await callTool(secret, name, args, headers);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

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

const page = (path: string, cookie: string) => send(new Request(`${APP}${path}`, { headers: { cookie } }));
const post = (path: string, cookie: string, fields: Record<string, string> = {}) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { cookie, origin: APP }, body: new URLSearchParams(fields) }));

const rows = (sql: string, values: Value[] = []) => env.STORE.query<Record<string, unknown>>(sql, values);
const storedOrganization = async (email: string) => (await getUserByEmail(env.STORE, email))?.organization_id;
const liveMemberships = (principalID: string) =>
  rows("SELECT organization_id, role, invited_by FROM organization_members WHERE principal_id = ? AND removed_at IS NULL", [principalID]);

/** Helpdesk publishes for a person, as it does for customers, who do not publish themselves. */
async function publishFor(helpdesk: string, person: Person, title: string, extra: Record<string, unknown> = {}) {
  return tool(helpdesk, "publish_artifact", { title, html: `<h1>${title}</h1>`, ...extra }, { "x-act-as": person.email });
}

/** Someone outside the team, as someone an admin removed from it is, with a session and a key of their own. */
async function outsider(email: string): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], null, NOW());
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "own", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, email, cookie: `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`, key: secret };
}

const NOT_ADMIN = "needs the admin role";

describe("membership at sign-in", () => {
  test("makes everyone who signs in a member of the team, and the admin rule's admins its admins", async () => {
    const ana = await signIn("ana@string.example");
    const bea = await signIn("bea@example.com");
    const sol = await signIn("sol@example.org");
    expect(await rows("SELECT organization_id, principal_id, role, invited_by, removed_at FROM organization_members ORDER BY created_at")).toEqual([
      { organization_id: "team", principal_id: ana.id, role: "admin", invited_by: null, removed_at: null },
      { organization_id: "team", principal_id: bea.id, role: "member", invited_by: null, removed_at: null },
      { organization_id: "team", principal_id: sol.id, role: "member", invited_by: null, removed_at: null }
    ]);
    expect(await rows("SELECT id, name, settings FROM organizations ORDER BY id")).toEqual([{ id: "team", name: "Team", settings: "{}" }]);
    expect(await rows("SELECT action, organization_id, target_principal_id, result FROM events WHERE action LIKE 'member.%' ORDER BY id")).toEqual([
      { action: "member.join", organization_id: "team", target_principal_id: ana.id, result: "ok" },
      { action: "member.join", organization_id: "team", target_principal_id: bea.id, result: "ok" },
      { action: "member.join", organization_id: "team", target_principal_id: sol.id, result: "ok" }
    ]);
    // Signing in again changes nothing.
    await signIn("bea@example.com");
    expect(await rows("SELECT COUNT(*) AS n FROM events WHERE action LIKE 'member.%'")).toEqual([{ n: 3 }]);
  });

  test("never gives back the team to someone an admin removed from it, until they are invited again", async () => {
    const bea = await signIn("bea@example.com");
    const cara = await signIn("cara@example.com");
    await appoint(bea, TEAM.id);
    await tool(bea.key, "remove_member", { principal: { email: cara.email } });

    await signIn("cara@example.com");
    expect(await storedOrganization(cara.email)).toBeNull();
    expect(await liveMemberships(cara.id)).toEqual([]);

    expect(await tool(bea.key, "invite_member", { email: cara.email })).toMatchObject({ role: "member", invited_by: "bea" });
    expect(await storedOrganization(cara.email)).toBe("team");
    await signIn("cara@example.com");
    expect(await storedOrganization(cara.email)).toBe("team");
    expect(await liveMemberships(cara.id)).toEqual([{ organization_id: "team", role: "member", invited_by: bea.id }]);
  });

  test("an invite puts someone in the team before they first sign in", async () => {
    const helpdesk = await helpdeskKey();
    const bea = await signIn("bea@example.com");
    await appoint(bea, TEAM.id);
    await publishFor(helpdesk, bea, "Roadmap", { visibility: "org" });

    expect(await tool(bea.key, "invite_member", { email: "Zed@Example.com", role: "admin" })).toMatchObject({
      principal: { kind: "user", email: "zed@example.com", name: "zed@example.com" },
      role: "admin",
      admin_by_rule: false,
      invited_by: "bea",
      disabled: false
    });
    expect(await storedOrganization("zed@example.com")).toBe("team");
    const zed = await signIn("zed@example.com");
    expect(await storedOrganization(zed.email)).toBe("team");
    expect((await tool(zed.key, "list_artifacts", { scope: "org" })).artifacts.map((artifact: { title: string }) => artifact.title)).toEqual(["Roadmap"]);
    expect((await tool(zed.key, "list_members", {})).members.map((member: any) => [member.principal.email, member.role])).toEqual([
      ["bea@example.com", "admin"],
      ["zed@example.com", "admin"]
    ]);
  });
});

describe("organization admins", () => {
  test("list, invite, change roles and remove over MCP, REST and /admin", async () => {
    const bea = await signIn("bea@example.com");
    const cara = await signIn("cara@example.com");
    await appoint(bea, TEAM.id);

    const listed = await tool(bea.key, "list_members", {});
    expect(listed.organization).toEqual({ id: "team", name: "Team" });
    expect(listed.members.map((member: any) => [member.principal.email, member.role, member.admin_by_rule])).toEqual([
      ["bea@example.com", "admin", false],
      ["cara@example.com", "member", false]
    ]);

    const invited = await rest(bea.key, "POST", "/api/v1/org/members", { email: "dora@example.com" });
    expect(invited.status).toBe(201);
    const dora = ((await invited.json()) as any).principal;
    expect(await (await rest(bea.key, "PATCH", `/api/v1/org/members/${dora.id}`, { role: "admin" })).json()).toMatchObject({ role: "admin" });
    expect((await rest(bea.key, "GET", "/api/v1/org/members")).status).toBe(200);
    expect(await refusal(bea.key, "set_member_role", { principal: { principal_id: bea.id }, role: "member" })).toBe(
      "You cannot change your own role; another admin of the team can"
    );
    expect(await refusal(bea.key, "remove_member", { principal: { email: bea.email } })).toBe("You cannot remove yourself; another admin of the team can");
    expect(await refusal(bea.key, "remove_member", { principal: { email: "nobody@example.com" } })).toBe("nobody@example.com is not a member of Team");
    expect(await refusal(bea.key, "invite_member", { email: cara.email })).toBe("cara@example.com is already a member of Team");
    const eve = await outsider("eve@example.com");
    await env.STORE.run("UPDATE principals SET disabled_at = ? WHERE id = ?", [NOW(), eve.id]);
    expect(await refusal(bea.key, "invite_member", { email: "eve@example.com" })).toBe(
      "eve@example.com cannot be invited: their account is disabled"
    );
    expect(await rows("SELECT organization_id, result FROM events WHERE action = 'member.invite.denied'")).toEqual([{ organization_id: "team", result: "denied" }]);

    const removed = await rest(bea.key, "DELETE", `/api/v1/org/members/${dora.id}`);
    expect(await removed.json()).toMatchObject({ organization_id: "team", removed: true, principal: { email: "dora@example.com" } });

    const console = await page("/admin", bea.cookie);
    expect(console.status).toBe(200);
    const html = await console.text();
    expect(html).toContain("cara@example.com");
    expect(html).not.toContain("dora@example.com");
    expect(html).toContain('href="/admin"');
    expect((await post("/org/members", bea.cookie, { email: "finn@example.com", role: "member" })).status).toBe(303);
    const finn = await getUserByEmail(env.STORE, "finn@example.com");
    expect((await post(`/org/members/${finn?.id}/role`, bea.cookie, { role: "admin" })).status).toBe(303);
    expect(await liveMemberships(finn?.id ?? "")).toEqual([{ organization_id: "team", role: "admin", invited_by: bea.id }]);

    expect(await rows("SELECT action, organization_id, target_principal_id, actor_kind, CASE WHEN key_id IS NULL THEN 0 ELSE 1 END AS keyed FROM events WHERE action LIKE 'member.%' AND action <> 'member.join' AND result = 'ok' ORDER BY id")).toEqual([
      { action: "member.invite", organization_id: "team", target_principal_id: dora.id, actor_kind: "user", keyed: 1 },
      { action: "member.role", organization_id: "team", target_principal_id: dora.id, actor_kind: "user", keyed: 1 },
      { action: "member.remove", organization_id: "team", target_principal_id: dora.id, actor_kind: "user", keyed: 1 },
      { action: "member.invite", organization_id: "team", target_principal_id: finn?.id, actor_kind: "user", keyed: 0 },
      { action: "member.role", organization_id: "team", target_principal_id: finn?.id, actor_kind: "user", keyed: 0 }
    ]);
  });

  test("removing a member leaves no live grant, key or session behind", async () => {
    const helpdesk = await helpdeskKey();
    const bea = await signIn("bea@example.com");
    const cara = await signIn("cara@example.com");
    const dora = await signIn("dora@example.com");
    const dan = await outsider("dan@example.com");
    await appoint(bea, TEAM.id);

    // Cara holds a role on a page, a folder and the team, and her agent holds one on her own page.
    const plan = await publishFor(helpdesk, bea, "Plan");
    const folder = await tool(bea.key, "create_project", { name: "Launch" });
    await tool(bea.key, "share_resource", { resource_type: "artifact", resource_id: plan.id, principal: { email: cara.email }, role: "viewer" });
    await tool(bea.key, "share_resource", { resource_type: "project", resource_id: folder.id, principal: { email: cara.email }, role: "viewer" });
    await tool(bea.key, "share_resource", { resource_type: "org", resource_id: "team", principal: { email: cara.email }, role: "viewer" });
    const notes = await publishFor(helpdesk, cara, "Cara's notes");
    const caraFolder = await tool(cara.key, "create_project", { name: "Cara's folder" });
    const agent = await tool(cara.key, "create_agent", { name: "Cara's Claude", agent_type: "claude" });
    await tool(cara.key, "share_resource", { resource_type: "artifact", resource_id: notes.id, principal: { principal_id: agent.id }, role: "viewer" });
    const agentKey = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "read", canActAs: false, createdBy: cara.id, expiresAt: null }, NOW());
    // A role on a page of someone outside the team is theirs to keep.
    const elsewhere = await publishFor(helpdesk, dan, "Dan's page");
    await tool(dan.key, "share_resource", { resource_type: "artifact", resource_id: elsewhere.id, principal: { email: cara.email }, role: "viewer" });
    expect((await tool(agentKey?.secret ?? "", "read_artifact", { artifact_id: notes.id })).title).toBe("Cara's notes");
    // While she is in the team, her pages are hers to share or give.
    expect(await (await post(`/org/artifacts/${notes.id}/transfer`, bea.cookie, { email: dora.email })).text()).toContain(
      "cara is still in Team: only the pages of someone who left are transferred"
    );

    expect((await post(`/org/members/${cara.id}/remove`, bea.cookie)).status).toBe(303);

    const holders = [cara.id, agent.id];
    expect(await rows("SELECT resource_type, resource_id FROM grants WHERE principal_id IN (?, ?) AND revoked_at IS NULL", holders)).toEqual([
      { resource_type: "artifact", resource_id: elsewhere.id }
    ]);
    expect(await rows("SELECT COUNT(*) AS n FROM api_keys WHERE principal_id IN (?, ?) AND revoked_at IS NULL", holders)).toEqual([{ n: 0 }]);
    expect(await rows("SELECT COUNT(*) AS n FROM sessions WHERE principal_id = ?", [cara.id])).toEqual([{ n: 0 }]);
    expect(await rows("SELECT CASE WHEN disabled_at IS NULL THEN 0 ELSE 1 END AS disabled FROM principals WHERE id = ?", [agent.id])).toEqual([{ disabled: 1 }]);
    expect(await storedOrganization(cara.email)).toBeNull();
    expect(await rows("SELECT CASE WHEN removed_at IS NULL THEN 0 ELSE 1 END AS removed FROM organization_members WHERE organization_id = 'team' AND principal_id = ?", [cara.id])).toEqual([{ removed: 1 }]);
    expect((await page("/", cara.cookie)).status).toBe(302);
    expect((await callTool(cara.key, "whoami", {})).content[0].text).toContain("HTTP 401");
    expect((await callTool(agentKey?.secret ?? "", "whoami", {})).content[0].text).toContain("HTTP 401");
    // Disabling her agent revokes its key, which agent.disable records.
    expect(await rows("SELECT action, COUNT(*) AS n FROM events WHERE action IN ('grant.revoke', 'key.revoke', 'agent.disable', 'member.remove') GROUP BY action ORDER BY action")).toEqual([
      { action: "agent.disable", n: 1 },
      { action: "grant.revoke", n: 4 },
      { action: "key.revoke", n: 1 },
      { action: "member.remove", n: 1 }
    ]);

    // Signing in again, she is in no team: what she owns there is the team's until an admin transfers it, and the
    // folder she made gives her nothing.
    const back = await signIn("cara@example.com");
    expect(await storedOrganization(cara.email)).toBeNull();
    for (const [name, args] of [
      ["read_artifact", { artifact_id: notes.id }],
      ["update_artifact_settings", { artifact_id: notes.id, visibility: "public" }],
      ["delete_artifact", { artifact_id: notes.id }],
      ["read_project", { project_id: caraFolder.id }]
    ] as const) {
      expect(await refusal(back.key, name, args)).toMatch(/^No such (artifact|project), or you cannot see it$/);
    }
    expect((await tool(back.key, "list_artifacts", { scope: "mine" })).artifacts).toEqual([]);
    expect((await tool(back.key, "read_artifact", { artifact_id: elsewhere.id })).title).toBe("Dan's page");

    // An admin gives what she owns to another member, and never opens it.
    expect(await rows("SELECT owner_id, organization_id, visibility FROM artifacts WHERE id = ?", [notes.id])).toEqual([
      { owner_id: cara.id, organization_id: "team", visibility: "private" }
    ]);
    expect((await page(`/a/${notes.id}`, bea.cookie)).status).toBe(404);
    expect(await (await post(`/org/artifacts/${notes.id}/transfer`, bea.cookie, { email: bea.email })).text()).toContain("An admin cannot take someone else&#39;s page");
    expect(await (await post(`/org/artifacts/${notes.id}/transfer`, bea.cookie, { email: cara.email })).text()).toContain("cara@example.com is not a member of Team");
    expect((await post(`/org/artifacts/${notes.id}/transfer`, bea.cookie, { email: dora.email })).status).toBe(303);
    expect(await rows("SELECT owner_id FROM artifacts WHERE id = ?", [notes.id])).toEqual([{ owner_id: dora.id }]);
    expect((await page(`/a/${notes.id}`, bea.cookie)).status).toBe(404);
    expect((await page(`/a/${notes.id}`, dora.cookie)).status).toBe(200);
    expect(await rows("SELECT organization_id, target_principal_id, detail FROM events WHERE action = 'artifact.transfer'")).toEqual([
      { organization_id: "team", target_principal_id: dora.id, detail: JSON.stringify({ from: cara.id, to: dora.id, principal_id: dora.id, surface: "browser" }) }
    ]);
    expect((await post(`/org/artifacts/${elsewhere.id}/transfer`, bea.cookie, { email: dora.email })).status).toBe(404);
    // A sign-in under way when she was removed cannot put her back in it either.
    await recordSignIn(env.STORE, cara.email, "cara", TEAM.id, NOW());
    expect(await storedOrganization(cara.email)).toBeNull();
  });

  test("revoke the keys that act in the team, and no other", async () => {
    const bea = await signIn("bea@example.com");
    const cara = await signIn("cara@example.com");
    const dan = await outsider("dan@example.com");
    await appoint(bea, TEAM.id);
    const keyOf = async (person: Person) => (await rows("SELECT id FROM api_keys WHERE principal_id = ? ORDER BY created_at DESC LIMIT 1", [person.id]))[0].id as string;

    const html = await (await page("/admin/keys", bea.cookie)).text();
    expect(html).toContain(`/org/keys/${await keyOf(cara)}/revoke`);
    expect(html).not.toContain(`/org/keys/${await keyOf(dan)}/revoke`);
    expect((await post(`/org/keys/${await keyOf(cara)}/revoke`, bea.cookie)).status).toBe(303);
    expect((await callTool(cara.key, "whoami", {})).content[0].text).toContain("HTTP 401");
    expect((await post(`/org/keys/${await keyOf(dan)}/revoke`, bea.cookie)).status).toBe(404);
    expect((await tool(dan.key, "whoami", {})).email).toBe(dan.email);
    expect(await rows(`SELECT organization_id, target_principal_id, ${env.STORE.jsonValue("detail", "api_key_id", "text")} AS key FROM events WHERE action = 'key.revoke'`)).toEqual([
      { organization_id: "team", target_principal_id: cara.id, key: await keyOf(cara) }
    ]);
  });

  test("hold the role through their own session or key, never through an agent, a service acting for them, or a read-only key's writes", async () => {
    const helpdesk = await helpdeskKey();
    const bea = await signIn("bea@example.com");
    const cara = await signIn("cara@example.com");
    await appoint(bea, TEAM.id);
    const reader = (await mintKey(env.STORE, { principalID: bea.id, name: "reader", scope: "read", canActAs: false, createdBy: bea.id, expiresAt: null }, NOW())).secret;
    const agent = await tool(bea.key, "create_agent", { name: "Bea's Claude" });
    const agentKey = (await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "write", canActAs: false, createdBy: bea.id, expiresAt: null }, NOW()))?.secret ?? "";

    expect(await refusal(cara.key, "list_members", {})).toBe("Seeing the members of this team needs the admin role, and you have editor");
    expect(await refusal(agentKey, "list_members", {})).toContain(NOT_ADMIN);
    expect(await refusal(helpdesk, "list_members", {}, { "x-act-as": bea.email })).toContain(NOT_ADMIN);
    expect((await tool(reader, "list_members", {})).members).toHaveLength(2);
    expect((await tool(reader, "list_audit_events", {})).organization.id).toBe("team");
    expect(await refusal(reader, "invite_member", { email: "x@example.com" })).toBe(readOnlyRefused("invite_member"));
    expect((await page("/admin", cara.cookie)).status).toBe(404);
    expect(await (await page("/", cara.cookie)).text()).not.toContain('href="/admin"');
    expect(await (await page("/", bea.cookie)).text()).toContain('href="/admin"');
    expect((await tool(bea.key, "whoami", {})).grants[0]).toEqual({ resource_type: "org", resource_id: "team", name: "team", role: "admin", via: "org", expires_at: null });
    expect((await tool(cara.key, "whoami", {})).grants[0]).toMatchObject({ resource_id: "team", role: "editor" });
  });

  test("hold an admin role a grant on the team gives through their own session or key, never through a service acting for them", async () => {
    const helpdesk = await helpdeskKey();
    const bea = await signIn("bea@example.com");
    const cara = await signIn("cara@example.com");
    // Gus is outside the team, and holds the admin role on it by a grant alone.
    const gus = await outsider("gus@example.com");
    await grantAdmin(bea, TEAM.id);
    await grantAdmin(gus, TEAM.id);
    const ours = { organization_id: "team" };
    for (const person of [bea, gus]) {
      expect((await tool(person.key, "list_members", ours)).members).toHaveLength(2);
      expect((await tool(person.key, "list_audit_events", ours)).organization.id).toBe("team");
      expect((await tool(person.key, "list_grants", { resource_type: "org", resource_id: "team" })).grants).toHaveLength(2);
    }
    // Admin's page admits them as their tools do.
    for (const person of [bea, gus]) expect((await page("/admin", person.cookie)).status).toBe(200);
    expect((await tool(bea.key, "whoami", {})).grants).toContainEqual({ resource_type: "org", resource_id: "team", name: "team", role: "admin", via: "direct", expires_at: null });

    // Through Helpdesk, Bea keeps what her membership gives, and Gus, who is in no team, holds no role on it.
    const forBea = { "x-act-as": bea.email };
    const forGus = { "x-act-as": gus.email };
    for (const [name, args, doing] of [
      ["list_members", ours, "Seeing the members of this team"],
      ["list_audit_events", ours, "Reading the audit log of this team"],
      ["invite_member", { ...ours, email: "new@example.com" }, "Inviting people to this team"],
      ["set_member_role", { ...ours, principal: { email: cara.email }, role: "admin" }, "Changing roles in this team"],
      ["remove_member", { ...ours, principal: { email: cara.email } }, "Removing people from this team"],
      ["share_resource", { resource_type: "org", resource_id: "team", principal: { email: "new@example.com" }, role: "viewer" }, "Sharing this team"],
      ["unshare_resource", { resource_type: "org", resource_id: "team", principal: { email: cara.email } }, "Removing someone from this team"],
      ["list_grants", { resource_type: "org", resource_id: "team" }, "Seeing who this team is shared with"]
    ] as const) {
      expect(await refusal(helpdesk, name, args, forBea)).toBe(`${doing} needs the admin role, and you have editor`);
      expect(await refusal(helpdesk, name, args, forGus)).toBe(`${doing} needs the admin role, and you have no role on it`);
    }
    for (const path of ["/api/v1/org/members?organization_id=team", "/api/v1/org/audit?organization_id=team", "/api/v1/orgs/team/grants"]) {
      for (const headers of [forBea, forGus]) expect({ path, status: (await rest(helpdesk, "GET", path, undefined, headers)).status }).toEqual({ path, status: 403 });
    }
    expect(await rows("SELECT COUNT(*) AS n FROM events WHERE action LIKE 'org.%.denied' AND on_behalf_of = ?", [bea.id])).toEqual([{ n: 11 }]);
    expect(await liveMemberships(cara.id)).toEqual([{ organization_id: "team", role: "member", invited_by: null }]);
    expect((await tool(helpdesk, "whoami", {}, forBea)).grants).toEqual([{ resource_type: "org", resource_id: "team", name: "team", role: "editor", via: "org", expires_at: null }]);
    expect((await tool(helpdesk, "whoami", {}, forGus)).grants).toEqual([]);
  });

  test("a removed member is no member through a service acting for them either", async () => {
    const helpdesk = await helpdeskKey();
    const bea = await signIn("bea@example.com");
    const cara = await signIn("cara@example.com");
    await appoint(bea, TEAM.id);
    await tool(bea.key, "remove_member", { principal: { principal_id: cara.id } });
    expect((await tool(helpdesk, "whoami", {}, { "x-act-as": cara.email })).organization_id).toBeNull();
    expect((await tool(helpdesk, "whoami", {}, { "x-act-as": bea.email })).organization_id).toBe("team");
  });

  test("the admin rule's admins are the team's admins, and the rule's to change", async () => {
    const ana = await signIn("ana@string.example");
    const ben = await signIn("ben@string.example");
    expect((await page("/admin", ana.cookie)).status).toBe(200);
    expect((await tool(ana.key, "list_members", {})).members.map((member: any) => [member.principal.email, member.role, member.admin_by_rule])).toEqual([
      ["ana@string.example", "admin", true],
      ["ben@string.example", "admin", true]
    ]);
    expect(await refusal(ana.key, "set_member_role", { principal: { email: ben.email }, role: "member" })).toBe(
      "ben is an admin by the instance's admin rule (AUTH_ADMIN_RULE), whatever role is set here"
    );
    expect(await refusal(ana.key, "remove_member", { principal: { email: ben.email } })).toBe(
      "ben is an admin here by the instance's admin rule (AUTH_ADMIN_RULE); change the rule first, or disable them on /admin"
    );
    // The team takes members by invite as well as by sign-in.
    expect(await tool(ana.key, "invite_member", { email: "cy@example.com" })).toMatchObject({ role: "member", invited_by: "ana" });
    expect(await (await page("/admin", ana.cookie)).text()).toContain('action="/org/members"');
  });

  test("an admin role a claim gives lasts as long as the claim, and is never stored", async () => {
    const issuer = await FakeIssuer.create({ origin: "https://login.test" });
    env = buildEnv({ AUTH_PROVIDER: "oidc", AUTH_ISSUER: "https://login.test", AUTH_ADMIN_RULE: "claim:groups=artifact-admins" });
    const kim = (groups: string[]) => ({ sub: "sub_kim", email: "kim@example.com", emailVerified: true, name: "Kim", claims: { groups } });
    const cookie = sessionCookieFrom(await issuer.signIn(send, kim(["artifact-admins"]))) ?? "";
    expect((await page("/admin", cookie)).status).toBe(200);
    const user = await getUserByEmail(env.STORE, "kim@example.com");
    expect(await liveMemberships(user?.id ?? "")).toEqual([{ organization_id: "team", role: "member", invited_by: null }]);
    const key = (await mintKey(env.STORE, { principalID: user?.id ?? "", name: "own", scope: "write", canActAs: false, createdBy: user?.id ?? "", expiresAt: null }, NOW())).secret;
    expect(await refusal(key, "list_members", {})).toContain(NOT_ADMIN);
    const without = sessionCookieFrom(await issuer.signIn(send, kim([]))) ?? "";
    expect((await page("/admin", without)).status).toBe(404);
  });

  test("refuse every admin action to anyone but the team's admin, acting through their own session or key", async () => {
    const helpdesk = await helpdeskKey();
    const bea = await signIn("bea@example.com");
    const cara = await signIn("cara@example.com");
    const dora = await signIn("dora@example.com");
    await appoint(bea, TEAM.id);
    const agent = await tool(bea.key, "create_agent", { name: "Bea's Claude" });
    const agentKey = (await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "write", canActAs: false, createdBy: bea.id, expiresAt: null }, NOW()))?.secret ?? "";
    const page42 = await publishFor(helpdesk, dora, "Dora's page");
    const doraKey = (await rows("SELECT id FROM api_keys WHERE principal_id = ?", [dora.id]))[0].id as string;

    for (const [path, fields] of [
      [`/org/members/${dora.id}/role`, { role: "admin" }],
      [`/org/members/${dora.id}/remove`, {}],
      [`/org/keys/${doraKey}/revoke`, {}],
      [`/org/artifacts/${page42.id}/transfer`, { email: cara.email }],
      ["/org/members", { email: "new@example.com", role: "member" }]
    ] as const) {
      expect({ path, status: (await post(path, cara.cookie, fields)).status }).toEqual({ path, status: 403 });
    }
    expect((await page("/admin", cara.cookie)).status).toBe(404);
    for (const path of ["/admin/audit", "/admin/audit.csv"]) expect({ path, status: (await page(path, cara.cookie)).status }).toEqual({ path, status: 403 });

    expect(await refusal(bea.key, "invite_member", { email: "x@example.com", organization_id: "77" })).toBe("organization_id is team here, or left out");
    const asBea = { "x-act-as": bea.email };
    for (const [name, args] of [
      ["remove_member", { principal: { email: cara.email } }],
      ["set_member_role", { principal: { email: cara.email }, role: "admin" }],
      ["list_audit_events", {}]
    ] as const) {
      expect(await refusal(agentKey, name, args)).toContain(NOT_ADMIN);
      expect(await refusal(helpdesk, name, args, asBea)).toContain(NOT_ADMIN);
    }
    expect(await liveMemberships(cara.id)).toEqual([{ organization_id: "team", role: "member", invited_by: null }]);

    // A page in the trash is not transferred, though its owner left.
    await tool(helpdesk, "delete_artifact", { artifact_id: page42.id }, { "x-act-as": dora.email });
    await tool(bea.key, "remove_member", { principal: { email: dora.email } });
    expect((await post(`/org/artifacts/${page42.id}/transfer`, bea.cookie, { email: cara.email })).status).toBe(404);
  });
});

describe("the audit log", () => {

  const FROM = { "user-agent": "claude-code/2.1.0", "cf-connecting-ip": "203.0.113.7", "cf-ray": "8d1f2e3a4b5c-LHR", "x-client-name": "Claude Code\u0007 on Ana's laptop" };

  test("records every MCP call that writes or reads an artifact with its key, actor kind, sponsor, surface and request", async () => {
    const ana = await signIn("ana@string.example");
    const folder = await tool(ana.key, "create_project", { name: "Reports" });
    const agent = await tool(ana.key, "create_agent", { name: "Ana's Claude", agent_type: "claude" });
    await tool(ana.key, "share_resource", { resource_type: "project", resource_id: folder.id, principal: { principal_id: agent.id }, role: "editor" });
    const minted = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null }, NOW());
    const key = minted?.secret ?? "";
    const hidden = await tool(ana.key, "publish_artifact", { title: "Ana's draft", html: "<p>draft</p>" });

    const report = await tool(key, "publish_artifact", { title: "Weekly", html: "<p>numbers</p>", project_id: folder.id }, FROM);
    await tool(key, "read_artifact", { artifact_id: report.id }, FROM);
    await tool(key, "diff_versions", { artifact_id: report.id, from: 1, to: 1 }, FROM);
    expect(await refusal(key, "read_artifact", { artifact_id: hidden.id }, FROM)).toBe(
      `No such artifact, or you cannot see it. The person who made this agent can give it a role on artifact ${hidden.id} at ${APP}/agents/${agent.id}`
    );
    await tool(key, "list_artifacts", {}, FROM);
    await tool(key, "whoami", {}, FROM);

    const recorded = await rows(
      `SELECT action, artifact_id, organization_id, project_id, result, deny_reason, key_id, actor_kind, sponsor_id, client_name, ip, user_agent, request_id
       FROM events WHERE actor_id = ? ORDER BY id`,
      [agent.id]
    );
    const common = { organization_id: "team", key_id: minted?.id, actor_kind: "agent", sponsor_id: ana.id, client_name: "Claude Code on Ana's laptop", ip: "203.0.113.7", user_agent: "claude-code/2.1.0", request_id: "8d1f2e3a4b5c-LHR" };
    expect(recorded).toEqual([
      { action: "artifact.create", artifact_id: report.id, project_id: folder.id, result: "ok", deny_reason: null, ...common },
      { action: "artifact.read", artifact_id: report.id, project_id: folder.id, result: "ok", deny_reason: null, ...common },
      { action: "artifact.read", artifact_id: report.id, project_id: folder.id, result: "ok", deny_reason: null, ...common },
      { action: "artifact.read.denied", artifact_id: hidden.id, project_id: "prj_default_team", result: "denied", deny_reason: "No such artifact, or you cannot see it", ...common }
    ]);

    const log = await tool(ana.key, "list_audit_events", { actor: ana.email, action: "artifact.*" });
    expect(log.events.map((event: any) => [event.action, event.actor.name, event.sponsor?.email ?? null])).toEqual([
      ["artifact.read.denied", "Ana's Claude", "ana@string.example"],
      ["artifact.read", "Ana's Claude", "ana@string.example"],
      ["artifact.read", "Ana's Claude", "ana@string.example"],
      ["artifact.create", "Ana's Claude", "ana@string.example"],
      ["artifact.create", "ana", null]
    ]);
    expect(log.events[3]).toMatchObject({
      result: "ok",
      actor: { id: agent.id, kind: "agent", name: "Ana's Claude", email: null },
      key: { id: minted?.id, name: "laptop" },
      surface: "mcp",
      artifact: { id: report.id, title: "Weekly" },
      project: { id: folder.id, name: "Reports" },
      client_name: "Claude Code on Ana's laptop",
      ip: "203.0.113.7",
      request_id: "8d1f2e3a4b5c-LHR"
    });
    // A request with no ray of its own gets a random id.
    await tool(ana.key, "read_artifact", { artifact_id: hidden.id });
    expect((await rows("SELECT request_id FROM events ORDER BY id DESC LIMIT 1"))[0].request_id).toStartWith("req_");
  });

  test("filters and pages, and its CSV holds exactly what the filter matches", async () => {
    const ana = await signIn("ana@string.example");
    const formula = await tool(ana.key, "publish_artifact", { title: "=HYPERLINK(\"https://evil.example\")", html: "<p>x</p>" });
    for (const visibility of ["org", "private", "public"]) await tool(ana.key, "update_artifact_settings", { artifact_id: formula.id, visibility });
    await tool(ana.key, "read_artifact", { artifact_id: formula.id });

    const filter = { action: "artifact.*", artifact_id: formula.id };
    const seen: number[] = [];
    let cursor: string | undefined;
    do {
      const page: any = await tool(ana.key, "list_audit_events", { ...filter, limit: 2, cursor });
      expect(page.events.length).toBeLessThanOrEqual(2);
      seen.push(...page.events.map((event: { id: number }) => event.id));
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(5);
    expect([...seen].sort((a, b) => b - a)).toEqual(seen);

    const download = await page(`/admin/audit.csv?${new URLSearchParams(filter)}`, ana.cookie);
    expect(download.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(download.headers.get("content-disposition")).toMatch(/^attachment; filename="audit-team-\d{4}-\d{2}-\d{2}\.csv"$/);
    const lines = (await download.text()).trimEnd().split("\r\n");
    expect(lines[0]).toStartWith("id,at,action,result,deny_reason,actor,actor_kind,");
    expect(lines.slice(1).map((line) => Number(line.split(",")[0]))).toEqual(seen);
    expect(lines[1]).toContain(`'=HYPERLINK(""https://evil.example"")`);

    const settings = await tool(ana.key, "list_audit_events", { action: "artifact.settings" });
    expect(settings.events.map((event: any) => event.detail.visibility)).toEqual(["public", "private", "org"]);
    expect((await tool(ana.key, "list_audit_events", { result: "denied" })).events).toEqual([]);
    expect((await tool(ana.key, "list_audit_events", { since: "2999-01-01" })).events).toEqual([]);
    const today = NOW().slice(0, 10);
    expect((await tool(ana.key, "list_audit_events", { ...filter, since: today, until: today })).events).toHaveLength(5);
    expect((await tool(ana.key, "list_audit_events", { actor: "nobody@example.com" })).events).toEqual([]);
    expect(await refusal(ana.key, "list_audit_events", { since: "last week" })).toBe("since must be a date such as 2026-10-19 or a time such as 2026-10-19T12:00:00Z");
    // A prefix is taken literally and in its own case, past the 50 bytes D1 takes in a LIKE pattern too.
    const actions = async (action: string) => (await tool(ana.key, "list_audit_events", { action })).events.map((event: { action: string }) => event.action);
    expect(await actions("artifact.re*")).toEqual(["artifact.read"]);
    for (const action of ["artifact.r_ad*", "artifact.%*", "ARTIFACT.*", `artifact.${"x".repeat(40)}*`, `${"文".repeat(17)}*`]) {
      expect({ action, found: await actions(action) }).toEqual({ action, found: [] });
    }
    const tooLong = "action is longer than 50 characters";
    for (const filter of [{ action: `artifact.${"x".repeat(41)}*` }, { action: `artifact.${"x".repeat(51)}` }, { actor: "nobody@example.com", action: "x".repeat(51) }]) {
      expect({ filter, refused: await refusal(ana.key, "list_audit_events", filter) }).toEqual({ filter, refused: tooLong });
    }
    const long = new URLSearchParams({ action: `artifact.${"x".repeat(41)}*` });
    const viaREST = await rest(ana.key, "GET", `/api/v1/org/audit?${long}`);
    expect(viaREST.status).toBe(400);
    expect(await viaREST.json()).toEqual({ error: { message: tooLong } });
    for (const path of [`/admin/audit?${long}`, `/admin/audit.csv?${long}`]) {
      const refused = await page(path, ana.cookie);
      expect({ path, status: refused.status }).toEqual({ path, status: 400 });
      expect(await refused.text()).toContain(tooLong);
    }

    const html = await (await page(`/admin/audit?${new URLSearchParams({ action: "artifact.settings" })}`, ana.cookie)).text();
    expect(html).toContain("artifact.settings");
    expect(html).not.toContain("artifact.read");
    expect(html).toContain(`/admin/audit.csv?action=artifact.settings`);
  });
});

describe("before migration 0011", () => {
  test("events keep their shape, nothing is a member, the team's pages and tools are not enabled yet, and the migration catches up", async () => {
    env = buildEnv({}, "0011_organizations_audit.sql");
    const ana = await signIn("ana@string.example");
    const bea = await signIn("bea@example.com");
    const published = await tool(ana.key, "publish_artifact", { title: "Before", html: "<p>before</p>" });
    await tool(ana.key, "read_artifact", { artifact_id: published.id });
    expect(await rows("SELECT action FROM events ORDER BY id")).toEqual([{ action: "artifact.create" }]);
    expect(await env.STORE.hasTable("organization_members")).toBe(false);
    const notEnabled = "Teams are not enabled yet: this server's database is waiting for migration 0011_organizations_audit.sql";
    expect(await refusal(ana.key, "list_members", {})).toBe(notEnabled);
    expect(await refusal(ana.key, "list_audit_events", {})).toBe(notEnabled);
    expect(await (await page("/admin", ana.cookie)).text()).toContain("Starts once a person applies <code>migrations/0011_organizations_audit.sql</code>.");
    expect((await tool(bea.key, "whoami", {})).grants[0]).toMatchObject({ resource_id: "team", role: "editor" });

    await applyMigrationTo(env.STORE, "0011_organizations_audit.sql");
    const members = await rows("SELECT organization_id, principal_id, role FROM organization_members");
    expect(members).toHaveLength(2);
    expect(members).toEqual(
      expect.arrayContaining([
        { organization_id: "team", principal_id: ana.id, role: "member" },
        { organization_id: "team", principal_id: bea.id, role: "member" }
      ])
    );
    expect(await rows("SELECT id, name FROM organizations ORDER BY id")).toEqual([{ id: "team", name: "team" }]);
    expect(await rows("SELECT action, organization_id, project_id, result, CASE WHEN key_id IS NULL THEN 0 ELSE 1 END AS keyed, actor_kind FROM events")).toEqual([
      { action: "artifact.create", organization_id: "team", project_id: "prj_default_team", result: "ok", keyed: 1, actor_kind: "user" }
    ]);
    await tool(ana.key, "read_artifact", { artifact_id: published.id });
    // An admin by the rule becomes the team's admin at their next sign-in.
    await signIn(ana.email);
    expect((await tool(ana.key, "list_audit_events", {})).events.map((event: any) => event.action)).toEqual(["artifact.read", "artifact.create"]);
  });
});
