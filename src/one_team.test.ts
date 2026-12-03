import { beforeEach, describe, expect, test } from "bun:test";

import { assertConfig, type Env } from "./config";
import { createService, getUserByEmail, mintKey } from "./identity";
import { saveRegisteredClient } from "./oauth/clients";
import { issueTokens } from "./oauth/tokens";
import type { Value } from "./store/store";
import { FakeClerk, sessionCookieFrom } from "./testing/fake_clerk";
import { APP, buildEnv, FakeContext, type TestEnv } from "./testing/fakes";
import worker from "./worker";

/** An admin the rule names by email, so the team's first member is its admin. */
const OWNER_BY_EMAIL: Partial<Env> = { AUTH_ADMIN_RULE: "emails:owner@example.com" };
const NOW = () => new Date().toISOString();
/** "organization" as prose, where identifiers such as organization_id and export_organization keep the word. */
const PROSE = /(?<![\w-])organi[sz]ations?(?![\w-])/i;

let env: TestEnv;
let ctx: FakeContext;
let clerk: FakeClerk;
const send = (request: Request) => worker.fetch(request, env, ctx);

beforeEach(async () => {
  env = buildEnv(OWNER_BY_EMAIL);
  ctx = new FakeContext();
  clerk = await FakeClerk.create();
});

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };

/** Signs in through Clerk and mints the person a key of their own. */
async function signIn(email: string): Promise<Person> {
  const name = email.split("@")[0];
  const response = await clerk.signIn(send, { sub: `user_${name}`, email, emailVerified: true, name });
  const cookie = sessionCookieFrom(response);
  const user = await getUserByEmail(env.STORE, email);
  if (!cookie || !user) throw new Error(`${email} did not sign in: ${response.status}`);
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "own", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, email, cookie, key: secret };
}

async function helpdeskKey(): Promise<string> {
  const helpdesk = await createService(env.STORE, "helpdesk", NOW());
  return (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
}

function rpc(secret: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })
  );
}

async function callTool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<ToolResult> {
  const response = await rpc(secret, "tools/call", { name, arguments: args }, headers);
  if (response.status !== 200) return { isError: true, content: [{ text: `HTTP ${response.status}: ${await response.text()}` }] };
  return ((await response.json()) as { result: ToolResult }).result;
}

async function tool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<any> {
  const result = await callTool(secret, name, args, headers);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

const page = (path: string, cookie: string) => send(new Request(`${APP}${path}`, { headers: { cookie } }));
const text = async (path: string, cookie: string) => (await page(path, cookie)).text();
const post = (path: string, cookie: string, fields: Record<string, string> = {}) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { cookie, origin: APP }, body: new URLSearchParams(fields) }));
const rows = (sql: string, values: Value[] = []) => env.STORE.query<Record<string, unknown>>(sql, values);
const nav = (html: string) => html.match(/<nav>(.*?)<\/nav>/s)?.[1] ?? "";
const words = (html: string) => html.replace(/<[^>]+>/g, " ");

describe("one team", () => {
  test("everyone who signs in joins it", async () => {
    const owner = await signIn("owner@example.com");
    const bea = await signIn("bea@example.org");
    const sol = await signIn("sol@example.net");
    expect(await rows("SELECT id, name FROM organizations")).toEqual([{ id: "team", name: "Team" }]);
    expect(await rows("SELECT principal_id, role FROM organization_members WHERE organization_id = 'team' AND removed_at IS NULL ORDER BY created_at")).toEqual([
      { principal_id: owner.id, role: "admin" },
      { principal_id: bea.id, role: "member" },
      { principal_id: sol.id, role: "member" }
    ]);
    expect(await rows("SELECT DISTINCT organization_id FROM principals WHERE kind = 'user'")).toEqual([{ organization_id: "team" }]);
    expect(await tool(bea.key, "whoami", {})).toMatchObject({ organization_id: "team" });

    const shared = await tool(owner.key, "publish_artifact", { title: "Plan", html: "<h1>Plan</h1>", visibility: "org" });
    expect(await rows("SELECT organization_id FROM artifacts WHERE id = ?", [shared.id])).toEqual([{ organization_id: "team" }]);
    expect((await tool(sol.key, "list_artifacts", { scope: "org" })).artifacts.map((artifact: { title: string }) => artifact.title)).toEqual(["Plan"]);
  });

  test("the header names no organization, and Admin holds the team's tabs", async () => {
    const owner = await signIn("owner@example.com");
    const bea = await signIn("bea@example.org");
    const home = await text("/", owner.cookie);
    expect(nav(home)).toContain('href="/admin"');
    expect(nav(home)).not.toContain('href="/org"');
    expect(words(home)).not.toMatch(PROSE);

    const admin = await text("/admin", owner.cookie);
    for (const [href, label] of [["/admin", "Team"], ["/admin/folders", "Folders"], ["/admin/keys", "Keys"], ["/admin/pages", "Pages"], ["/admin/analytics", "Analytics"], ["/admin/audit", "Audit"]]) {
      expect(admin).toContain(`<a href="${href}"${href === "/admin" ? ' aria-current="page"' : ""}>${label}</a>`);
    }
    expect(admin).toContain("bea@example.org");
    expect(admin).toContain('action="/org/members"');
    for (const path of ["/admin", "/admin/folders", "/admin/keys", "/admin/pages", "/admin/analytics", "/admin/audit", "/admin/webhooks", "/about"]) {
      const response = await page(path, owner.cookie);
      expect({ path, status: response.status }).toEqual({ path, status: 200 });
      expect({ path, prose: words(await response.text()).match(PROSE)?.[0] ?? null }).toEqual({ path, prose: null });
    }
    expect(await text("/admin/keys", owner.cookie)).toContain("<h2>Service accounts</h2>");
    expect(await text("/admin/pages", owner.cookie)).toContain("<h2>Abuse reports</h2>");

    expect(nav(await text("/", bea.cookie))).not.toContain('href="/admin"');
    expect((await page("/admin", bea.cookie)).status).toBe(404);
  });

  test("a member made admin gets the team's tabs, and the instance's stay with the admin rule", async () => {
    const owner = await signIn("owner@example.com");
    const bea = await signIn("bea@example.org");
    await tool(owner.key, "set_member_role", { principal: { email: bea.email }, role: "admin" });

    expect(nav(await text("/", bea.cookie))).toContain('href="/admin"');
    expect(await text("/admin", bea.cookie)).toContain('action="/org/members"');
    const keys = await text("/admin/keys", bea.cookie);
    expect(keys).toContain("<h2>API keys</h2>");
    expect(keys).not.toContain("Service accounts");
    expect(await text("/admin/pages", bea.cookie)).not.toContain("Abuse reports");
    expect((await post("/admin/services", bea.cookie, { name: "sneaky" })).status).toBe(404);
  });

  test("Admin's forms come back to Admin", async () => {
    const owner = await signIn("owner@example.com");
    const invited = await post("/org/members", owner.cookie, { email: "cy@example.org", role: "member" });
    expect({ status: invited.status, location: invited.headers.get("location") }).toEqual({ status: 303, location: "/admin" });
    expect(await rows("SELECT p.email FROM organization_members m JOIN principals p ON p.id = m.principal_id WHERE m.organization_id = 'team' AND m.invited_by IS NOT NULL")).toEqual([
      { email: "cy@example.org" }
    ]);
  });

  test("X-Act-As acts in the team for its members", async () => {
    await signIn("owner@example.com");
    const bea = await signIn("bea@example.org");
    const helpdesk = await helpdeskKey();
    const published = await tool(helpdesk, "publish_artifact", { title: "For Bea", html: "<p>hi</p>", visibility: "org" }, { "x-act-as": bea.email });
    expect(await rows("SELECT organization_id FROM artifacts WHERE id = ?", [published.id])).toEqual([{ organization_id: "team" }]);
    // Someone who never signed in, nor was invited, is not in the team, whoever acts for them.
    expect(await tool(helpdesk, "whoami", {}, { "x-act-as": "zed@example.org" })).toMatchObject({ email: "zed@example.org", organization_id: null });
    expect(await rows("SELECT id FROM organizations")).toEqual([{ id: "team" }]);
  });

  test("an OAuth connection is refused X-Act-As", async () => {
    const owner = await signIn("owner@example.com");
    const config = assertConfig(env);
    await saveRegisteredClient(config, { client_id: "client", client_name: "Client", client_uri: null, redirect_uris: ["http://127.0.0.1/callback"] }, new Date());
    const connection = await mintKey(env.STORE, { principalID: owner.id, name: "Client", scope: "write", canActAs: false, createdBy: owner.id, expiresAt: null, clientID: "client" }, NOW());
    const { statements, response } = await issueTokens({ id: connection.id, scope: "write", expires_at: null }, new Date());
    await env.STORE.batch(statements);
    const refused = await rpc(response.access_token, "tools/call", { name: "whoami", arguments: {} }, { "x-act-as": "bea@example.org" });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: { message: "X-Act-As is refused on an OAuth connection" } });
  });

  test("organization_id takes only the team's id", async () => {
    const owner = await signIn("owner@example.com");
    expect((await callTool(owner.key, "list_members", { organization_id: "42" })).content[0].text).toBe("organization_id is team here, or left out");
    expect(await tool(owner.key, "list_members", { organization_id: "team" })).toMatchObject({ organization: { id: "team", name: "Team" } });
  });

  test("tools, instructions and refusals say team, never organization", async () => {
    await signIn("owner@example.com");
    const bea = await signIn("bea@example.org");
    const initialized = (await (await rpc(bea.key, "initialize", { protocolVersion: "2025-06-18" })).json()) as { result: { instructions: string } };
    expect(initialized.result.instructions).not.toMatch(PROSE);
    expect(initialized.result.instructions).toContain("A team's admins export it with export_organization");
    const listed = (await (await rpc(bea.key, "tools/list")).json()) as { result: { tools: { name: string; title: string; description: string }[] } };
    const spoken = listed.result.tools.flatMap((item) => [item.title, item.description, ...JSON.stringify(item).match(/"description":"[^"]*"/g)!]);
    expect(spoken.filter((line) => PROSE.test(line))).toEqual([]);
    expect(listed.result.tools.map((item) => item.name)).toContain("export_organization");

    const refusal = (await callTool(bea.key, "list_members", {})).content[0].text;
    expect(refusal).toContain("this team");
    expect(refusal).not.toMatch(PROSE);
  });

  test("a page published with no key lands in the team once a member claims it", async () => {
    env = buildEnv({ ...OWNER_BY_EMAIL, KEYLESS_PUBLISH: "true" });
    const owner = await signIn("owner@example.com");
    const published = await send(
      new Request(`${APP}/api/v1/unclaimed`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
        body: JSON.stringify({ title: "Draft", html: "<h1>Draft</h1>" })
      })
    );
    expect(published.status).toBe(201);
    const claim = new URL(((await published.json()) as { claim_url: string }).claim_url).pathname;
    const claimed = await post(claim, owner.cookie);
    expect(claimed.status).toBe(303);
    expect(await rows("SELECT owner_id, organization_id FROM artifacts")).toEqual([{ owner_id: owner.id, organization_id: "team" }]);
    expect(await rows("SELECT id FROM organizations")).toEqual([{ id: "team" }]);
  });
});
