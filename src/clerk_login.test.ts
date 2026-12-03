import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { getUserByEmail } from "./identity";
import { FakeClerk, generateSigningKeys, sessionCookieFrom, type Account } from "./testing/fake_clerk";
import { APP, buildEnv, CLERK, FakeContext } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
let clerk: FakeClerk;

beforeEach(async () => {
  env = buildEnv();
  ctx = new FakeContext();
  clerk = await FakeClerk.create();
});

const send = (request: Request) => worker.fetch(request, env, ctx);
const statusOf = async (cookie: string, path: string) => (await send(new Request(`${APP}${path}`, { headers: { cookie } }))).status;
/** Whether the Agents page offers a key that acts as the person, which only someone who may publish gets. */
const offersOwnKeys = async (cookie: string) => (await (await send(new Request(`${APP}/agents`, { headers: { cookie } }))).text()).includes('name="acts_as" value="me"');
const storedOrganization = async (email: string) => (await getUserByEmail(env.STORE, email))?.organization_id;

const STAFF: Account = { sub: "user_ana", email: "ana@string.example", emailVerified: true, name: "Ana" };
const CUSTOMER: Account = { sub: "user_bea", email: "bea@example.com", emailVerified: true, name: "Bea" };

/**
 * A sign-in up to Clerk's redirect back, so a test can tamper with the callback before sending it.
 * `returnQuery` is the `return` parameter exactly as it would appear in a link someone was sent.
 */
async function startSignIn(account: Account, returnQuery = "/") {
  const login = await send(new Request(`${APP}/auth/login?return=${returnQuery}`));
  const authorize = new URL(login.headers.get("location") ?? "");
  return {
    loginCookie: (login.headers.get("set-cookie") ?? "").split(";")[0],
    params: { code: clerk.approve(authorize, account), state: authorize.searchParams.get("state") ?? "", iss: CLERK }
  };
}

function callback(params: Record<string, string>, cookie: string) {
  return clerk.run(() => send(new Request(`${APP}/auth/callback?${new URLSearchParams(params)}`, { headers: { cookie } })));
}

describe("signing in through Clerk", () => {
  test("sends the browser to Clerk with PKCE, state, nonce and the preset's scopes", async () => {
    const login = await send(new Request(`${APP}/auth/login?return=/keys`));
    expect(login.status).toBe(302);
    const authorize = new URL(login.headers.get("location") ?? "");
    expect(`${authorize.origin}${authorize.pathname}`).toBe(`${CLERK}/oauth/authorize`);
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
      client_id: "artifacts-client",
      redirect_uri: `${APP}/auth/callback`,
      response_type: "code",
      scope: "openid email profile public_metadata",
      code_challenge_method: "S256"
    });
    for (const name of ["state", "nonce", "code_challenge"]) expect(authorize.searchParams.get(name)?.length).toBeGreaterThan(40);
    expect(login.headers.get("set-cookie")).toStartWith("__Host-artifacts_login=");
  });

  test("a verified staff email gets a 30-day session, lands where it started, and is staff and admin", async () => {
    const response = await clerk.signIn(send, STAFF, "/keys");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/keys");
    const session = response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`));
    expect(session).toContain("Max-Age=2592000");
    const cookie = sessionCookieFrom(response) ?? "";
    expect(await statusOf(cookie, "/admin")).toBe(200);
    expect(await offersOwnKeys(cookie)).toBe(true);
    // The code is exchanged, then the ID token checked against the JWKS, then userinfo read.
    expect(clerk.calls).toEqual(["/oauth/token", "/.well-known/jwks.json", "/oauth/userinfo"]);
  });

  test("a customer gets a one-day session, joins the team whatever organization Clerk names, and gets no staff pages", async () => {
    const response = await clerk.signIn(send, CUSTOMER);
    const cookie = sessionCookieFrom(response) ?? "";
    expect(response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE}=`))).toContain("Max-Age=86400");
    expect(await storedOrganization(CUSTOMER.email)).toBe("team");
    expect(await statusOf(cookie, "/")).toBe(200);
    expect(await statusOf(cookie, "/admin")).toBe(404);
    expect(await offersOwnKeys(cookie)).toBe(false);
  });

  test("takes the email and whether it is verified from userinfo when the ID token lacks either", async () => {
    clerk.idTokenClaims = { email: undefined, email_verified: undefined };
    expect(sessionCookieFrom(await clerk.signIn(send, CUSTOMER))).not.toBeNull();
    clerk.idTokenClaims = { email_verified: undefined };
    expect(sessionCookieFrom(await clerk.signIn(send, CUSTOMER))).not.toBeNull();
    clerk.userinfo = { email_verified: false };
    expect((await clerk.signIn(send, CUSTOMER)).status).toBe(403);
    expect(await storedOrganization(CUSTOMER.email)).toBe("team");
  });

  test("signing out ends the session", async () => {
    const cookie = sessionCookieFrom(await clerk.signIn(send, STAFF)) ?? "";
    const out = await send(new Request(`${APP}/auth/logout`, { method: "POST", headers: { cookie, origin: APP } }));
    expect(out.status).toBe(302);
    expect(out.headers.get("location")).toBe("/signed-out");
    expect((await send(new Request(`${APP}/`, { headers: { cookie } }))).headers.get("location")).toBe("/auth/login?return=%2F");
  });
});

describe("sign-in refusals", () => {
  async function expectRefused(response: Response, message: string) {
    expect(response.status).toBe(403);
    expect(await response.text()).toContain(message);
    expect(sessionCookieFrom(response)).toBeNull();
    expect(await getUserByEmail(env.STORE, CUSTOMER.email)).toBeNull();
  }

  const tamperings: [string, (clerk: FakeClerk) => Promise<void> | void][] = [
    ["a token signed with someone else's key", async (fake) => void (fake.forgeWith = (await generateSigningKeys()).privateKey)],
    ["a token from another issuer", (fake) => void (fake.idTokenClaims = { iss: "https://clerk.example.com" })],
    ["a token for another client", (fake) => void (fake.idTokenClaims = { aud: "some-other-app" })],
    ["a token for several clients without us as its party", (fake) => void (fake.idTokenClaims = { aud: ["artifacts-client", "other"], azp: "other" })],
    ["an expired token", (fake) => void (fake.idTokenClaims = { exp: Math.floor(Date.now() / 1000) - 3600 })],
    ["another sign-in's nonce", (fake) => void (fake.idTokenClaims = { nonce: "not-this-sign-in" })],
    ["an unsigned token", (fake) => void (fake.idTokenHeader = { alg: "none" })],
    ["an HMAC-signed token", (fake) => void (fake.idTokenHeader = { alg: "HS256" })],
    ["a key id Clerk never published", (fake) => void (fake.idTokenHeader = { kid: "ins_unknown" })],
    ["userinfo for another subject", (fake) => void (fake.userinfo = { sub: "user_someone_else" })]
  ];

  for (const [name, tamper] of tamperings) {
    test(`refuses ${name}`, async () => {
      await tamper(clerk);
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        await expectRefused(await clerk.signIn(send, CUSTOMER), "We could not verify that sign-in");
        expect(log).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(log.mock.calls[0][0])).message).toBe("sign-in refused");
      } finally {
        log.mockRestore();
      }
    });
  }

  test("refuses an email Clerk has not verified", async () => {
    await expectRefused(await clerk.signIn(send, { ...CUSTOMER, emailVerified: false }), "Verify your email address");
  });

  test("redeems no code whose state is not this browser's: an attempt from another browser restarts, a forged state is refused", async () => {
    const { params } = await startSignIn(CUSTOMER);
    const restarted = await callback(params, "");
    expect(restarted.status).toBe(302);
    expect(sessionCookieFrom(restarted)).toBeNull();
    expect(new URL(restarted.headers.get("location") ?? "").searchParams.get("state")).not.toBe(params.state);
    const other = await startSignIn(CUSTOMER);
    await expectRefused(await callback({ ...params, state: "forged" }, other.loginCookie), "expired");
  });

  test("refuses a code redeemed without this browser's PKCE verifier", async () => {
    const { params, loginCookie } = await startSignIn(CUSTOMER);
    const [name, value] = loginCookie.split("=");
    const [state, nonce, , returnPath] = value.split(".");
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      await expectRefused(await callback(params, `${name}=${state}.${nonce}.another-verifier.${returnPath}`), "expired");
    } finally {
      log.mockRestore();
    }
  });

  test("refuses a callback from another issuer, and one Clerk ended with an error", async () => {
    const { params, loginCookie } = await startSignIn(CUSTOMER);
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      await expectRefused(await callback({ ...params, iss: "https://clerk.example.com" }, loginCookie), "We could not verify that sign-in");
    } finally {
      log.mockRestore();
    }
    await expectRefused(await callback({ state: params.state, error: "access_denied" }, loginCookie), "did not finish");
    expect(clerk.calls).toEqual([]);
  });

  test("refuses someone an admin disabled", async () => {
    await clerk.signIn(send, CUSTOMER);
    await env.STORE.run("UPDATE principals SET disabled_at = ? WHERE email = ?", [new Date().toISOString(), CUSTOMER.email]);
    const response = await clerk.signIn(send, CUSTOMER);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("disabled");
    expect(sessionCookieFrom(response)).toBeNull();
  });
});

describe("the page a sign-in returns to", () => {
  const cases: [string, string][] = [
    ["/%09/evil.com", "/"],
    ["/%0a/evil.com", "/"],
    ["/%0d/evil.com", "/"],
    ["/\\evil.com", "/"],
    ["//evil.com", "/"],
    ["https://evil.com", "/"],
    ["/.//evil.com", "/"],
    ["/..//evil.com", "/"],
    ["/%2F%2Fevil.com", "/"],
    [encodeURIComponent("/a?b=c#d"), "/a?b=c#d"],
    [encodeURIComponent("/a/art_x?v=2.1"), "/a/art_x?v=2.1"]
  ];

  for (const [query, expected] of cases) {
    test(`return=${query} lands on ${expected}`, async () => {
      const { params, loginCookie } = await startSignIn(CUSTOMER, query);
      const response = await callback(params, loginCookie);
      expect(response.status).toBe(302);
      const location = response.headers.get("location") ?? "";
      expect(location).toBe(expected);
      expect(new URL(location, APP).origin).toBe(APP);
    });
  }

  // A path that reaches the callback without passing the check at /auth/login gets one check only.
  for (const stored of ["/\t/evil.com", "/.//evil.com", "//evil.com"]) {
    test(`is checked again at the callback: a cookie holding ${JSON.stringify(stored)} lands on /`, async () => {
      const { params, loginCookie } = await startSignIn(CUSTOMER);
      const [name, value] = loginCookie.split("=");
      const [state, nonce, verifier] = value.split(".");
      const response = await callback(params, `${name}=${state}.${nonce}.${verifier}.${encodeURIComponent(stored)}`);
      expect(response.headers.get("location")).toBe("/");
    });
  }
});
