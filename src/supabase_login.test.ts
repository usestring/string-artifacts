import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { Env } from "./config";
import { getUserByEmail } from "./identity";
import { generateSigningKeys, sessionCookieFrom } from "./testing/fake_issuer";
import { FakeSupabase, loginCookieOf, postForm, PUBLISHABLE_KEY, SUPABASE_AUTH, type SupabaseAccount } from "./testing/fake_supabase";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";

const CALLBACK = `${APP}/auth/callback`;
const ADA: SupabaseAccount = {
  id: "5f0c2b8e-0d4c-4f8e-9a51-2f1f0f6d7a11",
  email: "Ada@Example.com",
  confirmed: true,
  appMetadata: { provider: "github", providers: ["github"] },
  // Anyone can write their own user_metadata, so its role must never be the one read.
  userMetadata: { full_name: "Ada Lovelace", user_role: "admin" }
};
const GRACE: SupabaseAccount = { id: "0b6f3d0e-7c43-4a59-8b1e-5d9d1c1a2b3c", email: "grace@acme.test", confirmed: true, appMetadata: { provider: "sso:1", providers: ["sso:1"] } };

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
let supabase: FakeSupabase;

function setUp(overrides: Partial<Env> = {}) {
  env = buildEnv({
    AUTH_PROVIDER: "supabase",
    AUTH_ISSUER: SUPABASE_AUTH,
    AUTH_CLIENT_ID: undefined,
    AUTH_CLIENT_SECRET: undefined,
    AUTH_SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE_KEY,
    AUTH_SUPABASE_METHODS: "github,email,sso",
    AUTH_ADMIN_RULE: "claim:user_role=admin",
    ...overrides
  });
}

beforeEach(async () => {
  ctx = new FakeContext();
  supabase = await FakeSupabase.create();
  setUp();
});

const send = (request: Request) => supabase.run(() => worker.fetch(request, env, ctx));
const stored = (email: string) => getUserByEmail(env.STORE, email);
const statusOf = async (cookie: string, path: string) => (await send(new Request(`${APP}${path}`, { headers: { cookie } }))).status;

/** The person choosing an OAuth provider: the sign-in page's link, Supabase's /authorize, then back to the callback. */
async function signInWith(account: SupabaseAccount, method = "github"): Promise<Response> {
  const login = await send(new Request(`${APP}/auth/login?method=${encodeURIComponent(method)}&return=/about`));
  expect(login.status).toBe(302);
  const callback = supabase.approve(new URL(login.headers.get("location") ?? ""), account);
  return send(new Request(callback, { headers: { cookie: loginCookieOf(login) } }));
}

/** The person asking for an emailed link, then opening it in the same browser. */
async function signInByEmail(account: SupabaseAccount): Promise<Response> {
  const posted = await send(postForm("/auth/login", { method: "email", email: account.email, return: "/about" }));
  expect(posted.status).toBe(200);
  return send(new Request(supabase.openLink(account), { headers: { cookie: loginCookieOf(posted) } }));
}

async function expectRefused(response: Response, message: string) {
  expect(response.status).toBe(403);
  expect(await response.text()).toContain(message);
  expect(sessionCookieFrom(response)).toBeNull();
}

/** Runs `work` with console.error silenced, returning the reasons it logged, or each unhandled error. */
async function quietly<T>(work: () => Promise<T>): Promise<{ result: T; reasons: string[] }> {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const result = await work();
    return { result, reasons: log.mock.calls.map((call) => JSON.parse(String(call[0])).reason ?? JSON.parse(String(call[0])).error) };
  } finally {
    log.mockRestore();
  }
}

describe("the sign-in page", () => {
  test("offers each OAuth provider as a link and the address methods in one form, calling nothing", async () => {
    setUp({ AUTH_SUPABASE_METHODS: "github,custom:acme-okta=Acme Okta,email,sso" });
    const page = await send(new Request(`${APP}/auth/login?return=/about`));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<a class="button" href="/auth/login?method=github&amp;return=%2Fabout">Continue with GitHub</a>');
    expect(html).toContain('<a class="button" href="/auth/login?method=custom%3Aacme-okta&amp;return=%2Fabout">Continue with Acme Okta</a>');
    expect(html).toContain('<form class="stacked" method="post" action="/auth/login"><input type="hidden" name="return" value="/about">');
    expect(html).toContain('<button class="primary" type="submit" name="method" value="email">Email me a sign-in link</button>');
    expect(html).toContain('<button type="submit" name="method" value="sso">Continue with single sign-on</button>');
    expect(page.headers.get("content-security-policy")).toContain("form-action 'self';");
    expect(page.headers.getSetCookie()).toEqual([]);
    expect(supabase.calls).toEqual([]);
  });

  test("shows the page for a method it does not offer", async () => {
    const page = await send(new Request(`${APP}/auth/login?method=gitlab`));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Continue with GitHub");
    expect(supabase.calls).toEqual([]);
  });

  test("with one OAuth method, goes straight to Supabase's /authorize with PKCE, once it knows Supabase checks addresses", async () => {
    setUp({ AUTH_SUPABASE_METHODS: "github" });
    const login = await send(new Request(`${APP}/auth/login?return=/about`));
    expect(login.status).toBe(302);
    const authorize = new URL(login.headers.get("location") ?? "");
    expect(`${authorize.origin}${authorize.pathname}`).toBe(`${SUPABASE_AUTH}/authorize`);
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({ provider: "github", redirect_to: CALLBACK, code_challenge_method: "s256" });
    expect(authorize.searchParams.get("code_challenge")).toHaveLength(43);
    expect(authorize.searchParams.has("scopes")).toBe(false);
    expect(loginCookieOf(login)).not.toBe("");
    expect(supabase.calls).toEqual(["GET /settings"]);
  });

  test("asks Keycloak for the openid scope, without which its userinfo endpoint refuses Supabase", async () => {
    setUp({ AUTH_SUPABASE_METHODS: "keycloak" });
    const login = await send(new Request(`${APP}/auth/login`));
    expect(Object.fromEntries(new URL(login.headers.get("location") ?? "").searchParams)).toMatchObject({ provider: "keycloak", scopes: "openid" });
  });
});

describe("signing in through Supabase Auth", () => {
  for (const algorithm of ["ES256", "RS256"] as const) {
    test(`an OAuth sign-in takes an admin claim from the verified ${algorithm} access token`, async () => {
      supabase.algorithm = algorithm;
      const response = await signInWith({ ...ADA, hookClaims: { user_role: "admin" } });
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/about");
      expect(await statusOf(sessionCookieFrom(response) ?? "", "/admin")).toBe(200);
      expect(await stored("ada@example.com")).toMatchObject({ name: "Ada Lovelace", organization_id: "team" });
      expect(supabase.calls).toEqual(["GET /settings", "POST /token", "GET /.well-known/jwks.json", "GET /settings"]);
    });
  }

  test("anyone the admin rule does not name is a member", async () => {
    const cookie = sessionCookieFrom(await signInWith(ADA)) ?? "";
    expect(await statusOf(cookie, "/admin")).toBe(404);
  });

  test("a custom OIDC provider is chosen by its custom: name", async () => {
    setUp({ AUTH_SUPABASE_METHODS: "custom:acme-okta" });
    const login = await send(new Request(`${APP}/auth/login`));
    const authorize = new URL(login.headers.get("location") ?? "");
    expect(authorize.searchParams.get("provider")).toBe("custom:acme-okta");
    const response = await send(new Request(supabase.approve(authorize, ADA), { headers: { cookie: loginCookieOf(login) } }));
    expect(sessionCookieFrom(response)).not.toBeNull();
  });

  test("an emailed link, sent with this browser's PKCE challenge, signs in where it was asked for", async () => {
    const posted = await send(postForm("/auth/login", { method: "email", email: " Ada@Example.com ", return: "/about" }));
    expect(posted.status).toBe(200);
    expect(await posted.text()).toContain("We sent a sign-in link to <strong>ada@example.com</strong>");
    expect(posted.headers.getSetCookie()[0]).toContain("Max-Age=3600");
    expect(supabase.posted).toEqual([
      { path: "/otp", redirectTo: CALLBACK, body: { email: "ada@example.com", create_user: true, code_challenge: expect.any(String), code_challenge_method: "s256" } }
    ]);
    const response = await send(new Request(supabase.openLink(ADA), { headers: { cookie: loginCookieOf(posted) } }));
    expect(response.headers.get("location")).toBe("/about");
    expect(sessionCookieFrom(response)).not.toBeNull();
    expect(supabase.calls).toEqual(["POST /otp", "POST /token", "GET /.well-known/jwks.json", "GET /settings"]);
  });

  test("single sign-on sends the browser on to the address's identity provider, then signs in from its answer", async () => {
    const posted = await send(postForm("/auth/login", { method: "sso", email: "Grace@Acme.test", return: "/about" }));
    expect(posted.status).toBe(200);
    const html = await posted.text();
    const identityProvider = (html.match(/<meta http-equiv="refresh" content="0;url=([^"]+)">/)?.[1] ?? "").replaceAll("&amp;", "&");
    expect(identityProvider).toStartWith("https://idp.acme.test/saml?");
    expect(html).toContain('<a class="button primary" href="https://idp.acme.test/saml?SAMLRequest=request&amp;RelayState=');
    expect(supabase.posted).toEqual([
      { path: "/sso", redirectTo: null, body: { domain: "acme.test", redirect_to: CALLBACK, skip_http_redirect: true, code_challenge: expect.any(String), code_challenge_method: "s256" } }
    ]);
    const response = await send(new Request(supabase.approveSingleSignOn(identityProvider, GRACE), { headers: { cookie: loginCookieOf(posted) } }));
    expect(response.headers.get("location")).toBe("/about");
    expect(await stored("grace@acme.test")).not.toBeNull();
  });

  test("single sign-on for a domain with no identity provider says so, keeping the address", async () => {
    const { result } = await quietly(() => send(postForm("/auth/login", { method: "sso", email: "bob@elsewhere.test" })));
    expect(result.status).toBe(404);
    const html = await result.text();
    expect(html).toContain("Single sign-on is not set up for elsewhere.test.");
    expect(html).toContain('value="bob@elsewhere.test"');
    expect(result.headers.getSetCookie()).toEqual([]);
  });

  test("an address outside AUTH_ALLOWED_DOMAINS is turned away before Supabase emails it", async () => {
    setUp({ AUTH_ALLOWED_DOMAINS: "example.com" });
    const response = await send(postForm("/auth/login", { method: "email", email: "eve@other.test" }));
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("Only @example.com email addresses can sign in here.");
    expect(supabase.calls).toEqual([]);
  });

  test("a post from another site never reaches Supabase", async () => {
    const forged = new Request(`${APP}/auth/login`, { method: "POST", headers: { origin: "https://evil.test" }, body: new URLSearchParams({ method: "email", email: "ada@example.com" }) });
    expect((await send(forged)).status).toBe(403);
    expect(supabase.calls).toEqual([]);
  });

  test("a post that names no offered method, or no address, shows the page again", async () => {
    const oauth = await send(postForm("/auth/login", { method: "github", email: "ada@example.com" }));
    expect(oauth.status).toBe(400);
    expect(await oauth.text()).toContain("Choose a way to sign in.");
    const blank = await send(postForm("/auth/login", { method: "email", email: "ada" }));
    expect(blank.status).toBe(400);
    expect(await blank.text()).toContain("Enter your email address.");
    expect(supabase.calls).toEqual([]);
  });
});

describe("refusing a sign-in", () => {
  test("for an account whose address Supabase has not confirmed", async () => {
    await expectRefused(await signInWith({ ...ADA, confirmed: false }), "Verify your email address");
    expect(await stored("ada@example.com")).toBeNull();
  });

  test("for an emailed link opened in a browser that did not ask for it, without redeeming its code", async () => {
    await send(postForm("/auth/login", { method: "email", email: ADA.email }));
    await expectRefused(await send(new Request(supabase.openLink(ADA))), "expired or was opened in another browser");
    expect(supabase.calls).toEqual(["POST /otp"]);
  });

  test("for a code redeemed with another attempt's verifier", async () => {
    const first = await send(new Request(`${APP}/auth/login?method=github`));
    const second = await send(new Request(`${APP}/auth/login?method=github`));
    const callback = supabase.approve(new URL(first.headers.get("location") ?? ""), ADA);
    const { result, reasons } = await quietly(() => send(new Request(callback, { headers: { cookie: loginCookieOf(second) } })));
    await expectRefused(result, "expired or was opened in another browser");
    expect(reasons).toEqual([expect.stringContaining("Supabase Auth refused the code: 400 bad_code_verifier")]);
  });

  test("for an error Supabase sends back, which goes to the log and not the page", async () => {
    const callback = `${CALLBACK}?error=access_denied&error_code=identity_already_exists&error_description=%3Cb%3EIdentity+taken%3C%2Fb%3E`;
    const { result, reasons } = await quietly(() => send(new Request(callback)));
    await expectRefused(result, "Sign-in did not finish. Start again.");
    expect(reasons).toEqual(["Supabase Auth reported identity_already_exists: <b>Identity taken</b>"]);
    expect(supabase.calls).toEqual([]);
  });

  const forgeries: [string, (supabase: FakeSupabase) => Promise<void>, string][] = [
    ["from another issuer", async (supabase) => void (supabase.tokenClaims = { iss: "https://other.supabase.test/auth/v1" }), "the access token was issued by https://other.supabase.test/auth/v1"],
    ["signed with a key Supabase does not publish", async (supabase) => void (supabase.forgeWith = (await generateSigningKeys("ES256")).privateKey), "the access token's signature does not verify"],
    ["for another user than the token response's", async (supabase) => void (supabase.tokenClaims = { sub: "someone-else" }), "the access token names another user than the token response"],
    ["that has expired", async (supabase) => void (supabase.tokenClaims = { exp: Math.floor(Date.now() / 1000) - 300 }), "the access token has expired"]
  ];
  for (const [name, forge, reason] of forgeries) {
    test(`for an access token ${name}`, async () => {
      await forge(supabase);
      const { result, reasons } = await quietly(() => signInWith(ADA));
      await expectRefused(result, "We could not verify that sign-in. Start again.");
      expect(reasons).toEqual([reason]);
      expect(await stored("ada@example.com")).toBeNull();
    });
  }
});

describe("what the Supabase project must have", () => {
  test("asymmetric signing keys: a token signed with the legacy JWT secret fails sign-in naming the fix", async () => {
    supabase.algorithm = "HS256";
    const { result, reasons } = await quietly(() => signInWith(ADA));
    expect(result.status).toBe(500);
    expect(reasons[0]).toContain("legacy JWT secret (HS256)");
    expect(reasons[0]).toContain("Project Settings → JWT Keys");
    expect(await stored("ada@example.com")).toBeNull();
  });

  test("Confirm email: with it off an OAuth sign-in fails before Supabase is visited", async () => {
    supabase.mailerAutoconfirm = true;
    const { result, reasons } = await quietly(() => send(new Request(`${APP}/auth/login?method=github`)));
    expect(result.status).toBe(500);
    expect(reasons[0]).toContain("turn on Confirm email");
  });

  test("Confirm email: with it off no code signs in, so an emailed link's verifier cannot redeem an OAuth code", async () => {
    const oauth = new URL((await send(new Request(`${APP}/auth/login?method=github`))).headers.get("location") ?? "");
    const posted = await send(postForm("/auth/login", { method: "email", email: ADA.email, return: "/about" }));
    const { code_challenge } = supabase.posted[0].body as { code_challenge: string };
    oauth.searchParams.set("code_challenge", code_challenge);
    supabase.mailerAutoconfirm = true;
    const callback = supabase.approve(oauth, { ...ADA, confirmed: true });
    const { result, reasons } = await quietly(() => send(new Request(callback, { headers: { cookie: loginCookieOf(posted) } })));
    expect(result.status).toBe(500);
    expect(sessionCookieFrom(result)).toBeNull();
    expect(reasons[0]).toContain("turn on Confirm email");
    expect(await stored("ada@example.com")).toBeNull();
  });

  test("Confirm email: with it off an emailed link does not sign in either, as docs/auth/supabase.md says", async () => {
    const posted = await send(postForm("/auth/login", { method: "email", email: ADA.email, return: "/about" }));
    supabase.mailerAutoconfirm = true;
    const { result, reasons } = await quietly(() => send(new Request(supabase.openLink(ADA), { headers: { cookie: loginCookieOf(posted) } })));
    expect(result.status).toBe(500);
    expect(sessionCookieFrom(result)).toBeNull();
    expect(reasons[0]).toContain("turn on Confirm email");
    expect(await stored("ada@example.com")).toBeNull();
  });

  test("Confirm email: when the callback cannot read the project's settings, sign-in fails closed", async () => {
    const posted = await send(postForm("/auth/login", { method: "email", email: ADA.email, return: "/about" }));
    supabase.settingsStatus = 503;
    const { result, reasons } = await quietly(() => send(new Request(supabase.openLink(ADA), { headers: { cookie: loginCookieOf(posted) } })));
    expect(result.status).toBe(500);
    expect(sessionCookieFrom(result)).toBeNull();
    expect(reasons[0]).toContain("/settings answered 503");
  });

  test("the publishable key: one Supabase refuses fails sign-in naming the setting", async () => {
    setUp({ AUTH_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_another-project" });
    const { result, reasons } = await quietly(() => send(new Request(`${APP}/auth/login?method=github`)));
    expect(result.status).toBe(500);
    expect(reasons[0]).toContain("Supabase Auth's /settings answered 401");
    expect(reasons[0]).toContain("check AUTH_SUPABASE_PUBLISHABLE_KEY");
  });

  test("SAML: offering sso with SAML off in the project fails naming both", async () => {
    supabase.samlEnabled = false;
    const { result, reasons } = await quietly(() => send(postForm("/auth/login", { method: "sso", email: "grace@acme.test" })));
    expect(result.status).toBe(500);
    expect(reasons[0]).toContain("AUTH_SUPABASE_METHODS offers sso, but the Supabase project has SAML 2.0 turned off");
  });
});
