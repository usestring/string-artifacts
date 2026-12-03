import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig, TEAM, type Env } from "./config";
import { createService, createSession, getUserByEmail, mintAgentKey, mintKey, recordSignIn } from "./identity";
import { notify } from "./notifications";
import { FakeClerk, sessionCookieFrom } from "./testing/fake_clerk";
import { APP, buildEnv, FakeContext, readOnlyRefused, type TestEnv } from "./testing/fakes";
import { FakeMailer } from "./testing/fake_services";
import worker from "./worker";

let env: TestEnv;
let ctx: FakeContext;
let clerk: FakeClerk;
let mailer: FakeMailer;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();
const DAY = 86_400_000;

/** buildEnv's settings, with one owner, named in another case than she signs in with. */
async function setUp(overrides: Partial<Env> = {}): Promise<void> {
  mailer = new FakeMailer();
  env = buildEnv({ AUTH_OWNERS: "Lena@string.example", MAILER: mailer, ...overrides });
  ctx = new FakeContext();
  clerk = await FakeClerk.create();
}

beforeEach(() => setUp());

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };

/** Signs in through Clerk, which records the membership that makes staff the team's admins. */
async function signIn(email: string, scope: "read" | "write" = "write"): Promise<Person> {
  const name = email.split("@")[0];
  const response = await clerk.signIn(send, { sub: `user_${name}`, email, emailVerified: true, name });
  const cookie = sessionCookieFrom(response);
  const user = await getUserByEmail(env.STORE, email);
  if (!cookie || !user) throw new Error(`${email} did not sign in: ${response.status}`);
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "own", scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, email, cookie, key: secret };
}

/** Someone outside the team, as someone an admin removed from it is, with a session and a key of their own. */
async function outsider(email: string): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], null, NOW());
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "own", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, email, cookie: `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`, key: secret };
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

async function refused(call: Promise<ToolResult>): Promise<string> {
  const result = await call;
  expect(result.isError).toBe(true);
  return result.content[0].text;
}

const asOwner = (secret: string, id: string, email: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  callTool(secret, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email }, role: "viewer", as_owner: true, ...extra }, headers);

const publish = (person: Person, title: string, visibility: "private" | "org") => tool(person.key, "publish_artifact", { title, html: `<h1>${title}</h1>`, visibility });
const opens = async (person: Person, id: string) => !(await callTool(person.key, "read_artifact", { artifact_id: id })).isError;
const page = (path: string, cookie: string) => send(new Request(`${APP}${path}`, { headers: { cookie } }));
const post = (path: string, cookie: string, fields: Record<string, string>) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { cookie, origin: APP }, body: new URLSearchParams(fields) }));

const NO_SUCH_ARTIFACT = "No such artifact, or you cannot see it";
const NOT_OWNER = "as_owner is for owners only: an admin of its team whom AUTH_OWNERS names, through their own session or key";
const OTHER_TEAM = "An owner shares only the pages of the team they administer";

describe("an owner's override", () => {
  test("shares a private page of their team they hold no role on, with someone else or themselves, as a grant like any other", async () => {
    const lena = await signIn("lena@string.example");
    const jo = await signIn("jo@string.example");
    const cara = await signIn("cara@client.example");
    const brief = await publish(jo, "Client brief", "private");
    // Being an owner opens nothing by itself.
    expect([await opens(lena, brief.id), await opens(cara, brief.id)]).toEqual([false, false]);

    expect((await asOwner(lena.key, brief.id, cara.email)).structuredContent).toMatchObject({
      resource_type: "artifact",
      resource_id: brief.id,
      principal: { id: cara.id, email: cara.email },
      role: "viewer",
      granted_by: "lena"
    });
    expect([await opens(lena, brief.id), await opens(cara, brief.id)]).toEqual([false, true]);
    // Giving themselves a role is how an owner opens it.
    const until = new Date(Date.now() + 30 * DAY).toISOString();
    await asOwner(lena.key, brief.id, lena.email, { expires_at: until });
    expect(await opens(lena, brief.id)).toBe(true);

    const events = await env.STORE.query<{ organization_id: string; target_principal_id: string; detail: string }>(
      "SELECT organization_id, target_principal_id, detail FROM events WHERE action = 'grant.create' ORDER BY id"
    );
    expect(events.map((event) => [event.organization_id, event.target_principal_id, JSON.parse(event.detail).override, JSON.parse(event.detail).expires_at])).toEqual([
      [TEAM.id, cara.id, "owner", null],
      [TEAM.id, lena.id, "owner", until]
    ]);

    // The page's owner hears of each; whoever got a role hears of theirs, and nobody of what they did themselves.
    await notify(assertConfig(env), new Date(), Date.now() + 30_000);
    expect(mailer.sent.map((mail) => [mail.to, mail.subject]).sort()).toEqual([
      ["cara@client.example", "lena shared “Client brief” with you as viewer"],
      ["jo@string.example", "lena used the owner override to share “Client brief” with cara as viewer"],
      ["jo@string.example", "lena used the owner override to share “Client brief” with themselves as viewer"]
    ]);

    // Revoke and expiry work as for any grant: the page's owner removes one, and the other lapses.
    await tool(jo.key, "unshare_resource", { resource_type: "artifact", resource_id: brief.id, principal: { email: cara.email } });
    await env.STORE.run("UPDATE grants SET expires_at = ? WHERE principal_id = ? AND revoked_at IS NULL", ["2000-01-01T00:00:00.000Z", lena.id]);
    expect([await opens(lena, brief.id), await opens(cara, brief.id)]).toEqual([false, false]);
  });

  test("is only for a person AUTH_OWNERS names, through their own session or key, on their own team's pages", async () => {
    const lena = await signIn("lena@string.example");
    const rowan = await signIn("rowan@string.example");
    const jo = await signIn("jo@string.example");
    const cara = await outsider("cara@client.example");
    const brief = await publish(jo, "Client brief", "private");
    const plan = await publish(jo, "Team plan", "org");

    // An admin AUTH_OWNERS leaves out: a private page stays missing to them, and one they see is not theirs to share.
    expect(await refused(asOwner(rowan.key, brief.id, rowan.email))).toBe(NO_SUCH_ARTIFACT);
    expect(await refused(asOwner(rowan.key, plan.id, cara.email))).toBe(NOT_OWNER);

    // Not through the owner's agent, though she gave it a role on the page, nor a service acting for her.
    await asOwner(lena.key, plan.id, lena.email);
    const agent = await tool(lena.key, "create_agent", { name: "Lena's Claude", agent_type: "claude" });
    await tool(lena.key, "share_resource", { resource_type: "artifact", resource_id: plan.id, principal: { principal_id: agent.id }, role: "viewer" });
    const agentKey = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "write", canActAs: false, createdBy: lena.id, expiresAt: null }, NOW());
    expect(await refused(asOwner(agentKey?.secret ?? "", plan.id, cara.email))).toBe(NOT_OWNER);
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW());
    expect(await refused(asOwner(delegated.secret, plan.id, cara.email, {}, { "x-act-as": lena.email }))).toBe(NOT_OWNER);
    const readKey = await mintKey(env.STORE, { principalID: lena.id, name: "read", scope: "read", canActAs: false, createdBy: lena.id, expiresAt: null }, NOW());
    expect(await refused(asOwner(readKey.secret, plan.id, cara.email))).toBe(readOnlyRefused("share_resource"));

    // A page of someone outside the team: missing while she cannot see it, and refused once its owner shares it with her.
    const theirs = await tool(delegated.secret, "publish_artifact", { title: "Their notes", html: "x" }, { "x-act-as": cara.email });
    expect(await refused(asOwner(lena.key, theirs.id, lena.email))).toBe(NO_SUCH_ARTIFACT);
    await tool(cara.key, "share_resource", { resource_type: "artifact", resource_id: theirs.id, principal: { email: lena.email }, role: "viewer" });
    expect(await refused(asOwner(lena.key, theirs.id, rowan.email))).toBe(OTHER_TEAM);

    // A page only, never a folder or the team.
    const folder = await tool(jo.key, "create_project", { name: "Clients" });
    expect(await refused(asOwner(lena.key, folder.id, cara.email, { resource_type: "project" }))).toBe("as_owner shares an artifact, not a project or a team");

    expect([await opens(cara, brief.id), await opens(cara, plan.id), await opens(rowan, theirs.id)]).toEqual([false, false, false]);
    const denied = await env.STORE.query<{ deny_reason: string }>("SELECT deny_reason FROM events WHERE action = 'artifact.share.denied' ORDER BY id");
    expect(denied.map((event) => event.deny_reason)).toEqual([NO_SUCH_ARTIFACT, NOT_OWNER, NOT_OWNER, NOT_OWNER, NO_SUCH_ARTIFACT, OTHER_TEAM]);
  });

  test("is on Admin's Pages next to Transfer for owners only, and the audit log marks each use", async () => {
    const lena = await signIn("lena@string.example");
    const rowan = await signIn("rowan@string.example");
    const jo = await signIn("jo@string.example");
    const cara = await signIn("cara@client.example");
    const brief = await publish(jo, "Client brief", "private");
    const form = `action="/org/artifacts/${brief.id}/share"`;
    expect(await (await page("/admin/pages", lena.cookie)).text()).toContain(form);
    expect(await (await page("/admin/pages", rowan.cookie)).text()).not.toContain(form);

    expect((await post(`/org/artifacts/${brief.id}/share`, rowan.cookie, { email: cara.email, role: "viewer", expires_at: "" })).status).toBe(404);
    expect(await opens(cara, brief.id)).toBe(false);
    const shared = await post(`/org/artifacts/${brief.id}/share`, lena.cookie, { email: cara.email, role: "commenter", expires_at: "2099-01-01T09:30" });
    expect([shared.status, shared.headers.get("location")]).toEqual([303, "/admin/pages"]);
    expect(await opens(cara, brief.id)).toBe(true);
    expect((await tool(jo.key, "list_grants", { resource_type: "artifact", resource_id: brief.id })).grants).toMatchObject([
      { principal: { email: cara.email }, role: "commenter", expires_at: "2099-01-01T09:30:00.000Z", granted_by: "lena" }
    ]);
    expect(await (await page("/admin/audit", lena.cookie)).text()).toContain("Owner override");
  });

  test("gives a member AUTH_OWNERS names who is not an admin nothing", async () => {
    await setUp({ AUTH_OWNERS: "lena@string.example, mia@example.com" });
    const lena = await signIn("lena@string.example");
    const mia = await signIn("mia@example.com");
    const jo = await signIn("jo@string.example");
    const brief = await publish(jo, "Client brief", "private");
    const plan = await publish(jo, "Team plan", "org");

    await asOwner(lena.key, brief.id, lena.email);
    expect(await opens(lena, brief.id)).toBe(true);
    // One team's refusals say team where others say organization.
    expect(await refused(asOwner(mia.key, plan.id, mia.email))).toBe(NOT_OWNER.replace("its organization", "its team"));
    const form = `action="/org/artifacts/${plan.id}/share"`;
    expect(await (await page("/admin/pages", lena.cookie)).text()).toContain(form);
    expect(await (await page("/admin/pages", jo.cookie)).text()).not.toContain(form);
  });
});
