import { describe, expect, spyOn, test } from "bun:test";

import { MemoryCache, NO_CACHE } from "./cache";
import { assertConfig, type Env } from "./config";
import { BUN_PASSWORDS, WASM_PASSWORDS } from "./password_hashing";
import { StoreRateLimiter } from "./rate_limit";
import { D1Store } from "./store/d1";
import { R2Blobs } from "./store/r2";
import { APP, buildEnv, CLERK, CONTENT, FakeD1, FakeR2 } from "./testing/fakes";

const configWith = (overrides: Partial<Env>) => assertConfig(buildEnv(overrides));
const SUPABASE = {
  AUTH_PROVIDER: "supabase",
  AUTH_ISSUER: "https://abcdefghijklmnopqrst.supabase.co/auth/v1",
  AUTH_CLIENT_ID: undefined,
  AUTH_CLIENT_SECRET: undefined,
  AUTH_ADMIN_RULE: "",
  AUTH_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_abc"
} satisfies Partial<Env>;
/** Password sign-in, as AUTH_PROVIDER unset gives it: none of a login provider's settings. */
const PASSWORD_SIGN_IN = { AUTH_PROVIDER: undefined, AUTH_ISSUER: undefined, AUTH_CLIENT_ID: undefined, AUTH_CLIENT_SECRET: undefined } satisfies Partial<Env>;
/** A Supabase project's legacy API key: a JWT whose role is anon, or service_role for the secret one. */
const legacyKey = (role: string) => `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.${Buffer.from(JSON.stringify({ iss: "supabase", role })).toString("base64url")}.signature`;

describe("storage", () => {
  const cloudflare = (overrides: Partial<Env>) => configWith({ STORE: undefined, FILES: undefined, ...overrides });

  test("on Cloudflare the D1 and R2 bindings are the stores, a D1 session for each request that keeps what the schema probe found", async () => {
    const DB = new FakeD1();
    const config = cloudflare({ DB, BLOBS: new FakeR2() });
    expect(config.store).toBeInstanceOf(D1Store);
    expect(config.blobs).toBeInstanceOf(R2Blobs);
    const next = cloudflare({ DB, BLOBS: new FakeR2() }).store;
    expect(next).not.toBe(config.store);
    expect(DB.sessions.map((session) => session.constraint)).toEqual(["first-primary", "first-primary"]);
    const probes = spyOn(DB, "prepare");
    expect(await config.store.hasTable("artifacts")).toBe(true);
    expect(await next.hasTable("artifacts")).toBe(true);
    expect(probes.mock.calls.map(([sql]) => sql)).toEqual(["PRAGMA table_info(artifacts)"]);
  });

  test("another runtime's stores take the bindings' place", () => {
    const env = buildEnv({ DB: new FakeD1(), BLOBS: new FakeR2() });
    const config = assertConfig(env);
    expect(config.store).toBe(env.STORE);
    expect(config.blobs).toBe(env.FILES);
  });

  test("refuses to start without a database or a file store, naming the binding", () => {
    expect(() => cloudflare({ BLOBS: new FakeR2() })).toThrow("bind a D1 database as DB");
    expect(() => cloudflare({ DB: new FakeD1() })).toThrow("bind an R2 bucket as BLOBS");
  });
});

describe("the cache and the rate limits", () => {
  test("a runtime's own limiter takes the database's place where no binding is bound, sized by its setting", () => {
    const made: [string, number][] = [];
    const config = configWith({
      KEY_READS_PER_MINUTE: "7",
      RATE_LIMITER: (name, perMinute, database) => (made.push([name, perMinute]), expect(database).toBeInstanceOf(StoreRateLimiter), { limit: async () => true })
    });
    expect(made).toEqual([
      ["key_writes", 60],
      ["key_reads", 7],
      ["sign_ins", 30],
      ["abuse_reports", 5],
      ["state_writes", 60],
      ["state_reads", 600],
      ["oauth_registrations", 10],
      ["keyless_publishes", 5],
      ["device_logins", 10],
      ["password_attempts", 10]
    ]);
    expect(config.rateLimits.key_reads).not.toBeInstanceOf(StoreRateLimiter);
    expect(configWith({}).rateLimits.key_reads).toBeInstanceOf(StoreRateLimiter);
  });

  test("CACHE_DRIVER is none, memory or redis, and a Worker refuses redis, which only the server runtime opens", () => {
    expect(configWith({ CACHE_DRIVER: "none" }).cache).toBe(NO_CACHE);
    expect(configWith({}).cache).toBeInstanceOf(MemoryCache);
    expect(() => configWith({ CACHE_DRIVER: "redis" })).toThrow("CACHE_DRIVER=redis needs the server runtime");
    expect(() => configWith({ CACHE_DRIVER: "disk" })).toThrow('CACHE_DRIVER is "disk"; use none, memory or redis');
    expect(() => configWith({ CACHE_MEGABYTES: "0" })).toThrow("CACHE_MEGABYTES must be a whole number from 1 to 65536");
  });
});

describe("the two hostnames", () => {
  const refusals: [string, Partial<Env>, string][] = [
    ["no content origin", { CONTENT_ORIGIN: "" }, "CONTENT_ORIGIN is not set. Set APP_ORIGIN and CONTENT_ORIGIN to two hostnames"],
    ["no app origin", { APP_ORIGIN: undefined }, "APP_ORIGIN is not set"],
    ["one host for both", { CONTENT_ORIGIN: APP }, "APP_ORIGIN and CONTENT_ORIGIN are one host. Set CONTENT_ORIGIN to a second hostname"],
    ["a hostname with no scheme", { APP_ORIGIN: "artifacts.example.com" }, "APP_ORIGIN must be an origin"],
    ["a path", { CONTENT_ORIGIN: `${CONTENT}/pages` }, "CONTENT_ORIGIN must be an origin with no path"],
    ["a scheme that is not http", { CONTENT_ORIGIN: "ftp://artifacts-content.test" }, "CONTENT_ORIGIN must be an origin"]
  ];
  for (const [name, overrides, message] of refusals) {
    test(`refuses to start with ${name}, naming the fix`, () => {
      expect(() => configWith(overrides)).toThrow(message);
    });
  }

  test("keeps each origin as a browser writes it in an Origin header", () => {
    const config = configWith({ APP_ORIGIN: ` ${APP.toUpperCase()}:443/ `, CONTENT_ORIGIN: `${CONTENT}/` });
    expect([config.appOrigin, config.contentOrigin]).toEqual([APP, CONTENT]);
  });

  test("two ports of one machine are two hosts", () => {
    expect(configWith({ APP_ORIGIN: "http://localhost:8787", CONTENT_ORIGIN: "http://localhost:8788" }).contentOrigin).toBe("http://localhost:8788");
  });
});

describe("the limits on a version", () => {
  test("default to 500 files and 25 MB, and can be set", () => {
    expect(configWith({}).limits).toEqual({ files: 500, bytes: 25 * 1024 * 1024 });
    expect(configWith({ MAX_FILES: "1000", MAX_MEGABYTES: "100" }).limits).toEqual({ files: 1000, bytes: 100 * 1024 * 1024 });
  });

  for (const [setting, value] of [["MAX_FILES", "0"], ["MAX_FILES", "20000"], ["MAX_MEGABYTES", "2048"], ["MAX_MEGABYTES", "ten"]]) {
    test(`refuses ${setting}=${value}`, () => {
      expect(() => configWith({ [setting]: value })).toThrow(`${setting} must be a whole number from 1 to`);
    });
  }
});

describe("publishing with no key", () => {
  test("is off unless KEYLESS_PUBLISH is true, with 50 files and 5 MB a page, 20 pages waiting a network, 1,000 in all and 60 a minute", () => {
    expect(configWith({}).keyless).toEqual({ enabled: false, files: 50, bytes: 5 * 1024 * 1024, livePerAddress: 20, liveMax: 1000, globalPerMinute: 60 });
    expect(configWith({ KEYLESS_PUBLISH: "false" }).keyless.enabled).toBe(false);
    const set = { KEYLESS_PUBLISH: "true", KEYLESS_MAX_MEGABYTES: "2", KEYLESS_LIVE_PER_ADDRESS: "3", KEYLESS_LIVE_MAX: "40", KEYLESS_GLOBAL_PER_MINUTE: "9" };
    expect(configWith(set).keyless).toEqual({ enabled: true, files: 50, bytes: 2 * 1024 * 1024, livePerAddress: 3, liveMax: 40, globalPerMinute: 9 });
    expect(configWith({ KEYLESS_MAX_MEGABYTES: "50", MAX_MEGABYTES: "10", MAX_FILES: "7" }).keyless).toMatchObject({ files: 7, bytes: 10 * 1024 * 1024 });
  });

  for (const [setting, value, message] of [
    ["KEYLESS_PUBLISH", "yes", 'KEYLESS_PUBLISH is "yes"; use true or false'],
    ["KEYLESS_MAX_MEGABYTES", "0", "KEYLESS_MAX_MEGABYTES must be a whole number from 1 to"],
    ["KEYLESS_LIVE_MAX", "many", "KEYLESS_LIVE_MAX must be a whole number from 1 to"]
  ]) {
    test(`refuses ${setting}=${value}`, () => {
      expect(() => configWith({ [setting]: value })).toThrow(message);
    });
  }
});

describe("the auth settings", () => {
  test("the Clerk preset: Clerk's scopes, the secret in the body", () => {
    const { auth, membersPublish } = configWith({ AUTH_ISSUER: `${CLERK}/` });
    expect(auth).toMatchObject({
      provider: "clerk",
      issuer: CLERK,
      scopes: "openid email profile public_metadata",
      tokenAuthMethod: "client_secret_post",
      staffSessionDays: 30,
      sessionDays: 1,
      allowedDomains: []
    });
    expect(auth.adminRule).toEqual({ domains: ["string.example"], emails: [], claims: [] });
    expect(membersPublish).toBe(false);
  });

  test("a generic provider keeps its issuer as given and defaults to the standard scopes and HTTP Basic", () => {
    const { auth } = configWith({ AUTH_PROVIDER: "oidc", AUTH_ISSUER: "https://tenant.example.auth0.com/", AUTH_ADMIN_RULE: "" });
    expect(auth).toMatchObject({ issuer: "https://tenant.example.auth0.com/", scopes: "openid email profile", tokenAuthMethod: "client_secret_basic" });
  });

  test("Supabase takes its Auth URL as the issuer, the publishable key, and the methods, which default to an emailed link", () => {
    expect(configWith({ ...SUPABASE, AUTH_ISSUER: `${SUPABASE.AUTH_ISSUER}/` }).auth).toMatchObject({
      issuer: SUPABASE.AUTH_ISSUER,
      supabase: { publishableKey: "sb_publishable_abc", methods: [{ name: "email", label: "email" }] }
    });
    const { auth } = configWith({ ...SUPABASE, AUTH_SUPABASE_PUBLISHABLE_KEY: legacyKey("anon"), AUTH_SUPABASE_METHODS: " Google, github=GitHub Enterprise,custom:acme-okta ,email,sso" });
    expect(auth.supabase?.methods).toEqual([
      { name: "google", label: "Google" },
      { name: "github", label: "GitHub Enterprise" },
      { name: "custom:acme-okta", label: "acme-okta" },
      { name: "email", label: "email" },
      { name: "sso", label: "sso" }
    ]);
    expect(configWith({ AUTH_PROVIDER: "oidc", AUTH_ISSUER: "https://login.example.com", AUTH_ADMIN_RULE: "" }).auth.supabase).toBeNull();
  });

  test("with AUTH_PROVIDER unset, people sign in with a password, which needs no login provider", () => {
    const { auth, passwords } = configWith(PASSWORD_SIGN_IN);
    expect(auth).toMatchObject({ provider: "password", issuer: "", clientID: undefined, clientSecret: undefined, supabase: null });
    // A Worker has no hasher of its own to pass, so it hashes with WebAssembly; the server passes Bun's.
    expect(passwords).toBe(WASM_PASSWORDS);
    expect(configWith({ ...PASSWORD_SIGN_IN, PASSWORD_HASHER: BUN_PASSWORDS }).passwords).toBe(BUN_PASSWORDS);
    expect(configWith({ ...PASSWORD_SIGN_IN, AUTH_PROVIDER: "password", AUTH_ALLOWED_DOMAINS: "example.com" }).auth).toMatchObject({ provider: "password", allowedDomains: ["example.com"] });
  });

  test("every setting can be overridden", () => {
    const { auth } = configWith({
      AUTH_PROVIDER: "oidc",
      AUTH_ISSUER: "http://localhost:8080/realms/artifacts",
      AUTH_SCOPES: "openid  email\nprofile groups",
      AUTH_TOKEN_AUTH_METHOD: "client_secret_post",
      AUTH_ALLOWED_DOMAINS: "Acme.example acme.example.org",
      AUTH_BOOTSTRAP_ADMINS: "Founder@Acme.example",
      AUTH_OWNERS: "Lena@Acme.example, ops@acme.example",
      AUTH_STAFF_SESSION_DAYS: "7",
      AUTH_SESSION_DAYS: "3"
    });
    expect(auth).toMatchObject({
      scopes: "openid email profile groups",
      tokenAuthMethod: "client_secret_post",
      allowedDomains: ["acme.example", "acme.example.org"],
      bootstrapAdmins: ["founder@acme.example"],
      owners: ["lena@acme.example", "ops@acme.example"],
      staffSessionDays: 7,
      sessionDays: 3
    });
  });

  const refusals: [string, Partial<Env>, string][] = [
    ["an unknown provider", { AUTH_PROVIDER: "saml" }, 'AUTH_PROVIDER is "saml"; use password, clerk, oidc, github or supabase'],
    [
      "a provider's settings with AUTH_PROVIDER unset",
      { AUTH_PROVIDER: undefined },
      "AUTH_ISSUER is set but AUTH_PROVIDER is not, which means password sign-in: set AUTH_PROVIDER to your login provider, or unset AUTH_ISSUER"
    ],
    [
      "a client for password sign-in",
      { ...PASSWORD_SIGN_IN, AUTH_PROVIDER: "password", AUTH_CLIENT_SECRET: "secret" },
      "AUTH_CLIENT_SECRET does not apply to password sign-in, which needs no login provider; unset it"
    ],
    ["scopes with AUTH_PROVIDER unset", { ...PASSWORD_SIGN_IN, AUTH_SCOPES: "openid" }, "AUTH_SCOPES is set but AUTH_PROVIDER is not"],
    ["a claim term for password sign-in", { ...PASSWORD_SIGN_IN, AUTH_ADMIN_RULE: "claim:role=admin" }, "Password sign-in carries no claims"],
    ["a missing issuer", { AUTH_ISSUER: undefined }, "AUTH_ISSUER must be"],
    ["an http issuer off this machine", { AUTH_PROVIDER: "oidc", AUTH_ISSUER: "http://login.example.com" }, "AUTH_ISSUER must be"],
    ["an issuer with a query", { AUTH_PROVIDER: "oidc", AUTH_ISSUER: "https://login.example.com/?tenant=1" }, "AUTH_ISSUER must be"],
    ["an unknown token method", { AUTH_TOKEN_AUTH_METHOD: "private_key_jwt" }, "AUTH_TOKEN_AUTH_METHOD"],
    ["a bad admin rule", { AUTH_ADMIN_RULE: "admins:everyone" }, "AUTH_ADMIN_RULE"],
    ["a bad allowed domain", { AUTH_ALLOWED_DOMAINS: "@acme.example" }, "AUTH_ALLOWED_DOMAINS"],
    ["a bad bootstrap admin", { AUTH_BOOTSTRAP_ADMINS: "founder" }, "AUTH_BOOTSTRAP_ADMINS"],
    ["an owner who is not an email address", { AUTH_OWNERS: "lena" }, 'AUTH_OWNERS: "lena" is not an email address'],
    ["a session length of zero", { AUTH_SESSION_DAYS: "0" }, "AUTH_SESSION_DAYS"],
    ["a session length that is not a whole number", { AUTH_STAFF_SESSION_DAYS: "1.5" }, "AUTH_STAFF_SESSION_DAYS"],
    ["MEMBERS_PUBLISH that is not true or false", { MEMBERS_PUBLISH: "yes" }, "MEMBERS_PUBLISH"],
    ["an issuer for GitHub", { AUTH_PROVIDER: "github" }, "AUTH_ISSUER does not apply to GitHub"],
    ["a claim term for GitHub", { AUTH_PROVIDER: "github", AUTH_ISSUER: undefined, AUTH_ADMIN_RULE: "claim:site_admin=true" }, "GitHub sign-in carries no claims"],
    ["an org term, which no rule takes", { AUTH_ADMIN_RULE: "org:acme" }, 'AUTH_ADMIN_RULE term "org:acme" is not one of domain:, emails: or claim:'],
    ["Supabase without its publishable key", { ...SUPABASE, AUTH_SUPABASE_PUBLISHABLE_KEY: undefined }, "AUTH_SUPABASE_PUBLISHABLE_KEY is not set"],
    ["a Supabase secret key", { ...SUPABASE, AUTH_SUPABASE_PUBLISHABLE_KEY: "sb_secret_abc" }, "AUTH_SUPABASE_PUBLISHABLE_KEY holds a secret key"],
    ["a legacy service_role key", { ...SUPABASE, AUTH_SUPABASE_PUBLISHABLE_KEY: legacyKey("service_role") }, "AUTH_SUPABASE_PUBLISHABLE_KEY holds a secret key"],
    ["something else as the publishable key", { ...SUPABASE, AUTH_SUPABASE_PUBLISHABLE_KEY: "abc" }, "is not a Supabase publishable key"],
    ["an http Supabase issuer off this machine", { ...SUPABASE, AUTH_ISSUER: "http://abc.supabase.co/auth/v1" }, "such as https://<project ref>.supabase.co/auth/v1"],
    ["a client for Supabase, whose project holds its providers' clients", { ...SUPABASE, AUTH_CLIENT_ID: "client" }, "AUTH_CLIENT_ID does not apply to Supabase sign-in"],
    ["scopes for Supabase", { ...SUPABASE, AUTH_SCOPES: "openid email" }, "AUTH_SCOPES does not apply to Supabase sign-in"],
    ["an unknown Supabase method", { ...SUPABASE, AUTH_SUPABASE_METHODS: "email,myspace" }, '"myspace" is not email, sso, custom:<identifier>'],
    ["a custom provider Supabase could not have named", { ...SUPABASE, AUTH_SUPABASE_METHODS: "custom:Acme Okta" }, '"custom:acme okta" is not'],
    ["a Supabase method listed twice", { ...SUPABASE, AUTH_SUPABASE_METHODS: "github,GitHub=Octo" }, "lists github twice"],
    ["a label on an emailed link", { ...SUPABASE, AUTH_SUPABASE_METHODS: "email=Magic link" }, "email takes no label"],
    ["an admin claim from user_metadata", { ...SUPABASE, AUTH_ADMIN_RULE: "claim:user_metadata.role=admin" }, "AUTH_ADMIN_RULE claim: reads user_metadata.role"],
    ["Supabase settings for another provider", { AUTH_PROVIDER: "oidc", AUTH_ISSUER: "https://login.example.com", AUTH_SUPABASE_METHODS: "email" }, "AUTH_SUPABASE_METHODS applies only to AUTH_PROVIDER=supabase"]
  ];
  for (const [name, overrides, message] of refusals) {
    test(`refuses ${name}`, () => {
      expect(() => configWith(overrides)).toThrow(message);
    });
  }
});
