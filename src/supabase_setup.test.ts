import { beforeEach, describe, expect, test } from "bun:test";

import { runCLI } from "./cli";
import { parseSupabaseMethods } from "./login/supabase_settings";
import { Settings } from "./settings";
import { checkSupabaseSignIn, MANAGEMENT_API, setUpSupabase, type SetupOptions } from "./supabase_setup";

const REF = "abcdefghijklmnopqrst";
const PROJECT = `https://${REF}.supabase.co`;
const TOKEN = "sbp_test-token";
const APP = "https://artifacts.example.com";

/**
 * One Supabase project as its owner's access token sees it: the Management API's routes this setup uses (paths and
 * fields from supabase/cli's packages/api openapi.json), and the project's own Storage and Auth admin APIs, which take
 * its secret key. Every write is recorded as "METHOD path".
 */
class FakeSupabaseCloud {
  project = { ref: REF, region: "eu-west-1", status: "ACTIVE_HEALTHY" };
  /** The statuses a project made here passes through before it runs. */
  comingUp: string[] = [];
  apiKeys = [
    { name: "default", type: "publishable", api_key: "sb_publishable_existing" },
    { name: "default", type: "secret", api_key: "sb_secret_existing" }
  ];
  auth: Record<string, unknown> = { uri_allow_list: "http://localhost:3000", mailer_autoconfirm: false, saml_enabled: false, external_email_enabled: true, external_google_enabled: true, smtp_host: "smtp.example.com" };
  signingKeys = [{ id: "legacy", algorithm: "HS256", status: "in_use" }];
  dbSchema = "public,graphql_public";
  s3Protocol = false;
  buckets: { id: string; public: boolean }[] = [];
  sso: { domains: { domain: string }[] }[] = [];
  customProviders = new Map<string, Record<string, unknown>>();
  readonly writes: string[] = [];
  readonly bodies = new Map<string, unknown>();

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    const body = request.method === "GET" ? undefined : await request.json().catch(() => undefined);
    if (request.method !== "GET") {
      this.writes.push(route);
      this.bodies.set(route, body);
    }
    if (url.origin === PROJECT) {
      if (request.headers.get("apikey") !== "sb_secret_existing" && request.headers.get("apikey") !== "sb_secret_made") return Response.json({ msg: "no key" }, { status: 401 });
      if (route === "POST /storage/v1/bucket") return Response.json({ name: this.addBucket(body as { id: string; public: boolean }) });
      const provider = url.pathname.match(/^\/auth\/v1\/admin\/custom-providers\/(.+)$/)?.[1];
      if (provider && request.method === "GET") return this.customProviders.has(provider) ? Response.json(this.customProviders.get(provider)) : Response.json({ error_code: "custom_provider_not_found" }, { status: 404 });
      if (route === "POST /auth/v1/admin/custom-providers") {
        const created = body as { identifier: string };
        this.customProviders.set(created.identifier, created);
        return Response.json(created);
      }
      throw new Error(`the fake project has no ${route}`);
    }
    if (url.origin !== MANAGEMENT_API) throw new Error(`the test fetched ${request.url}`);
    if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) return Response.json({ message: "Unauthorized" }, { status: 401 });
    const base = `/v1/projects/${REF}`;
    if (route === "POST /v1/projects") {
      this.project = { ...this.project, status: this.comingUp.shift() ?? "ACTIVE_HEALTHY" };
      return Response.json(this.project, { status: 201 });
    }
    if (route === `GET ${base}`) {
      if (this.comingUp.length) this.project = { ...this.project, status: this.comingUp.shift() ?? "ACTIVE_HEALTHY" };
      return Response.json(this.project);
    }
    if (route === `GET ${base}/health`) return Response.json(["auth", "db", "pooler", "storage"].map((name) => ({ name, healthy: true, status: "ACTIVE_HEALTHY" })));
    if (route === `GET ${base}/api-keys`) return Response.json(this.apiKeys);
    if (route === `POST ${base}/api-keys`) {
      const { type, name } = body as { type: string; name: string };
      const key = { name, type, api_key: `sb_${type}_made` };
      this.apiKeys.push(key);
      return Response.json(key, { status: 201 });
    }
    if (route === `GET ${base}/config/auth`) return Response.json(this.auth);
    if (route === `PATCH ${base}/config/auth`) return Response.json((this.auth = { ...this.auth, ...(body as object) }));
    if (route === `GET ${base}/config/auth/signing-keys`) return Response.json({ keys: this.signingKeys });
    if (route === `POST ${base}/config/auth/signing-keys`) {
      const key = { id: `key-${this.signingKeys.length}`, algorithm: (body as { algorithm: string }).algorithm, status: "standby" };
      this.signingKeys.push(key);
      return Response.json(key, { status: 201 });
    }
    const rotated = url.pathname.match(/\/config\/auth\/signing-keys\/([\w-]+)$/)?.[1];
    if (request.method === "PATCH" && rotated) {
      this.signingKeys = this.signingKeys.map((key) => (key.id === rotated ? { ...key, status: "in_use" } : key.status === "in_use" ? { ...key, status: "previously_used" } : key));
      return Response.json(this.signingKeys.find((key) => key.id === rotated));
    }
    if (route === `GET ${base}/postgrest`) return Response.json({ db_schema: this.dbSchema, max_rows: 1000 });
    if (route === `GET ${base}/config/storage`) return Response.json({ fileSizeLimit: 52428800, features: { s3Protocol: { enabled: this.s3Protocol } } });
    if (route === `PATCH ${base}/config/storage`) {
      this.s3Protocol = (body as { features: { s3Protocol: { enabled: boolean } } }).features.s3Protocol.enabled;
      return new Response(null, { status: 200 });
    }
    if (route === `GET ${base}/storage/buckets`) return Response.json(this.buckets);
    if (route === `GET ${base}/config/auth/sso/providers`) return Response.json({ items: this.sso });
    if (route === `POST ${base}/config/auth/sso/providers`) {
      this.sso.push({ domains: (body as { domains: string[] }).domains.map((domain) => ({ domain })) });
      return Response.json({ id: "sso-1" }, { status: 201 });
    }
    if (route === `GET ${base}/config/database/pooler`) {
      return Response.json([{ database_type: "PRIMARY", db_user: `postgres.${REF}`, db_host: "aws-0-eu-west-1.pooler.supabase.com", db_port: 6543, db_name: "postgres", pool_mode: "transaction" }]);
    }
    throw new Error(`the fake Management API has no ${route}`);
  }) as typeof fetch;

  private addBucket(bucket: { id: string; public: boolean }): string {
    this.buckets.push({ id: bucket.id, public: bucket.public });
    return bucket.id;
  }
}

let cloud: FakeSupabaseCloud;
let migrated: string[];
let pending: string[];

beforeEach(() => {
  cloud = new FakeSupabaseCloud();
  migrated = [];
  pending = ["0001_init.sql", "0002_organizations.sql"];
});

function optionsWith(overrides: Partial<SetupOptions> = {}): SetupOptions {
  return {
    token: TOKEN,
    projectRef: REF,
    create: null,
    databasePassword: "pass word",
    appOrigin: APP,
    schema: "artifacts",
    bucket: "artifacts",
    methods: parseSupabaseMethods("google,email"),
    oidc: null,
    saml: null,
    rotateSigningKey: false,
    dryRun: false,
    ...overrides
  };
}

const setUp = (overrides: Partial<SetupOptions> = {}) =>
  setUpSupabase(optionsWith(overrides), {
    fetch: cloud.fetch,
    say: () => {},
    wait: async () => {},
    migrate: async (storeURL) => {
      migrated.push(storeURL);
      return pending.splice(0);
    }
  });

describe("setting up a Supabase project", () => {
  test("changes only what an existing project lacks, migrates through the session pooler, and changes nothing the second time", async () => {
    const first = await setUp();
    expect(first.changed).toEqual([
      `add ${APP}/auth/callback to Redirect URLs`,
      "create an ES256 signing key, on standby",
      "turn on Storage's S3 protocol",
      "create the private bucket artifacts",
      "migrate the artifacts schema through the session pooler: 2 migrations"
    ]);
    expect(cloud.auth.uri_allow_list).toBe(`http://localhost:3000,${APP}/auth/callback`);
    expect(cloud.buckets).toEqual([{ id: "artifacts", public: false }]);
    expect(cloud.signingKeys.find((key) => key.algorithm === "ES256")?.status).toBe("standby");
    // WHY: rotating changes what every token on someone else's project is signed with, so it waits for --rotate-signing-key.
    expect(first.problems).toEqual([expect.stringContaining("run this with --rotate-signing-key")]);
    expect(first.settings).toEqual({
      AUTH_PROVIDER: "supabase",
      AUTH_ISSUER: `${PROJECT}/auth/v1`,
      AUTH_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_existing",
      AUTH_SUPABASE_METHODS: "google,email",
      STORE_URL: `postgres://postgres.${REF}:pass%20word@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?schema=artifacts&sslmode=require`,
      BLOBS_URL: `s3://artifacts?endpoint=https://${REF}.storage.supabase.co/storage/v1/s3&region=eu-west-1`,
      S3_ACCESS_KEY_ID: "<from Storage → Settings → S3 Access Keys>",
      S3_SECRET_ACCESS_KEY: "<that key's secret>"
    });
    expect(migrated).toEqual([first.settings.STORE_URL]);

    const writes = cloud.writes.length;
    const second = await setUp();
    expect(second.changed).toEqual([]);
    expect(cloud.writes.length).toBe(writes);
  });

  test("with --rotate-signing-key, signs tokens with the ES256 key, keeping the legacy secret's for those already out", async () => {
    await setUp({ rotateSigningKey: true });
    expect(cloud.signingKeys).toEqual([
      { id: "legacy", algorithm: "HS256", status: "previously_used" },
      { id: "key-1", algorithm: "ES256", status: "in_use" }
    ]);
    expect((await setUp({ rotateSigningKey: true })).problems).toEqual([]);
  });

  test("makes a project, waits until it runs, and gives it Confirm email, an ES256 key in use and a password of its own", async () => {
    cloud.comingUp = ["COMING_UP", "COMING_UP", "ACTIVE_HEALTHY"];
    cloud.auth.mailer_autoconfirm = true;
    const report = await setUp({ projectRef: null, create: { organization: "acme", name: "artifacts", region: "eu-west-1" }, databasePassword: null });
    const { db_pass: password, ...made } = cloud.bodies.get("POST /v1/projects") as { db_pass: string };
    expect(made).toEqual({ name: "artifacts", organization_slug: "acme", region: "eu-west-1" });
    expect(password.length).toBeGreaterThan(30);
    expect(report.settings.STORE_URL).toContain(`:${encodeURIComponent(password)}@`);
    expect(cloud.auth.mailer_autoconfirm).toBe(false);
    expect(cloud.signingKeys.find((key) => key.status === "in_use")?.algorithm).toBe("ES256");
    expect(report.problems).toEqual([]);
    expect(report.project).toEqual({ ref: REF, region: "eu-west-1", created: true });
  });

  test("on a dry run reads everything and writes nothing", async () => {
    const report = await setUp({ dryRun: true, oidc: { identifier: "okta", name: "Okta", issuer: "https://acme.okta.com", clientID: "client", clientSecret: "secret" } });
    expect(cloud.writes).toEqual([]);
    expect(migrated).toEqual([]);
    expect(report.changed.length).toBeGreaterThan(3);
    expect(report.changed.every((line) => line.startsWith("would "))).toBe(true);
  });

  test("names the fix for what it leaves to the project's owner, and does not migrate into an exposed schema", async () => {
    cloud.buckets = [{ id: "artifacts", public: true }];
    cloud.dbSchema = "public,artifacts";
    cloud.auth = { ...cloud.auth, mailer_autoconfirm: true, external_google_enabled: false };
    const report = await setUp({ methods: parseSupabaseMethods("google,email,sso") });
    expect(report.problems).toEqual([
      expect.stringContaining("Confirm email is off"),
      expect.stringContaining("offers sso, but SAML 2.0 is off: run this with --saml-metadata-url"),
      expect.stringContaining(`Google is off: turn it on under Authentication → Sign In / Providers with its client, registering ${PROJECT}/auth/v1/callback`),
      expect.stringContaining("run this with --rotate-signing-key"),
      expect.stringContaining("the Data API serves the artifacts schema"),
      expect.stringContaining("bucket artifacts is public")
    ]);
    expect(cloud.auth.mailer_autoconfirm).toBe(true);
    expect(migrated).toEqual([]);
  });

  test("adds a custom OpenID Connect provider through Supabase Auth with the secret key, and SAML through Management, once each", async () => {
    const oidc = { identifier: "okta", name: "Okta", issuer: "https://acme.okta.com", clientID: "client", clientSecret: "secret" };
    const saml = { metadataURL: "https://idp.acme.com/metadata", metadataXML: null, domains: ["acme.com"] };
    const report = await setUp({ oidc, saml });
    expect(cloud.bodies.get("POST /auth/v1/admin/custom-providers")).toMatchObject({ provider_type: "oidc", identifier: "custom:okta", issuer: oidc.issuer, client_id: "client", pkce_enabled: true });
    expect(cloud.bodies.get(`POST /v1/projects/${REF}/config/auth/sso/providers`)).toEqual({
      type: "saml",
      metadata_url: saml.metadataURL,
      domains: ["acme.com"],
      attribute_mapping: { keys: { email: { name: "email" } } }
    });
    expect(cloud.auth.saml_enabled).toBe(true);
    expect(report.settings.AUTH_SUPABASE_METHODS).toBe("google,email,custom:okta,sso");
    const writes = cloud.writes.length;
    expect((await setUp({ oidc, saml })).changed).toEqual([]);
    expect(cloud.writes.length).toBe(writes);
  });

  test("names the access token when Supabase refuses it", async () => {
    await expect(setUp({ token: "sbp_wrong" })).rejects.toThrow("SUPABASE_ACCESS_TOKEN is not a valid access token");
  });
});

describe("bun src/cli.ts setup-supabase", () => {
  const settings = Settings.load({ APP_ORIGIN: APP });
  const run = async (args: string[], environment: Record<string, string> = { SUPABASE_ACCESS_TOKEN: TOKEN, SUPABASE_DB_PASSWORD: "pass word" }) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCLI(["setup-supabase", ...args], settings, { out: (line) => out.push(line), err: (line) => err.push(line) }, { environment, fetch: cloud.fetch, migrate: async () => [] });
    return { code, out, err };
  };

  test("prints the settings as environment lines, or the whole report with --json, and exits 1 while a problem stands", async () => {
    const plain = await run(["--project-ref", REF]);
    expect(plain.code).toBe(1);
    expect(plain.out).toContain(`AUTH_ISSUER=${PROJECT}/auth/v1`);
    expect(plain.err).toContain("to do: Make an S3 access key under Storage → Settings → S3 Access Keys, and set S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY to it; the Management API cannot make one");
    const json = await run(["--project-ref", REF, "--rotate-signing-key", "--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out[0])).toMatchObject({ project: { ref: REF }, problems: [] });
  });

  test("refuses to start without a token, a project, or a schema the Data API leaves alone", async () => {
    expect((await run(["--project-ref", REF], {})).err[0]).toStartWith("setup-supabase needs a Supabase access token in SUPABASE_ACCESS_TOKEN");
    expect((await run([])).err[0]).toStartWith("setup-supabase needs --project-ref, or --organization, --name and --region");
    expect((await run(["--project-ref", REF, "--schema", "public"])).err[0]).toStartWith("--schema must be letters, digits and _, and not public");
    expect(cloud.writes).toEqual([]);
  });
});

describe("checking sign-in through Supabase", () => {
  const ISSUER = `${PROJECT}/auth/v1`;
  const answer = (settings: object, jwks: object) =>
    (async (input: RequestInfo | URL) => (String(input).endsWith("/settings") ? Response.json(settings) : Response.json(jwks))) as typeof fetch;
  const working = { mailer_autoconfirm: false, saml_enabled: true, external: { email: true, google: true } };
  const asymmetric = { keys: [{ kty: "EC", alg: "ES256", kid: "k" }] };

  test("passes a project whose methods are on, with Confirm email on and an ES256 key published", async () => {
    const lines: string[] = [];
    await checkSupabaseSignIn(ISSUER, "sb_publishable_existing", parseSupabaseMethods("google,email,sso,custom:okta"), answer(working, asymmetric), (line) => lines.push(line));
    expect(lines).toEqual([`sign-in through Supabase at ${ISSUER}: google, email, sso, custom:okta on, Confirm email on, ES256 or RS256 key published`]);
  });

  test("names every reason sign-in would fail", async () => {
    const broken = { mailer_autoconfirm: true, saml_enabled: false, external: { email: true, google: false } };
    const check = checkSupabaseSignIn(ISSUER, "sb_publishable_existing", parseSupabaseMethods("google,sso"), answer(broken, { keys: [] }), () => {});
    await expect(check).rejects.toThrow(
      `sign-in through Supabase at ${ISSUER} cannot work: Confirm email is off, so every sign-in fails: turn it on under Authentication → Sign In / Providers; AUTH_SUPABASE_METHODS offers google, which is off in the project: turn it on under Authentication → Sign In / Providers; AUTH_SUPABASE_METHODS offers sso, but SAML 2.0 is off in the project; the project publishes no ES256 or RS256 key`
    );
    await expect(checkSupabaseSignIn(ISSUER, "sb_publishable_existing", [], answer(working, { keys: [] }), () => {})).rejects.toThrow("publishes no ES256 or RS256 key");
    const refused = (async () => Response.json({ message: "Invalid API key" }, { status: 401 })) as unknown as typeof fetch;
    await expect(checkSupabaseSignIn(ISSUER, "sb_publishable_wrong", [], refused, () => {})).rejects.toThrow("check AUTH_ISSUER and AUTH_SUPABASE_PUBLISHABLE_KEY");
  });
});
