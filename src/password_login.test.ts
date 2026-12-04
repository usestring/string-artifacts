import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { TEAM } from "./config";
import { createSession, getUserByEmail, recordSignIn, setDisabled } from "./identity";
import { WRONG_PASSWORD } from "./login/password";
import { isCurrentHash, WASM_PASSWORDS } from "./password_hashing";
import { setPasswordAsOperator, SET_PASSWORD_LINK_DAYS } from "./passwords";
import { sessionCookieFrom } from "./testing/fake_issuer";
import { APP, buildEnv, FakeContext, type TestEnv } from "./testing/fakes";
import worker from "./worker";

const ADMIN = "admin@example.com";
const ADMIN_PASSWORD = "copper kettle on a quiet hill";
const PERSON = "sam@example.com";
const PASSWORD = "seven lanterns over the harbor";
const NEW_PASSWORD = "a heron waits by the cold river";

let env: TestEnv;
let ctx: FakeContext;
let logged: unknown[][];
const spies: ReturnType<typeof spyOn>[] = [];

/** Password sign-in, as an unset AUTH_PROVIDER means, with no login provider's settings, and one admin with a password. */
async function install(overrides: Partial<TestEnv> = {}, migrationsBefore?: string) {
  env = buildEnv(
    { AUTH_PROVIDER: undefined, AUTH_ISSUER: undefined, AUTH_CLIENT_ID: undefined, AUTH_CLIENT_SECRET: undefined, AUTH_ADMIN_RULE: `emails:${ADMIN}`, ...overrides },
    migrationsBefore
  );
  ctx = new FakeContext();
  if (!migrationsBefore) await setPasswordAsOperator(env.STORE, WASM_PASSWORDS, ADMIN, ADMIN_PASSWORD, new Date().toISOString());
}

beforeEach(async () => {
  logged = [];
  for (const method of ["log", "info", "warn", "error"] as const) {
    spies.push(spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args)));
  }
  await install();
});

afterEach(() => {
  // WHY: a password must never reach a log line, whatever the outcome of what was sent.
  const lines = JSON.stringify(logged);
  for (const password of [ADMIN_PASSWORD, PASSWORD, NEW_PASSWORD]) expect(lines).not.toContain(password);
  for (const spy of spies.splice(0)) spy.mockRestore();
});

const send = (request: Request) => worker.fetch(request, env, ctx);
const get = (path: string, cookie?: string) => send(new Request(`${APP}${path}`, { headers: cookie ? { cookie } : {} }));

function post(path: string, fields: Record<string, string>, options: { cookie?: string; origin?: string; ip?: string } = {}) {
  const headers: Record<string, string> = { origin: options.origin ?? APP, "content-type": "application/x-www-form-urlencoded" };
  if (options.cookie) headers.cookie = options.cookie;
  if (options.ip) headers["cf-connecting-ip"] = options.ip;
  return send(new Request(`${APP}${path}`, { method: "POST", headers, body: new URLSearchParams(fields) }));
}

const signIn = (email: string, password: string, options: { ip?: string; origin?: string } = {}) => post("/auth/login", { email, password, return: "/about" }, options);

async function sessionOf(email: string, password: string): Promise<string> {
  const response = await signIn(email, password);
  const cookie = sessionCookieFrom(response);
  if (!cookie) throw new Error(`no session for ${email}: ${response.status} ${await response.text()}`);
  return cookie;
}

const signedIn = async (cookie: string) => (await get("/settings", cookie)).status === 200;
const storedHash = async (email: string) =>
  (await env.STORE.first<{ hash: string | null }>("SELECT w.hash FROM passwords w JOIN principals p ON p.id = w.principal_id WHERE p.email = ?", [email]))?.hash ?? null;
const events = async () =>
  (await env.STORE.query<{ action: string; actor_id: string; detail: string }>("SELECT action, actor_id, detail FROM events WHERE action LIKE 'password.%'", [])).map((row) => ({
    action: row.action,
    actor: row.actor_id,
    detail: JSON.parse(row.detail) as Record<string, unknown>
  }));

/** The link an admin was shown, from the page that showed it. */
async function issuedLink(response: Response): Promise<string> {
  const html = await response.text();
  const url = html.match(/aria-label="Set-password link"/) ? html.match(/value="(https:\/\/artifacts\.test\/auth\/password\/[\w-]+)"/)?.[1] : undefined;
  if (!url) throw new Error(`no set-password link on the page: ${response.status}`);
  return url;
}

describe("signing in with a password", () => {
  test("is the sign-in an unset AUTH_PROVIDER gives: a form on this server, with no login provider", async () => {
    const page = await get("/auth/login?return=/about");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<form class="stacked" method="post" action="/auth/login">');
    expect(html).toContain('name="email"');
    expect(html).toContain('type="password" name="password"');
    expect(html).toContain('value="/about"');
  });

  test("the right password signs in and goes on to where the person was heading", async () => {
    const response = await signIn(ADMIN, ADMIN_PASSWORD);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/about");
    const cookie = sessionCookieFrom(response)!;
    expect(await signedIn(cookie)).toBe(true);
    // The address counts as verified, and the admin rule applies as it does to any provider.
    expect((await get("/admin", cookie)).status).toBe(200);
  });

  test("a wrong password and an unknown address get the same answer, so the page tells no one who has an account", async () => {
    const answer = async (email: string, password: string) => {
      const response = await signIn(email, password);
      expect(sessionCookieFrom(response)).toBeNull();
      return { status: response.status, page: (await response.text()).replaceAll(email, "<address>") };
    };
    const wrong = await answer(ADMIN, "not the password at all, sorry");
    expect(wrong.status).toBe(403);
    expect(wrong.page).toContain(WRONG_PASSWORD);
    expect(await answer("nobody@example.com", "not the password at all, sorry")).toEqual(wrong);
    // Someone added who has not chosen a password yet has none to match.
    await post("/admin/passwords", { email: PERSON }, { cookie: await sessionOf(ADMIN, ADMIN_PASSWORD) });
    expect(await answer(PERSON, "not the password at all, sorry")).toEqual(wrong);
  });

  test("an address is case-blind, and a password typed with a combining accent is the same password", async () => {
    await setPasswordAsOperator(env.STORE, WASM_PASSWORDS, PERSON, "Caf\u00e9 au lait at the dock", new Date().toISOString());
    expect(sessionCookieFrom(await signIn("Sam@Example.com", "Cafe\u0301 au lait at the dock"))).not.toBeNull();
  });

  test("refuses an address outside AUTH_ALLOWED_DOMAINS, and a disabled person", async () => {
    await install({ AUTH_ALLOWED_DOMAINS: "example.com" });
    const outside = await signIn("ana@example.org", PASSWORD);
    expect(outside.status).toBe(403);
    expect(await outside.text()).toContain("Only @example.com email addresses can sign in here.");

    await setPasswordAsOperator(env.STORE, WASM_PASSWORDS, PERSON, PASSWORD, new Date().toISOString());
    const person = (await getUserByEmail(env.STORE, PERSON))!;
    await env.STORE.batch([setDisabled(person.id, new Date().toISOString())]);
    const disabled = await signIn(PERSON, PASSWORD);
    expect(sessionCookieFrom(disabled)).toBeNull();
    expect(await disabled.text()).toContain("This account has been disabled by an admin.");
  });

  test("tries for one address stop at PASSWORD_ATTEMPTS_PER_MINUTE, from any network, the right password included", async () => {
    await install({ PASSWORD_ATTEMPTS_PER_MINUTE: "2" });
    expect((await signIn(ADMIN, "guess number one of many", { ip: "203.0.113.1" })).status).toBe(403);
    expect((await signIn(ADMIN, "guess number two of many", { ip: "203.0.113.2" })).status).toBe(403);
    const limited = await signIn(ADMIN, ADMIN_PASSWORD, { ip: "203.0.113.3" });
    expect(limited.status).toBe(429);
    expect(await limited.text()).toContain("Too many tries for this address; wait a minute and try again.");
    expect(sessionCookieFrom(limited)).toBeNull();
    // Another address has its own count.
    expect((await signIn("nobody@example.com", "guess number three of many", { ip: "203.0.113.3" })).status).toBe(403);
  });

  test("tries from one network stop at SIGN_INS_PER_MINUTE, whatever the address", async () => {
    await install({ SIGN_INS_PER_MINUTE: "1" });
    expect((await signIn("nobody@example.com", "guess number one of many", { ip: "203.0.113.9" })).status).toBe(403);
    const limited = await signIn(ADMIN, ADMIN_PASSWORD, { ip: "203.0.113.9" });
    expect(limited.status).toBe(429);
    expect(await limited.text()).toContain("Too many sign-in attempts from your network");
    expect(sessionCookieFrom(await signIn(ADMIN, ADMIN_PASSWORD, { ip: "203.0.113.10" }))).not.toBeNull();
  });

  test("refuses a post from another origin, as every form here does", async () => {
    const response = await signIn(ADMIN, ADMIN_PASSWORD, { origin: "https://artifacts-content.test" });
    expect(response.status).toBe(403);
    expect(sessionCookieFrom(response)).toBeNull();
  });

  test("rehashes a password made with older parameters at the next sign-in", async () => {
    const older = await Bun.password.hash(ADMIN_PASSWORD, { algorithm: "argon2id", memoryCost: 65_536, timeCost: 3 });
    await env.STORE.run("UPDATE passwords SET hash = ?", [older]);
    expect(sessionCookieFrom(await signIn(ADMIN, ADMIN_PASSWORD))).not.toBeNull();
    const now = (await storedHash(ADMIN))!;
    expect(now).not.toBe(older);
    expect(isCurrentHash(now)).toBe(true);
    expect(sessionCookieFrom(await signIn(ADMIN, ADMIN_PASSWORD))).not.toBeNull();
  });

  test("before migration 0039 it says the server is not set up, and the admin page waits for the migration", async () => {
    await install({}, "0039_passwords.sql");
    const response = await signIn(ADMIN, ADMIN_PASSWORD);
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("its database needs migrations/0039_passwords.sql");
  });
});

describe("an admin's password sign-in list", () => {
  test("adding someone shows a link once, with which they choose a password and are signed in", async () => {
    const admin = await sessionOf(ADMIN, ADMIN_PASSWORD);
    const added = await post("/admin/passwords", { email: " Sam@Example.com " }, { cookie: admin });
    expect(added.status).toBe(200);
    const link = await issuedLink(added);
    const listed = await (await get("/admin", admin)).text();
    expect(listed).toContain(PERSON);
    expect(listed).toContain("Not chosen yet; the link works until");
    expect(listed).not.toContain(link);

    const path = new URL(link).pathname;
    const page = await get(path);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(`For ${PERSON} on String Artifacts.`);
    const differ = await post(path, { password: PASSWORD, repeat: NEW_PASSWORD });
    expect(differ.status).toBe(400);
    expect(await differ.text()).toContain("The two passwords differ.");
    for (const [weak, problem] of [
      ["too short", "Use at least 15 characters"],
      ["sam@example.com", "That password is your email address"],
      ["abcdefghijklmnopqrs", "That password runs along the alphabet or the keyboard"],
      ["hunter2hunter2hunter2", "That password repeats itself"],
      ["Sam.Example.Com!!", "That password is your email address"],
      ["string artifacts!!", "That password is your email address"]
    ]) {
      const refused = await post(path, { password: weak, repeat: weak });
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain(problem);
    }
    const chosen = await post(path, { password: PASSWORD, repeat: PASSWORD });
    expect(chosen.status).toBe(302);
    expect(chosen.headers.get("location")).toBe("/");
    expect(await signedIn(sessionCookieFrom(chosen)!)).toBe(true);
    // The link works once.
    expect((await get(path)).status).toBe(404);
    expect((await post(path, { password: NEW_PASSWORD, repeat: NEW_PASSWORD })).status).toBe(404);
    expect(sessionCookieFrom(await signIn(PERSON, PASSWORD))).not.toBeNull();

    const person = (await getUserByEmail(env.STORE, PERSON))!;
    const adminID = (await getUserByEmail(env.STORE, ADMIN))!.id;
    expect(await events()).toEqual(
      expect.arrayContaining([
        { action: "password.add", actor: adminID, detail: { organization_id: "team", principal_id: person.id, surface: "browser" } },
        { action: "password.set", actor: person.id, detail: { organization_id: "team", principal_id: person.id, surface: "browser", via: "link" } }
      ])
    );
  });

  test("a link stops working when it expires", async () => {
    const admin = await sessionOf(ADMIN, ADMIN_PASSWORD);
    const path = new URL(await issuedLink(await post("/admin/passwords", { email: PERSON }, { cookie: admin }))).pathname;
    const expired = new Date(Date.now() - 1000).toISOString();
    await env.STORE.run("UPDATE passwords SET link_expires_at = ? WHERE link_hash IS NOT NULL", [expired]);
    const page = await get(path);
    expect(page.status).toBe(404);
    expect(await page.text()).toContain("This link no longer works");
    expect((await post(path, { password: PASSWORD, repeat: PASSWORD })).status).toBe(404);
    expect(await (await get("/admin", admin)).text()).toContain("Not chosen; the link expired");
    expect(SET_PASSWORD_LINK_DAYS).toBe(3);
  });

  test("refuses an address that already has password sign-in, one outside the allowed domains, and anyone but an admin", async () => {
    await install({ AUTH_ALLOWED_DOMAINS: "example.com" });
    const admin = await sessionOf(ADMIN, ADMIN_PASSWORD);
    const again = await post("/admin/passwords", { email: ADMIN }, { cookie: admin });
    expect(again.status).toBe(409);
    expect(await again.text()).toContain("admin@example.com already has password sign-in: reset their password instead");
    const outside = await post("/admin/passwords", { email: "ana@example.org" }, { cookie: admin });
    expect(outside.status).toBe(400);
    expect(await outside.text()).toContain("Only @example.com email addresses can sign in here");

    await setPasswordAsOperator(env.STORE, WASM_PASSWORDS, PERSON, PASSWORD, new Date().toISOString());
    const person = await sessionOf(PERSON, PASSWORD);
    expect((await post("/admin/passwords", { email: "lee@example.com" }, { cookie: person })).status).toBe(404);
    expect(await getUserByEmail(env.STORE, "lee@example.com")).toBeNull();
    expect(await (await get("/admin", person)).text()).not.toContain('id="passwords"');
  });

  test("a reset ends the person's password and sessions, and gives a new link", async () => {
    await setPasswordAsOperator(env.STORE, WASM_PASSWORDS, PERSON, PASSWORD, new Date().toISOString());
    const theirs = await sessionOf(PERSON, PASSWORD);
    const admin = await sessionOf(ADMIN, ADMIN_PASSWORD);
    const person = (await getUserByEmail(env.STORE, PERSON))!;

    const reset = await post(`/admin/passwords/${person.id}/reset`, {}, { cookie: admin });
    expect(reset.status).toBe(200);
    const path = new URL(await issuedLink(reset)).pathname;
    expect(await signedIn(theirs)).toBe(false);
    expect((await signIn(PERSON, PASSWORD)).status).toBe(403);
    expect(sessionCookieFrom(await post(path, { password: NEW_PASSWORD, repeat: NEW_PASSWORD }))).not.toBeNull();
    expect(sessionCookieFrom(await signIn(PERSON, NEW_PASSWORD))).not.toBeNull();
    expect(await signedIn(admin)).toBe(true);
    expect((await events()).map(({ action }) => action)).toContain("password.reset");
  });

  test("removing someone's password sign-in ends their sessions, and admins change their own on Settings", async () => {
    await setPasswordAsOperator(env.STORE, WASM_PASSWORDS, PERSON, PASSWORD, new Date().toISOString());
    const theirs = await sessionOf(PERSON, PASSWORD);
    const admin = await sessionOf(ADMIN, ADMIN_PASSWORD);
    const person = (await getUserByEmail(env.STORE, PERSON))!;

    const removed = await post(`/admin/passwords/${person.id}/remove`, {}, { cookie: admin });
    expect(removed.status).toBe(303);
    expect(removed.headers.get("location")).toBe("/admin#passwords");
    expect(await signedIn(theirs)).toBe(false);
    expect((await signIn(PERSON, PASSWORD)).status).toBe(403);
    expect(await getUserByEmail(env.STORE, PERSON)).not.toBeNull();
    expect((await events()).map(({ action }) => action)).toContain("password.remove");
    expect((await post(`/admin/passwords/${person.id}/remove`, {}, { cookie: admin })).status).toBe(404);

    const self = (await getUserByEmail(env.STORE, ADMIN))!;
    for (const action of ["reset", "remove"]) {
      const refused = await post(`/admin/passwords/${self.id}/${action}`, {}, { cookie: admin });
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain("Change your own password on Settings");
    }
    expect(await signedIn(admin)).toBe(true);
  });
});

describe("changing your own password", () => {
  test("needs the current one, keeps this session and ends the others", async () => {
    await setPasswordAsOperator(env.STORE, WASM_PASSWORDS, PERSON, PASSWORD, new Date().toISOString());
    const here = await sessionOf(PERSON, PASSWORD);
    const elsewhere = await sessionOf(PERSON, PASSWORD);
    expect(await (await get("/settings", here)).text()).toContain('action="/settings/password"');

    const wrong = await post("/settings/password", { current: "not my password, I fear", password: NEW_PASSWORD, repeat: NEW_PASSWORD }, { cookie: here });
    expect(wrong.status).toBe(403);
    expect(await wrong.text()).toContain("Your current password is wrong");
    const differ = await post("/settings/password", { current: PASSWORD, password: NEW_PASSWORD, repeat: PASSWORD }, { cookie: here });
    expect(differ.status).toBe(400);
    const weak = await post("/settings/password", { current: PASSWORD, password: "short one", repeat: "short one" }, { cookie: here });
    expect(weak.status).toBe(400);
    expect(await weak.text()).toContain("Use at least 15 characters");

    const changed = await post("/settings/password", { current: PASSWORD, password: NEW_PASSWORD, repeat: NEW_PASSWORD }, { cookie: here });
    expect(changed.status).toBe(303);
    expect(changed.headers.get("location")).toBe("/settings?password=changed#password");
    expect(await (await get("/settings?password=changed", here)).text()).toContain("Changed. You are still signed in here, and signed out everywhere else.");
    expect(await signedIn(here)).toBe(true);
    expect(await signedIn(elsewhere)).toBe(false);
    expect((await signIn(PERSON, PASSWORD)).status).toBe(403);
    expect(sessionCookieFrom(await signIn(PERSON, NEW_PASSWORD))).not.toBeNull();
    expect((await events()).map(({ action }) => action)).toContain("password.change");
  });

  test("tries spend the same per-address budget as signing in", async () => {
    await install({ PASSWORD_ATTEMPTS_PER_MINUTE: "2" });
    const here = await sessionOf(ADMIN, ADMIN_PASSWORD);
    expect((await post("/settings/password", { current: "not my password, I fear", password: NEW_PASSWORD, repeat: NEW_PASSWORD }, { cookie: here })).status).toBe(403);
    expect((await post("/settings/password", { current: ADMIN_PASSWORD, password: NEW_PASSWORD, repeat: NEW_PASSWORD }, { cookie: here })).status).toBe(429);
  });

  test("is not offered with a login provider, nor are the admin list and set-password links", async () => {
    env = buildEnv({ AUTH_ADMIN_RULE: `emails:${ADMIN}` });
    const admin = await recordSignIn(env.STORE, ADMIN, "Admin", TEAM.id, new Date().toISOString());
    const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, admin.id, new Date(), 1)}`;
    expect(await (await get("/settings", cookie)).text()).not.toContain('action="/settings/password"');
    expect(await (await get("/admin", cookie)).text()).not.toContain('id="passwords"');
    expect((await post("/settings/password", { current: ADMIN_PASSWORD, password: NEW_PASSWORD, repeat: NEW_PASSWORD }, { cookie })).status).toBe(404);
    expect((await post("/admin/passwords", { email: PERSON }, { cookie })).status).toBe(404);
    expect((await get("/auth/password/anything")).status).toBe(404);
  });
});
