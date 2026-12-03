// `bun src/cli.ts setup-supabase`: makes one Supabase project the whole backend of a self-hosted String Artifacts
// through Supabase's Management API, as `bun run deploy` does Cloudflare. Each step reads first and changes only what is
// missing, so a second run changes nothing. Whatever only a person can do, or should decide, is reported with where.
import { randomSecret } from "./crypto_helpers";
import { isOAuthMethod, type SupabaseMethod } from "./login/supabase_settings";

export const MANAGEMENT_API = "https://api.supabase.com";
const ASYMMETRIC = new Set(["ES256", "RS256"]);
const BROKEN = new Set(["INIT_FAILED", "REMOVED", "RESTORE_FAILED", "PAUSE_FAILED"]);
const POLL_MS = 5000;
const POLLS = 120;

export type OIDCProvider = { identifier: string; name: string; issuer: string; clientID: string; clientSecret: string };
export type SAMLProvider = { metadataURL: string | null; metadataXML: string | null; domains: string[] };

export type SetupOptions = {
  /** A Management API access token, from SUPABASE_ACCESS_TOKEN. */
  token: string;
  /** An existing project to set up; with none, `create` names the one to make. */
  projectRef: string | null;
  create: { organization: string; name: string; region: string } | null;
  /** The database password, which only a project made here has without being told. */
  databasePassword: string | null;
  appOrigin: string;
  schema: string;
  bucket: string;
  methods: SupabaseMethod[];
  oidc: OIDCProvider | null;
  saml: SAMLProvider | null;
  rotateSigningKey: boolean;
  dryRun: boolean;
};

export type SetupReport = {
  project: { ref: string; region: string; created: boolean };
  /** The server's settings for this project, as environment variables. */
  settings: Record<string, string>;
  /** What this run changed; on a dry run, what it would change. */
  changed: string[];
  /** What is left for a person that nothing here can check. */
  steps: string[];
  /** What stops sign-in or storage from working, each with its fix. */
  problems: string[];
};

export type SetupIO = {
  fetch: typeof fetch;
  say: (line: string) => void;
  /** Applies the migrations through STORE_URL, returning the ones it applied. */
  migrate: (storeURL: string) => Promise<string[]>;
  wait?: (ms: number) => Promise<void>;
};

type Project = { ref: string; region: string; status: string };
type APIKey = { name: string; api_key?: string; type?: string | null };
type SigningKey = { id: string; algorithm: string; status: string };
type Pooler = { database_type: string; db_user: string; db_host: string; db_name: string };

class APIError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

function hintFor(status: number): string {
  if (status === 401) return "; SUPABASE_ACCESS_TOKEN is not a valid access token (make one at supabase.com/dashboard/account/tokens)";
  if (status === 403) return "; the access token's account cannot manage this project";
  return "";
}

/** One API, answering JSON, that fails naming the request and, where its status says it, the fix. */
function client(base: string, headers: Record<string, string>, fetcher: typeof fetch, name: string) {
  return async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetcher(`${base}${path}`, {
      method,
      headers: { ...headers, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    if (!response.ok) throw new APIError(`${name} answered ${method} ${path} with ${response.status}: ${text.slice(0, 300)}${hintFor(response.status)}`, response.status);
    return (text ? JSON.parse(text) : undefined) as T;
  };
}

/** A project ref is 20 lowercase letters; anything else would be put into URLs. */
const PROJECT_REF = /^[a-z]{20}$/;

export async function setUpSupabase(options: SetupOptions, io: SetupIO): Promise<SetupReport> {
  const { dryRun, schema, bucket } = options;
  const wait = io.wait ?? ((ms: number) => Bun.sleep(ms));
  const api = client(MANAGEMENT_API, { authorization: `Bearer ${options.token}` }, io.fetch, "Supabase's Management API");
  const changed: string[] = [];
  const steps: string[] = [];
  const problems: string[] = [];
  const change = (what: string) => {
    changed.push(dryRun ? `would ${what}` : what);
    io.say(`${dryRun ? "would " : ""}${what}`);
  };

  // The project: adopted, or made and waited for until every service it needs answers.
  let project: Project;
  let databasePassword = options.databasePassword;
  const created = options.projectRef === null;
  if (options.projectRef !== null) {
    if (!PROJECT_REF.test(options.projectRef)) throw new Error(`--project-ref must be a project's 20-letter ref; it is "${options.projectRef}"`);
    project = await api<Project>("GET", `/v1/projects/${options.projectRef}`);
    if (project.status === "INACTIVE") throw new Error(`project ${project.ref} is paused: restore it in the Supabase dashboard, then run this again`);
  } else {
    const { organization, name, region } = options.create ?? { organization: "", name: "", region: "" };
    if (dryRun) {
      change(`create project ${name} in ${organization}, in ${region}`);
      return { project: { ref: "", region, created: true }, settings: {}, changed, steps: ["run this again without --dry-run to see the rest of the setup"], problems };
    }
    databasePassword ??= randomSecret();
    project = await api<Project>("POST", "/v1/projects", { name, organization_slug: organization, region, db_pass: databasePassword });
    change(`create project ${name} (${project.ref}) in ${region}`);
  }
  const { ref } = project;
  project = await untilHealthy(api, project, wait, io.say);
  const projectURL = `https://${ref}.supabase.co`;

  // API keys: the publishable key the server sends, and a secret one this run needs for Storage and Supabase Auth.
  const keys = await api<APIKey[]>("GET", `/v1/projects/${ref}/api-keys?reveal=true`);
  let publishable = keys.find((key) => key.type === "publishable")?.api_key;
  if (!publishable) {
    change("create a publishable API key");
    if (!dryRun) publishable = (await api<APIKey>("POST", `/v1/projects/${ref}/api-keys?reveal=true`, { type: "publishable", name: "artifacts" })).api_key;
  }
  let secret = keys.find((key) => key.type === "secret")?.api_key ?? keys.find((key) => key.type === "legacy" && key.name === "service_role")?.api_key;
  async function secretKey(): Promise<string> {
    if (!secret) {
      change("create a secret API key for this setup to reach Storage and Supabase Auth");
      secret = (await api<APIKey>("POST", `/v1/projects/${ref}/api-keys?reveal=true`, { type: "secret", name: "artifacts_setup" })).api_key ?? "";
    }
    return secret;
  }
  // WHY: the gateway turns an sb_secret_ apikey into a service-role token; a legacy key is that token already.
  const asProject = async (base: string) => {
    const key = await secretKey();
    return client(base, { apikey: key, ...(key.startsWith("sb_") ? {} : { authorization: `Bearer ${key}` }) }, io.fetch, `Supabase at ${base}`);
  };

  // Supabase Auth: the callback on Redirect URLs, Confirm email on, SAML for sso, each method's provider turned on.
  const auth = await api<Record<string, unknown>>("GET", `/v1/projects/${ref}/config/auth`);
  const patch: Record<string, unknown> = {};
  const callback = `${options.appOrigin}/auth/callback`;
  const allowed = String(auth.uri_allow_list ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!allowed.includes(callback)) {
    patch.uri_allow_list = [...allowed, callback].join(",");
    change(`add ${callback} to Redirect URLs`);
  }
  if (auth.mailer_autoconfirm !== false) {
    // WHY: on someone else's project this changes sign-up for every app on it, so it is theirs to do.
    if (created) {
      patch.mailer_autoconfirm = false;
      change("turn on Confirm email");
    } else {
      problems.push("Confirm email is off, so Supabase marks any address an OAuth provider gives it confirmed and every sign-in fails: turn it on under Authentication → Sign In / Providers");
    }
  }
  const offersSSO = options.methods.some((method) => method.name === "sso");
  if ((offersSSO || options.saml) && auth.saml_enabled !== true) {
    if (options.saml) {
      patch.saml_enabled = true;
      change("turn on SAML 2.0");
    } else {
      problems.push("AUTH_SUPABASE_METHODS offers sso, but SAML 2.0 is off: run this with --saml-metadata-url and --saml-domain, or turn it on under Authentication → Sign In / Providers (Pro plan and above)");
    }
  }
  for (const method of options.methods) {
    if (method.name === "email" && auth.external_email_enabled === false) problems.push("Email sign-in is off: turn on Email under Authentication → Sign In / Providers");
    if (isOAuthMethod(method.name) && !method.name.startsWith("custom:") && auth[`external_${method.name}_enabled`] === false) {
      problems.push(`${method.label} is off: turn it on under Authentication → Sign In / Providers with its client, registering ${projectURL}/auth/v1/callback with ${method.label}`);
    }
  }
  if (options.methods.some((method) => method.name === "email") && !auth.smtp_host) {
    steps.push("Emailed links go out through Supabase's built-in email, which only mails your team's addresses: set your SMTP server under Authentication → Emails → SMTP Settings");
  }
  if (Object.keys(patch).length && !dryRun) await api("PATCH", `/v1/projects/${ref}/config/auth`, patch);

  // Signing keys: an ES256 key in use, since sign-in refuses tokens signed with the legacy JWT secret.
  const { keys: signing } = await api<{ keys: SigningKey[] }>("GET", `/v1/projects/${ref}/config/auth/signing-keys`);
  const inUse = signing.find((key) => key.status === "in_use");
  if (!inUse || !ASYMMETRIC.has(inUse.algorithm)) {
    let standby = signing.find((key) => key.status === "standby" && ASYMMETRIC.has(key.algorithm));
    if (!standby) {
      change("create an ES256 signing key, on standby");
      if (!dryRun) {
        // WHY: a project not yet moved to signing keys takes its JWT secret in first; Supabase will remove this route.
        if (!signing.length) await api("POST", `/v1/projects/${ref}/config/auth/signing-keys/legacy`).catch((error: unknown) => ignoreNotFound(error));
        standby = await api<SigningKey>("POST", `/v1/projects/${ref}/config/auth/signing-keys`, { algorithm: "ES256", status: "standby" });
      }
    }
    // WHY: rotating changes what every token is signed with, which other services on an existing project may check.
    if (created || options.rotateSigningKey) {
      change("sign tokens with the ES256 key");
      if (!dryRun && standby) await api("PATCH", `/v1/projects/${ref}/config/auth/signing-keys/${standby.id}`, { status: "in_use" });
    } else {
      problems.push(
        `the project signs tokens with ${inUse ? inUse.algorithm : "its legacy JWT secret"}, which sign-in refuses: run this with --rotate-signing-key, or rotate under Project Settings → JWT Keys. A service that checks tokens with the legacy JWT secret needs the project's JWKS after`
      );
    }
  }

  // The schema must stay out of the Data API, which serves exposed schemas to anyone with the publishable key.
  const { db_schema: exposedSchemas } = await api<{ db_schema: string }>("GET", `/v1/projects/${ref}/postgrest`);
  const exposed = exposedSchemas.split(",").map((name) => name.trim()).includes(schema);
  if (exposed) problems.push(`the Data API serves the ${schema} schema to anyone with the publishable key: remove it under Project Settings → Data API → Exposed schemas, or choose another --schema`);

  // Storage: the S3 protocol on, and a private bucket.
  const storage = await api<{ features: { s3Protocol?: { enabled: boolean } } }>("GET", `/v1/projects/${ref}/config/storage`);
  if (!storage.features.s3Protocol?.enabled) {
    change("turn on Storage's S3 protocol");
    if (!dryRun) await api("PATCH", `/v1/projects/${ref}/config/storage`, { features: { s3Protocol: { enabled: true } } });
  }
  const buckets = await api<{ id: string; public: boolean }[]>("GET", `/v1/projects/${ref}/storage/buckets`);
  const existing = buckets.find((found) => found.id === bucket);
  if (existing?.public) {
    problems.push(`bucket ${bucket} is public, so anyone could read its files by their address: turn off Public bucket under Storage → ${bucket} → Edit bucket`);
  } else if (!existing) {
    change(`create the private bucket ${bucket}`);
    if (!dryRun) await (await asProject(`${projectURL}/storage/v1`))("POST", "/bucket", { id: bucket, name: bucket, public: false });
  }
  steps.push("Make an S3 access key under Storage → Settings → S3 Access Keys, and set S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY to it; the Management API cannot make one");

  // Providers this run was given: a custom OpenID Connect one through Supabase Auth's admin API, SAML through Management's.
  if (options.oidc && dryRun && !secret) change(`add the OpenID Connect provider custom:${options.oidc.identifier}, unless it is there`);
  else if (options.oidc) await addOIDCProvider(options.oidc, dryRun, () => asProject(`${projectURL}/auth/v1`), change, problems);
  if (options.saml) {
    const { items } = await api<{ items: { domains?: { domain: string }[] }[] }>("GET", `/v1/projects/${ref}/config/auth/sso/providers`);
    const covered = new Set(items.flatMap((provider) => (provider.domains ?? []).map(({ domain }) => domain)));
    const missing = options.saml.domains.filter((domain) => !covered.has(domain));
    if (missing.length === options.saml.domains.length) {
      change(`add a SAML identity provider for ${missing.join(", ")}`);
      if (!dryRun) {
        await api("POST", `/v1/projects/${ref}/config/auth/sso/providers`, {
          type: "saml",
          ...(options.saml.metadataURL ? { metadata_url: options.saml.metadataURL } : { metadata_xml: options.saml.metadataXML }),
          domains: options.saml.domains,
          attribute_mapping: { keys: { email: { name: "email" } } }
        });
      }
    } else if (missing.length) {
      problems.push(`a SAML identity provider already has ${options.saml.domains.filter((domain) => covered.has(domain)).join(", ")}, but not ${missing.join(", ")}: add those under Authentication → SSO`);
    }
  }

  // The records: migrated through the session pooler into the schema, never into public.
  const pooler = (await api<Pooler[]>("GET", `/v1/projects/${ref}/config/database/pooler`)).find((entry) => entry.database_type === "PRIMARY");
  if (!pooler) throw new Error(`project ${ref} has no pooler for its primary database`);
  const storeURL = (password: string) => `postgres://${pooler.db_user}:${password}@${pooler.db_host}:5432/${pooler.db_name}?schema=${schema}&sslmode=require`;
  if (exposed) {
    steps.push(`Run \`bun src/cli.ts migrate\` once the ${schema} schema is out of the Data API`);
  } else if (!databasePassword) {
    steps.push("Set SUPABASE_DB_PASSWORD to the project's database password and run this again to migrate, or set STORE_URL and run `bun src/cli.ts migrate`");
  } else if (dryRun) {
    change(`migrate the ${schema} schema through the session pooler`);
  } else {
    const applied = await io.migrate(storeURL(encodeURIComponent(databasePassword)));
    if (applied.length) changed.push(`migrate the ${schema} schema through the session pooler: ${applied.length} migrations`);
  }

  const methods = options.methods.map((method) => method.name);
  if (options.oidc && !methods.includes(`custom:${options.oidc.identifier}`)) methods.push(`custom:${options.oidc.identifier}`);
  if (options.saml && !methods.includes("sso")) methods.push("sso");
  return {
    project: { ref, region: project.region, created },
    settings: {
      AUTH_PROVIDER: "supabase",
      AUTH_ISSUER: `${projectURL}/auth/v1`,
      AUTH_SUPABASE_PUBLISHABLE_KEY: publishable ?? "<the publishable key this run would make>",
      AUTH_SUPABASE_METHODS: methods.join(","),
      STORE_URL: storeURL(databasePassword ? encodeURIComponent(databasePassword) : "<database password>"),
      BLOBS_URL: `s3://${bucket}?endpoint=https://${ref}.storage.supabase.co/storage/v1/s3&region=${project.region}`,
      S3_ACCESS_KEY_ID: "<from Storage → Settings → S3 Access Keys>",
      S3_SECRET_ACCESS_KEY: "<that key's secret>"
    },
    changed,
    steps,
    problems
  };
}

function ignoreNotFound(error: unknown): void {
  if (!(error instanceof APIError && error.status === 404)) throw error;
}

/** Waits until the project runs and the services String Artifacts uses answer, ten minutes at most. */
async function untilHealthy(api: ReturnType<typeof client>, project: Project, wait: (ms: number) => Promise<void>, say: (line: string) => void): Promise<Project> {
  for (let poll = 0; poll < POLLS; poll++) {
    if (BROKEN.has(project.status)) throw new Error(`project ${project.ref} is ${project.status}: see it in the Supabase dashboard`);
    if (project.status === "ACTIVE_HEALTHY") {
      const services = await api<{ name: string; healthy: boolean }[]>("GET", `/v1/projects/${project.ref}/health?services=auth,db,pooler,storage`);
      if (services.every((service) => service.healthy)) return project;
      say(`waiting for ${services.filter((service) => !service.healthy).map((service) => service.name).join(", ")}`);
    } else {
      say(`waiting for project ${project.ref}: ${project.status}`);
    }
    await wait(POLL_MS);
    project = await api<Project>("GET", `/v1/projects/${project.ref}`);
  }
  throw new Error(`project ${project.ref} was not healthy after ${(POLLS * POLL_MS) / 60_000} minutes: run this again with --project-ref ${project.ref} once the dashboard shows it running`);
}

async function addOIDCProvider(
  oidc: OIDCProvider,
  dryRun: boolean,
  admin: () => Promise<ReturnType<typeof client>>,
  change: (what: string) => void,
  problems: string[]
): Promise<void> {
  const identifier = `custom:${oidc.identifier}`;
  const call = await admin();
  // WHY: Supabase Auth reads the identifier raw from the path, colon and all; an encoded one is refused.
  const found = await call<{ issuer?: string; client_id?: string }>("GET", `/admin/custom-providers/${identifier}`).catch((error: unknown) => {
    ignoreNotFound(error);
    return null;
  });
  if (found && (found.issuer !== oidc.issuer || found.client_id !== oidc.clientID)) {
    problems.push(`${identifier} exists with issuer ${found.issuer} and client ${found.client_id}: change it under Authentication → Sign In / Providers, or choose another --oidc-identifier`);
    return;
  }
  if (found) return;
  change(`add the OpenID Connect provider ${identifier}`);
  if (dryRun) return;
  await call("POST", "/admin/custom-providers", {
    provider_type: "oidc",
    identifier,
    name: oidc.name,
    client_id: oidc.clientID,
    client_secret: oidc.clientSecret,
    issuer: oidc.issuer,
    scopes: ["openid", "email", "profile"],
    pkce_enabled: true
  });
}

/**
 * `check`'s questions for a server signing in through Supabase, asked of the project with its publishable key:
 * that the key and AUTH_ISSUER reach it, that Confirm email is on, that each method is turned on, and that it
 * publishes a key sign-in can verify tokens with. Throws naming the setting or the dashboard switch to fix.
 */
export async function checkSupabaseSignIn(issuer: string, publishableKey: string, methods: SupabaseMethod[], fetcher: typeof fetch, say: (line: string) => void): Promise<void> {
  const settingsResponse = await fetcher(`${issuer}/settings`, { headers: { apikey: publishableKey, accept: "application/json" } });
  if (!settingsResponse.ok) {
    throw new Error(`Supabase Auth at AUTH_ISSUER ${issuer} answered /settings with ${settingsResponse.status}: check AUTH_ISSUER and AUTH_SUPABASE_PUBLISHABLE_KEY`);
  }
  const settings = (await settingsResponse.json()) as { mailer_autoconfirm?: boolean; saml_enabled?: boolean; external?: Record<string, boolean> };
  const problems: string[] = [];
  if (settings.mailer_autoconfirm !== false) problems.push("Confirm email is off, so every sign-in fails: turn it on under Authentication → Sign In / Providers");
  for (const method of methods) {
    if (method.name === "sso" && settings.saml_enabled !== true) problems.push("AUTH_SUPABASE_METHODS offers sso, but SAML 2.0 is off in the project");
    // WHY: /settings lists Supabase's own providers; a custom: one is not there to check.
    else if (method.name !== "sso" && !method.name.startsWith("custom:") && settings.external?.[method.name] === false) {
      problems.push(`AUTH_SUPABASE_METHODS offers ${method.name}, which is off in the project: turn it on under Authentication → Sign In / Providers`);
    }
  }
  const jwks = (await (await fetcher(`${issuer}/.well-known/jwks.json`, { headers: { apikey: publishableKey } })).json()) as { keys?: { alg?: string }[] };
  if (!(jwks.keys ?? []).some((key) => ASYMMETRIC.has(key.alg ?? ""))) {
    problems.push("the project publishes no ES256 or RS256 key, so it signs with its legacy JWT secret, which sign-in refuses: rotate to an asymmetric key under Project Settings → JWT Keys, or run setup-supabase --rotate-signing-key");
  }
  if (problems.length) throw new Error(`sign-in through Supabase at ${issuer} cannot work: ${problems.join("; ")}`);
  say(`sign-in through Supabase at ${issuer}: ${methods.map((method) => method.name).join(", ")} on, Confirm email on, ES256 or RS256 key published`);
}
