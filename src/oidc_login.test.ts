import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import type { Env } from "./config";
import { getUserByEmail } from "./identity";
import { FakeIssuer, generateSigningKeys, sessionCookieFrom, type Account, type IssuerShape } from "./testing/fake_issuer";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";

const ISSUER = "https://login.test";
const BEA: Account = { sub: "auth0|bea", email: "Bea@Example.com", emailVerified: true, name: "Bea" };

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
let issuer: FakeIssuer;

async function setUp(shape: Partial<IssuerShape> = {}, overrides: Partial<Env> = {}) {
  issuer = await FakeIssuer.create({ origin: ISSUER, ...shape });
  env = buildEnv({ AUTH_PROVIDER: "oidc", AUTH_ISSUER: ISSUER, AUTH_ADMIN_RULE: "", ...overrides });
}

beforeEach(async () => {
  ctx = new FakeContext();
  await setUp();
});

const send = (request: Request) => worker.fetch(request, env, ctx);
const statusOf = async (cookie: string, path: string) => (await send(new Request(`${APP}${path}`, { headers: { cookie } }))).status;
const stored = (email: string) => getUserByEmail(env.STORE, email);

async function expectRefused(response: Response, message: string) {
  expect(response.status).toBe(403);
  expect(await response.text()).toContain(message);
  expect(sessionCookieFrom(response)).toBeNull();
}

/** Runs `work` with console.error silenced, returning the reasons it logged. */
async function quietly<T>(work: () => Promise<T>): Promise<{ result: T; reasons: string[] }> {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const result = await work();
    return { result, reasons: log.mock.calls.map((call) => JSON.parse(String(call[0])).reason ?? JSON.parse(String(call[0])).error) };
  } finally {
    log.mockRestore();
  }
}

describe("signing in through a generic OpenID provider", () => {
  test("discovers the endpoints, sends PKCE, state, nonce and the default scopes, and signs the person in", async () => {
    const login = await issuer.run(() => send(new Request(`${APP}/auth/login?return=/about`)));
    const authorize = new URL(login.headers.get("location") ?? "");
    expect(`${authorize.origin}${authorize.pathname}`).toBe(`${ISSUER}/authorize`);
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
      client_id: "artifacts-client",
      redirect_uri: `${APP}/auth/callback`,
      response_type: "code",
      scope: "openid email profile",
      code_challenge_method: "S256"
    });

    const response = await issuer.signIn(send, BEA, "/about");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/about");
    expect(response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE}=`))).toContain("Max-Age=86400");
    expect(await statusOf(sessionCookieFrom(response) ?? "", "/")).toBe(200);
    expect(await stored("bea@example.com")).toMatchObject({ name: "Bea", organization_id: "team" });
    expect(issuer.calls.slice(-5)).toEqual(["/.well-known/openid-configuration", "/.well-known/openid-configuration", "/token", "/jwks", "/userinfo"]);
  });

  test("authenticates to the token endpoint with HTTP Basic by default, and in the body when configured", async () => {
    await issuer.signIn(send, BEA);
    expect(issuer.tokenAuth).toEqual([{ header: `Basic ${btoa("artifacts-client:client-secret")}`, bodySecret: null }]);

    await setUp({ clientAuth: "client_secret_post" }, { AUTH_TOKEN_AUTH_METHOD: "client_secret_post" });
    expect(sessionCookieFrom(await issuer.signIn(send, BEA))).not.toBeNull();
    expect(issuer.tokenAuth).toEqual([{ header: null, bodySecret: "client-secret" }]);
  });

  test("a client authentication method the provider does not take is a refusal that names it in the log", async () => {
    await setUp({ clientAuth: "client_secret_post" });
    const { result, reasons } = await quietly(() => issuer.signIn(send, BEA));
    await expectRefused(result, "expired or was opened in another browser");
    expect(reasons).toEqual([expect.stringContaining("invalid_client")]);
  });

  test("verifies ES256 ID tokens", async () => {
    await setUp({ algorithm: "ES256" });
    expect(sessionCookieFrom(await issuer.signIn(send, BEA))).not.toBeNull();
  });

  test("refuses an ES256 token signed with another key, and an RS256 token from an issuer that signs ES256", async () => {
    await setUp({ algorithm: "ES256" });
    issuer.forgeWith = (await generateSigningKeys("ES256")).privateKey;
    const forged = await quietly(() => issuer.signIn(send, BEA));
    await expectRefused(forged.result, "We could not verify that sign-in");
    expect(forged.reasons).toEqual(["the ID token's signature does not verify"]);

    issuer.forgeWith = null;
    issuer.idTokenHeader = { alg: "RS256" };
    const swapped = await quietly(() => issuer.signIn(send, BEA));
    await expectRefused(swapped.result, "We could not verify that sign-in");
    expect(swapped.reasons).toEqual(["the ID token is signed with RS256, not ES256"]);
  });

  test("works without a userinfo endpoint, taking everything from the ID token", async () => {
    await setUp({ paths: { authorize: "/authorize", token: "/token", userinfo: null, jwks: "/jwks" } });
    const response = await issuer.signIn(send, BEA);
    expect(sessionCookieFrom(response)).not.toBeNull();
    expect(issuer.calls).not.toContain("/userinfo");
    expect((await stored("bea@example.com"))?.organization_id).toBe("team");
  });

  test("keeps a query the authorization endpoint carries, as Azure AD B2C's policy parameter", async () => {
    issuer.discoveryOverrides = { authorization_endpoint: `${ISSUER}/authorize?p=B2C_1_signin` };
    const login = await issuer.run(() => send(new Request(`${APP}/auth/login`)));
    const authorize = new URL(login.headers.get("location") ?? "");
    expect(authorize.searchParams.get("p")).toBe("B2C_1_signin");
    expect(authorize.searchParams.get("client_id")).toBe("artifacts-client");
  });

  test("takes the issuer from discovery when it differs by a trailing slash, as Auth0's does", async () => {
    await setUp({ issuer: `${ISSUER}/` });
    expect(sessionCookieFrom(await issuer.signIn(send, BEA))).not.toBeNull();
  });

  test("fails loudly on a discovery document for another issuer or with no algorithm it can verify", async () => {
    issuer.discoveryOverrides = { issuer: "https://elsewhere.test" };
    const other = await quietly(() => issuer.run(() => send(new Request(`${APP}/auth/login`))));
    expect(other.result.status).toBe(500);
    expect(other.reasons[0]).toContain("names issuer https://elsewhere.test");

    issuer.discoveryOverrides = { id_token_signing_alg_values_supported: ["HS256", "PS256"] };
    const unsupported = await quietly(() => issuer.run(() => send(new Request(`${APP}/auth/login`))));
    expect(unsupported.result.status).toBe(500);
    expect(unsupported.reasons[0]).toContain("signs ID tokens with HS256, PS256");
  });

  test("refuses a callback that names another issuer, before redeeming the code", async () => {
    const login = await issuer.run(() => send(new Request(`${APP}/auth/login`)));
    const authorize = new URL(login.headers.get("location") ?? "");
    const params = new URLSearchParams({ code: issuer.approve(authorize, BEA), state: authorize.searchParams.get("state") ?? "", iss: "https://elsewhere.test" });
    const { result } = await quietly(() =>
      issuer.run(() => send(new Request(`${APP}/auth/callback?${params}`, { headers: { cookie: (login.headers.get("set-cookie") ?? "").split(";")[0] } })))
    );
    await expectRefused(result, "We could not verify that sign-in");
    expect(issuer.calls).not.toContain("/token");
  });

  test("refuses an address the provider has not verified, and one it reports without saying", async () => {
    await expectRefused(await issuer.signIn(send, { ...BEA, emailVerified: false }), "Verify your email address");
    issuer.idTokenClaims = { email_verified: undefined };
    issuer.userinfo = { email_verified: undefined };
    await expectRefused(await issuer.signIn(send, BEA), "Verify your email address");
    expect(await stored("bea@example.com")).toBeNull();
  });
});

describe("mapping a provider's claims", () => {
  /** Whether a sign-in of `account` gets the Admin page, which the rule's claim: terms decide here. */
  const admits = async (account: typeof BEA) => statusOf(sessionCookieFrom(await issuer.signIn(send, account)) ?? "", "/admin");

  test("matches a claim whose name contains dots whole, as Auth0's namespaced claims do", async () => {
    await setUp({}, { AUTH_ADMIN_RULE: "claim:https://artifacts.example.com/roles=admin" });
    expect(await admits({ ...BEA, claims: { "https://artifacts.example.com/roles": ["admin"] } })).toBe(200);
  });

  test("takes a claim from userinfo when the ID token lacks it, and the ID token's when both have it", async () => {
    await setUp({ userinfoFor: () => ({ groups: ["artifact-admins"] }) }, { AUTH_ADMIN_RULE: "claim:groups=artifact-admins" });
    expect(await admits(BEA)).toBe(200);
    expect(await admits({ ...BEA, claims: { groups: ["readers"] } })).toBe(404);
  });
});
