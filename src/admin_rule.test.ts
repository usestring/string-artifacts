import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig, type Env } from "./config";
import { createService, createSession, getUserByEmail, mintKey, recordSignIn } from "./identity";
import { describeAdminRule, parseAdminRule, readClaim } from "./login/admin_rule";
import { FakeIssuer, sessionCookieFrom, type Account } from "./testing/fake_issuer";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";

const ISSUER = "https://login.test";
const NOW = () => new Date().toISOString();

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
let issuer: FakeIssuer;

async function instance(overrides: Partial<Env>) {
  env = buildEnv({ AUTH_PROVIDER: "oidc", AUTH_ISSUER: ISSUER, AUTH_ADMIN_RULE: "", MEMBERS_PUBLISH: "false", ...overrides });
}

beforeEach(async () => {
  ctx = new FakeContext();
  issuer = await FakeIssuer.create({ origin: ISSUER });
  await instance({});
});

const send = (request: Request) => worker.fetch(request, env, ctx);
const statusOf = async (cookie: string, path: string) => (await send(new Request(`${APP}${path}`, { headers: { cookie } }))).status;
/** Whether the Agents page offers a key that acts as the person, which only someone who may publish gets. */
const offersOwnKeys = async (cookie: string) => (await (await send(new Request(`${APP}/agents`, { headers: { cookie } }))).text()).includes('name="acts_as" value="me"');
const person = (email: string, claims: Record<string, unknown> = {}): Account => ({ sub: `sub_${email}`, email, emailVerified: true, name: email.split("@")[0], claims });

async function signIn(account: Account): Promise<{ cookie: string; response: Response }> {
  const response = await issuer.signIn(send, account);
  return { cookie: sessionCookieFrom(response) ?? "", response };
}

async function isAdmin(account: Account): Promise<boolean> {
  const { cookie } = await signIn(account);
  expect(cookie).not.toBe("");
  return (await statusOf(cookie, "/admin")) === 200;
}

async function whoami(secret: string, headers: Record<string, string> = {}) {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } })
    })
  );
  return ((await response.json()) as { result: { structuredContent: { role: string; organization_id: string | null } } }).result.structuredContent;
}

describe("AUTH_ADMIN_RULE", () => {
  test("domain: makes a verified address at that domain an admin, and nobody at a lookalike", async () => {
    await instance({ AUTH_ADMIN_RULE: "domain:acme.example" });
    expect(await isAdmin(person("ana@acme.example"))).toBe(true);
    expect(await isAdmin(person("eve@notacme.example"))).toBe(false);
    expect(await isAdmin(person("eve@eng.acme.example"))).toBe(false);
  });

  test("emails: names admins one by one, whatever their case", async () => {
    await instance({ AUTH_ADMIN_RULE: "emails:Ana@Example.com,ben@example.org" });
    expect(await isAdmin(person("ana@example.com"))).toBe(true);
    expect(await isAdmin(person("ben@example.org"))).toBe(true);
    expect(await isAdmin(person("cy@example.com"))).toBe(false);
  });

  test("claim: makes an admin of a sign-in whose claim holds the value, in a list or alone", async () => {
    await instance({ AUTH_ADMIN_RULE: "claim:groups=artifacts-admins claim:is_admin=true" });
    expect(await isAdmin(person("ana@example.com", { groups: ["staff", "artifacts-admins"] }))).toBe(true);
    expect(await isAdmin(person("ben@example.com", { is_admin: true }))).toBe(true);
    expect(await isAdmin(person("cy@example.com", { groups: ["staff"], is_admin: false }))).toBe(false);
    expect(await isAdmin(person("dee@example.com", { groups: "artifacts-admins-old" }))).toBe(false);
  });

  test("a claim-made admin's status lives in that browser session: their keys act as members, and a forged mark is no session", async () => {
    await instance({ AUTH_ADMIN_RULE: "claim:groups=artifacts-admins" });
    const { cookie, response } = await signIn(person("ana@example.com", { groups: ["artifacts-admins"] }));
    expect(response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE}=`))).toContain("Max-Age=86400");
    expect(await statusOf(cookie, "/admin")).toBe(200);
    // The claim is not stored, so the team keeps her as a member, which is all her keys act as.
    expect(await (await send(new Request(`${APP}/admin`, { headers: { cookie } }))).text()).toContain('Member <span class="muted small">you</span>');
    // With MEMBERS_PUBLISH off, a key that acted as them could not publish, so they are not offered one.
    expect(await offersOwnKeys(cookie)).toBe(false);

    const ana = await getUserByEmail(env.STORE, "ana@example.com");
    const key = (await mintKey(env.STORE, { principalID: ana!.id, name: "t", scope: "read", canActAs: false, createdBy: ana!.id, expiresAt: null }, NOW())).secret;
    expect(await whoami(key)).toEqual(expect.objectContaining({ role: "customer", organization_id: "team" }));

    const member = await createSession(env.STORE, ana!.id, new Date(), 1);
    expect(await statusOf(`${SESSION_COOKIE}=${member}`, "/admin")).toBe(404);
    expect(await statusOf(`${SESSION_COOKIE}=${member}.claim-admin`, "/admin")).toBe(302);
  });

  test("a claim-made session stops being an admin's once the rule's claim: terms change or go", async () => {
    for (const changed of ["claim:groups=artifacts-owners", "emails:someone@example.com"]) {
      await instance({ AUTH_ADMIN_RULE: "claim:groups=artifacts-admins" });
      const { cookie } = await signIn(person("ana@example.com", { groups: ["artifacts-admins", "artifacts-owners"] }));
      expect(await statusOf(cookie, "/admin")).toBe(200);
      env.AUTH_ADMIN_RULE = changed;
      expect({ changed, status: await statusOf(cookie, "/admin") }).toEqual({ changed, status: 404 });
    }
  });

  test("with MEMBERS_PUBLISH on, a claim-made admin publishes like any member", async () => {
    await instance({ AUTH_ADMIN_RULE: "claim:groups=artifacts-admins", MEMBERS_PUBLISH: "true" });
    const { cookie } = await signIn(person("ana@example.com", { groups: ["artifacts-admins"] }));
    expect(await offersOwnKeys(cookie)).toBe(true);
  });

  test("removing an email term takes the instance's admin powers on the next request, and leaves the team admin the sign-in made", async () => {
    await instance({ AUTH_ADMIN_RULE: "emails:ana@example.com claim:groups=artifacts-admins" });
    const { cookie } = await signIn(person("ana@example.com"));
    const keys = async () => (await send(new Request(`${APP}/admin/keys`, { headers: { cookie } }))).text();
    expect(await keys()).toContain("<h2>Service accounts</h2>");
    env.AUTH_ADMIN_RULE = "claim:groups=artifacts-admins";
    expect(await statusOf(cookie, "/admin")).toBe(200);
    expect(await keys()).not.toContain("Service accounts");
  });

  test("AUTH_BOOTSTRAP_ADMINS are admins with a staff-length session", async () => {
    await instance({ AUTH_BOOTSTRAP_ADMINS: "founder@example.com", AUTH_STAFF_SESSION_DAYS: "7" });
    const { cookie, response } = await signIn(person("founder@example.com"));
    expect(await statusOf(cookie, "/admin")).toBe(200);
    expect(response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE}=`))).toContain(`Max-Age=${7 * 86_400}`);
    expect(await isAdmin(person("second@example.com"))).toBe(false);
  });

  test("session lengths follow AUTH_STAFF_SESSION_DAYS for email-term admins and AUTH_SESSION_DAYS for everyone else", async () => {
    await instance({ AUTH_ADMIN_RULE: "domain:acme.example", AUTH_STAFF_SESSION_DAYS: "14", AUTH_SESSION_DAYS: "2" });
    const maxAge = async (account: Account) =>
      (await signIn(account)).response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE}=`))?.match(/Max-Age=(\d+)/)?.[1];
    expect(await maxAge(person("ana@acme.example"))).toBe(String(14 * 86_400));
    expect(await maxAge(person("bea@customer.example"))).toBe(String(2 * 86_400));
  });

  test("the admin page describes the rule", async () => {
    await instance({ AUTH_ADMIN_RULE: "domain:acme.example claim:groups=admins", AUTH_BOOTSTRAP_ADMINS: "founder@example.com" });
    const { cookie } = await signIn(person("ana@acme.example"));
    const html = await (await send(new Request(`${APP}/admin`, { headers: { cookie } }))).text();
    expect(html).toContain("Admins are anyone with an @acme.example email, founder@example.com, anyone whose sign-in carries groups admins.");
  });
});

describe("parsing", () => {
  test("refuses a term it does not know, a bad value, and a claim term without a value", () => {
    expect(() => parseAdminRule("domain:acme.example role:admin")).toThrow('term "role:admin"');
    expect(() => parseAdminRule("domain:@acme.example")).toThrow("is not a domain");
    expect(() => parseAdminRule("org:acme")).toThrow('term "org:acme" is not one of domain:, emails: or claim:');
    expect(() => parseAdminRule("emails:ana")).toThrow("is not an email address");
    expect(() => parseAdminRule("claim:groups")).toThrow("claim:<claim>=<value>");
    expect(() => parseAdminRule("claim:=x")).toThrow("claim:<claim>=<value>");
  });

  test("an empty rule names nobody", () => {
    expect(describeAdminRule({ adminRule: parseAdminRule(" "), bootstrapAdmins: [] })).toBe("nobody: AUTH_ADMIN_RULE is empty");
  });

  test("reads nested paths, prefers a whole key that contains dots, and never reads inherited properties", () => {
    expect(readClaim({ a: { b: { c: 1 } } }, "a.b.c")).toBe(1);
    expect(readClaim({ "a.b": 2, a: { b: 3 } }, "a.b")).toBe(2);
    expect(readClaim({ "https://x.example/roles": ["admin"] }, "https://x.example/roles")).toEqual(["admin"]);
    expect(readClaim({}, "constructor")).toBeUndefined();
    expect(readClaim({ a: "text" }, "a.length")).toBeUndefined();
  });
});

describe("AUTH_ALLOWED_DOMAINS", () => {
  test("lets only those domains sign in, and leaves no trace of anyone it turns away", async () => {
    await instance({ AUTH_ALLOWED_DOMAINS: "acme.example, acme.example.org" });
    expect(sessionCookieFrom((await signIn(person("ana@acme.example.org"))).response)).not.toBeNull();
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const refused = (await signIn(person("eve@evil.example"))).response;
      expect(refused.status).toBe(403);
      expect(await refused.text()).toContain("Only @acme.example or @acme.example.org email addresses can sign in here.");
      expect(await getUserByEmail(env.STORE, "eve@evil.example")).toBeNull();
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });
});

describe("MEMBERS_PUBLISH", () => {
  async function memberWith(membersPublish: string) {
    await instance({ MEMBERS_PUBLISH: membersPublish });
    const user = await recordSignIn(env.STORE, "bea@example.com", "Bea", null, NOW());
    return { id: user.id, cookie: `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}` };
  }

  test("on, members create keys and publish with them", async () => {
    const bea = await memberWith("true");
    const created = await send(new Request(`${APP}/keys`, { method: "POST", headers: { cookie: bea.cookie, origin: APP }, body: new URLSearchParams({ name: "laptop", scope: "write", expires_days: "30" }) }));
    expect(created.status).toBe(200);
    const secret = (await created.text()).match(/value="(sk_art_[^"]+)"/)?.[1] ?? "";
    const published = await send(new Request(`${APP}/api/v1/artifacts`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify({ title: "Mine", html: "<p>x</p>" }) }));
    expect(published.status).toBe(201);
    expect(await whoami(secret)).toMatchObject({ role: "customer" });
  });

  test("off, members neither create keys nor publish", async () => {
    const bea = await memberWith("false");
    expect(await offersOwnKeys(bea.cookie)).toBe(false);
    const { secret } = await mintKey(env.STORE, { principalID: bea.id, name: "stray", scope: "write", canActAs: false, createdBy: bea.id, expiresAt: null }, NOW());
    const published = await send(new Request(`${APP}/api/v1/artifacts`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify({ title: "Mine", html: "<p>x</p>" }) }));
    expect(published.status).toBe(403);
  });

  test("defaults to on, for a self-hosted instance", () => {
    const { MEMBERS_PUBLISH: _unset, ...rest } = buildEnv({ AUTH_PROVIDER: "oidc", AUTH_ISSUER: ISSUER, AUTH_ADMIN_RULE: "" });
    expect(assertConfig(rest as Env).membersPublish).toBe(true);
  });
});
