import { cacheDriver, EdgeCache, openCache, type ContentCache } from "./cache";
import type { BrowserBinding, Cache, D1Database, ExecutionContext, R2Bucket, RateLimit } from "./cloudflare.types";
import { parseAdminRule, parseDomains, parseEmails, type AdminRule } from "./login/admin_rule";
import { assertProjectClaim, assertPublishableKey, parseSupabaseMethods, type SupabaseMethod } from "./login/supabase_settings";
import { resendMailer, type Mailer } from "./mail";
import { BindingRateLimiter, RATE_LIMITS, StoreRateLimiter, type RateLimiter, type RateLimitName } from "./rate_limit";
import { bindingRenderer, cdpRenderer, type OpenRenderer } from "./renderer";
import { slackWebAPI, type SlackAPI, type SlackConfig } from "./slack_api";
import type { Blobs } from "./store/blobs";
import { d1Store } from "./store/d1";
import { R2Blobs } from "./store/r2";
import type { Store } from "./store/store";
import { CLOUDFLARE_NETWORK, type Network } from "./network";
import { WASM_PASSWORDS, type PasswordHasher } from "./password_hashing";
import { BufferedViews, DirectViews, type ViewQueue } from "./views";

export type Env = {
  /** Cloudflare's D1 and R2 bindings, from wrangler.jsonc. */
  DB?: D1Database;
  BLOBS?: R2Bucket;
  /** The record and file stores another runtime opened in their place, its cache, and its limiter where no binding is bound. */
  STORE?: Store;
  FILES?: Blobs;
  CACHE?: ContentCache;
  VIEWS?: ViewQueue;
  RATE_LIMITER?: (name: RateLimitName, perMinute: number, database: RateLimiter) => RateLimiter;
  /** How requests to addresses people give, webhooks' endpoints, are looked up and sent, where the runtime's own resolver should answer. */
  NETWORK?: Network;
  APP_ORIGIN: string;
  CONTENT_ORIGIN: string;
  SIGNING_KEY?: string;
  QUOTA_BYTES?: string;
  QUOTA_ARTIFACTS?: string;
  QUOTA_PUBLISHES_PER_DAY?: string;
  KEY_WRITES_PER_MINUTE?: string;
  KEY_READS_PER_MINUTE?: string;
  SIGN_INS_PER_MINUTE?: string;
  ABUSE_REPORTS_PER_MINUTE?: string;
  STATE_WRITES_PER_MINUTE?: string;
  STATE_READS_PER_MINUTE?: string;
  OAUTH_REGISTRATIONS_PER_MINUTE?: string;
  KEY_WRITES_LIMITER?: RateLimit;
  KEY_READS_LIMITER?: RateLimit;
  SIGN_INS_LIMITER?: RateLimit;
  ABUSE_REPORTS_LIMITER?: RateLimit;
  STATE_WRITES_LIMITER?: RateLimit;
  STATE_READS_LIMITER?: RateLimit;
  /** What one artifact's saved state may hold in all: bytes of JSON, and documents. */
  STATE_MAX_BYTES?: string;
  STATE_MAX_DOCUMENTS?: string;
  OAUTH_REGISTRATIONS_LIMITER?: RateLimit;
  /** "true" lets an agent publish with no key, as a page a person claims within 24 hours; off unless set. */
  KEYLESS_PUBLISH?: string;
  /** What one such page may hold, and how many may wait to be claimed: from one address, and in all. */
  KEYLESS_MAX_MEGABYTES?: string;
  KEYLESS_LIVE_PER_ADDRESS?: string;
  KEYLESS_LIVE_MAX?: string;
  KEYLESS_PUBLISHES_PER_MINUTE?: string;
  KEYLESS_PUBLISHES_LIMITER?: RateLimit;
  /** Publishes with no key a minute from everyone together, which the database counts on every runtime. */
  KEYLESS_GLOBAL_PER_MINUTE?: string;
  MAX_CONNECTION_DAYS?: string;
  DEVICE_LOGINS_PER_MINUTE?: string;
  DEVICE_LOGINS_LIMITER?: RateLimit;
  DEVICE_CODE_MINUTES?: string;
  /** With password sign-in, tries a minute for one email address, whoever makes them. */
  PASSWORD_ATTEMPTS_PER_MINUTE?: string;
  PASSWORD_ATTEMPTS_LIMITER?: RateLimit;
  /** What hashes passwords: the server passes Bun's argon2id, and a Worker, which has none, uses WebAssembly's. */
  PASSWORD_HASHER?: PasswordHasher;
  TRASH_DAYS?: string;
  ANALYTICS_DAYS?: string;
  KNOWLEDGE_STALE_DAYS?: string;
  AUTH_PROVIDER?: string;
  AUTH_ISSUER?: string;
  AUTH_CLIENT_ID?: string;
  AUTH_CLIENT_SECRET?: string;
  AUTH_SCOPES?: string;
  AUTH_TOKEN_AUTH_METHOD?: string;
  /** With AUTH_PROVIDER=supabase, the project's publishable key and the ways the sign-in page offers. */
  AUTH_SUPABASE_PUBLISHABLE_KEY?: string;
  AUTH_SUPABASE_METHODS?: string;
  AUTH_ADMIN_RULE?: string;
  AUTH_ALLOWED_DOMAINS?: string;
  AUTH_BOOTSTRAP_ADMINS?: string;
  /** Email addresses of the owners: team admins who may also share any page of the team. */
  AUTH_OWNERS?: string;
  AUTH_STAFF_SESSION_DAYS?: string;
  AUTH_SESSION_DAYS?: string;
  MEMBERS_PUBLISH?: string;
  /** What one version may hold: how many files, and how many megabytes in all. */
  MAX_FILES?: string;
  MAX_MEGABYTES?: string;
  /** none, memory (the default) or redis, which only the server runtime opens; and how much memory it may use. */
  CACHE_DRIVER?: string;
  CACHE_MEGABYTES?: string;
  /** Origins of the chat hosts whose frames may show artifact pages inline (MCP Apps), besides APP_ORIGIN. */
  UI_FRAME_ANCESTORS?: string;
  /** Cloudflare Browser Run (`browser` in wrangler.jsonc), which renders thumbnails. */
  BROWSER?: BrowserBinding;
  /** Elsewhere, a browser that renders thumbnails over the Chrome DevTools Protocol: ws://, wss://, http:// or https://. */
  BROWSER_URL?: string;
  /** What renders thumbnails, which another runtime or a test passes in place of the two above. */
  RENDERER?: OpenRenderer;
  /** The Slack app's bot token and signing secret: Slack notifications need the token, link unfurls both. */
  SLACK_BOT_TOKEN?: string;
  SLACK_SIGNING_SECRET?: string;
  /** What calls Slack's Web API, which a test or the preview passes in place of SLACK_BOT_TOKEN. */
  SLACK_API?: SlackAPI;
  /** Who notification emails come from, such as `String Artifacts <artifacts@example.com>`, and the Resend key that sends them. */
  MAIL_FROM?: string;
  RESEND_API_KEY?: string;
  /** What sends notification emails, which a test or the preview passes in place of RESEND_API_KEY. */
  MAILER?: Mailer;
};

export const LOGIN_PROVIDERS = ["clerk", "oidc", "github", "supabase", "password"] as const;
export type LoginProviderName = (typeof LOGIN_PROVIDERS)[number];
export type TokenAuthMethod = "client_secret_basic" | "client_secret_post";

/** How people sign in and who among them is an admin; docs/auth/README.md documents each setting. */
export type AuthConfig = {
  provider: LoginProviderName;
  /** Empty for GitHub, which has no issuer. Supabase's is its Auth URL, which is also the iss of its tokens. */
  issuer: string;
  /** Supabase sign-in only: the project's publishable key, sent as apikey, and the methods the sign-in page offers. */
  supabase: { publishableKey: string; methods: SupabaseMethod[] } | null;
  clientID?: string;
  clientSecret?: string;
  scopes: string;
  tokenAuthMethod: TokenAuthMethod;
  adminRule: AdminRule;
  bootstrapAdmins: string[];
  /** AUTH_OWNERS, lowercased: whom being the team's admin also lets share any page in it. */
  owners: string[];
  /** Empty: any domain may sign in. */
  allowedDomains: string[];
  staffSessionDays: number;
  sessionDays: number;
};

/** The defaults the team and each key get; admins override them for the team and per key. */
export type Quotas = { bytes: number; artifacts: number; publishesPerDay: number };

export type Config = {
  store: Store;
  blobs: Blobs;
  appOrigin: string;
  contentOrigin: string;
  signingKey: string;
  auth: AuthConfig;
  /** Whether people who are not admins publish: the instance default of the team setting members_publish. */
  membersPublish: boolean;
  limits: { files: number; bytes: number };
  /** What one artifact's saved state may hold, shared and private together. */
  state: { bytes: number; documents: number };
  /**
   * Publishing with no key, off unless KEYLESS_PUBLISH says: what one unclaimed page may hold, how many may wait at once,
   * and how many everyone together may publish a minute.
   */
  keyless: { enabled: boolean; files: number; bytes: number; livePerAddress: number; liveMax: number; globalPerMinute: number };
  trashDays: number;
  /** How many days views are kept, unless the team sets an analytics_days of its own. */
  analyticsDays: number;
  /** How many days a knowledge entry goes unverified before it is flagged stale. */
  staleDays: number;
  quotas: Quotas;
  rateLimits: Record<RateLimitName, RateLimiter>;
  /** How long an OAuth connection may last at most, in days, unless the team says; null for no limit. */
  maxConnectionDays: number | null;
  /** How long a device login's codes work, in minutes. */
  deviceCodeMinutes: number;
  /** Version manifests and file bytes, which never change; never who may read them. */
  cache: ContentCache;
  /** Where page views and beacons wait to be written. */
  views: ViewQueue;
  /** Keeps `work` running after the response: the request's waitUntil, or just started outside a request. */
  defer(work: Promise<unknown>): void;
  network: Network;
  /** What the content origin's frame-ancestors allows besides the app origin: the hosts that show pages inline. */
  uiFrameAncestors: string[];
  /** Opens the browser thumbnails are rendered in; null renders none. */
  renderer: OpenRenderer | null;
  /** The Slack app, once it has a bot token; null sends nothing to Slack and unfurls nothing. */
  slack: SlackConfig | null;
  /** Sends notification emails; null sends none. */
  mailer: Mailer | null;
  /** Hashes and checks passwords, for password sign-in. */
  passwords: PasswordHasher;
};

/** The most days the team or MAX_CONNECTION_DAYS may let a connection last. */
export const LONGEST_CONNECTION_DAYS = 3650;

const DEFAULT_TRASH_DAYS = 30;
// WHY: each file is a storage write, which a caller with no key should not make hundreds of at a time.
const KEYLESS_MAX_FILES = 50;

/** A trash window: a whole number of days from 0 to 3650, or null for anything else, nothing included. */
export function trashDaysFrom(value: unknown): number | null {
  const text = String(value ?? "").trim();
  const days = text === "" ? Number.NaN : Number(text);
  return Number.isInteger(days) && days >= 0 && days <= 3650 ? days : null;
}

function parseTrashDays(value: string | undefined): number {
  if (String(value ?? "").trim() === "") return DEFAULT_TRASH_DAYS;
  const days = trashDaysFrom(value);
  if (days === null) throw new Error("TRASH_DAYS must be a whole number of days from 0 to 3650");
  return days;
}

const PROVIDER_DEFAULTS: Record<LoginProviderName, { scopes: string; tokenAuthMethod: TokenAuthMethod }> = {
  // WHY: Clerk keeps an application's own fields about a person in public_metadata, which a claim: admin term reads.
  clerk: { scopes: "openid email profile public_metadata", tokenAuthMethod: "client_secret_post" },
  // WHY: RFC 6749 §2.3.1 makes HTTP Basic the one method every authorization server must accept.
  oidc: { scopes: "openid email profile", tokenAuthMethod: "client_secret_basic" },
  github: { scopes: "read:user user:email", tokenAuthMethod: "client_secret_post" },
  // Scopes and client authentication are the project's business with each provider; String Artifacts uses neither.
  supabase: { scopes: "", tokenAuthMethod: "client_secret_basic" },
  // Password sign-in has no provider to ask for anything.
  password: { scopes: "", tokenAuthMethod: "client_secret_basic" }
};

function optional(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

function days(name: string, value: string | undefined, fallback: number): number {
  const text = optional(value);
  if (text === undefined) return fallback;
  const parsed = Number(text);
  if (!/^\d+$/.test(text) || parsed < 1 || parsed > 365) throw new Error(`${name} must be a whole number of days from 1 to 365`);
  return parsed;
}

/** https, or http on this machine for a provider run locally. */
export function isAllowedIssuerURL(value: string): boolean {
  try {
    const url = new URL(value);
    const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return (url.protocol === "https:" || local) && !url.search && !url.hash;
  } catch {
    return false;
  }
}

/** The one team the deployment runs as, recorded as its organization: every member, service, agent, folder and page is in it. */
export const TEAM = { id: "team", name: "Team" } as const;

function assertAuthConfig(env: Env): AuthConfig {
  const chosen = optional(env.AUTH_PROVIDER);
  // Unset is password sign-in, which needs nothing outside the server's own database.
  const provider = chosen ?? "password";
  if (!(LOGIN_PROVIDERS as readonly string[]).includes(provider)) {
    throw new Error(`AUTH_PROVIDER is "${provider}"; use password, clerk, oidc, github or supabase (docs/auth/README.md)`);
  }
  const name = provider as LoginProviderName;
  const defaults = PROVIDER_DEFAULTS[name];
  const adminRule = parseAdminRule(env.AUTH_ADMIN_RULE);
  const issuer = optional(env.AUTH_ISSUER);
  const tokenAuthMethod = optional(env.AUTH_TOKEN_AUTH_METHOD);

  if (name === "password") {
    // WHY: the server checks passwords itself, so a provider's settings would silently do nothing. With AUTH_PROVIDER
    // unset, one most likely means the provider was left out.
    const ignored = { AUTH_ISSUER: issuer, AUTH_CLIENT_ID: env.AUTH_CLIENT_ID, AUTH_CLIENT_SECRET: env.AUTH_CLIENT_SECRET, AUTH_SCOPES: env.AUTH_SCOPES, AUTH_TOKEN_AUTH_METHOD: tokenAuthMethod };
    for (const [setting, value] of Object.entries(ignored)) {
      if (!optional(value)) continue;
      throw new Error(
        chosen
          ? `${setting} does not apply to password sign-in, which needs no login provider; unset it`
          : `${setting} is set but AUTH_PROVIDER is not, which means password sign-in: set AUTH_PROVIDER to your login provider, or unset ${setting}`
      );
    }
    if (adminRule.claims.length) throw new Error("Password sign-in carries no claims; use domain: or emails: in AUTH_ADMIN_RULE");
  } else if (name === "github") {
    // WHY: GitHub has no issuer or other claims, so these settings would silently do nothing.
    for (const [setting, value] of Object.entries({ AUTH_ISSUER: issuer, AUTH_TOKEN_AUTH_METHOD: tokenAuthMethod })) {
      if (value) throw new Error(`${setting} does not apply to GitHub sign-in; unset it`);
    }
    if (adminRule.claims.length) throw new Error("GitHub sign-in carries no claims; use domain: or emails: in AUTH_ADMIN_RULE");
  } else if (!issuer || !isAllowedIssuerURL(issuer)) {
    const example = name === "supabase" ? "https://<project ref>.supabase.co/auth/v1" : "https://login.example.com";
    throw new Error(`AUTH_ISSUER must be the provider's https issuer URL, such as ${example}; it is "${issuer ?? ""}"`);
  }
  const supabaseSettings = { AUTH_SUPABASE_PUBLISHABLE_KEY: env.AUTH_SUPABASE_PUBLISHABLE_KEY, AUTH_SUPABASE_METHODS: env.AUTH_SUPABASE_METHODS };
  if (name === "supabase") {
    // WHY: the Supabase project holds each provider's client and scopes, so these would silently do nothing.
    const ignored = { AUTH_CLIENT_ID: env.AUTH_CLIENT_ID, AUTH_CLIENT_SECRET: env.AUTH_CLIENT_SECRET, AUTH_SCOPES: env.AUTH_SCOPES, AUTH_TOKEN_AUTH_METHOD: tokenAuthMethod };
    for (const [setting, value] of Object.entries(ignored)) {
      if (optional(value)) throw new Error(`${setting} does not apply to Supabase sign-in, whose providers are set up in the Supabase project; unset it`);
    }
    for (const { path } of adminRule.claims) assertProjectClaim("AUTH_ADMIN_RULE claim:", path);
  } else {
    for (const [setting, value] of Object.entries(supabaseSettings)) {
      if (optional(value)) throw new Error(`${setting} applies only to AUTH_PROVIDER=supabase; unset it`);
    }
  }
  if (tokenAuthMethod && tokenAuthMethod !== "client_secret_basic" && tokenAuthMethod !== "client_secret_post") {
    throw new Error(`AUTH_TOKEN_AUTH_METHOD is "${tokenAuthMethod}"; use client_secret_basic or client_secret_post`);
  }

  return {
    provider: name,
    // WHY: Clerk's ID tokens and Supabase's access tokens are checked against this byte for byte, and neither iss has a
    // trailing slash. A generic issuer is kept as given and matched against its discovery document instead.
    issuer: name === "clerk" || name === "supabase" ? issuer!.replace(/\/+$/, "") : issuer ?? "",
    supabase:
      name === "supabase"
        ? { publishableKey: assertPublishableKey(supabaseSettings.AUTH_SUPABASE_PUBLISHABLE_KEY), methods: parseSupabaseMethods(supabaseSettings.AUTH_SUPABASE_METHODS) }
        : null,
    clientID: optional(env.AUTH_CLIENT_ID),
    clientSecret: optional(env.AUTH_CLIENT_SECRET),
    scopes: optional(env.AUTH_SCOPES)?.replace(/\s+/g, " ") ?? defaults.scopes,
    tokenAuthMethod: (tokenAuthMethod as TokenAuthMethod | undefined) ?? defaults.tokenAuthMethod,
    adminRule,
    bootstrapAdmins: parseEmails("AUTH_BOOTSTRAP_ADMINS", env.AUTH_BOOTSTRAP_ADMINS ?? ""),
    owners: parseEmails("AUTH_OWNERS", env.AUTH_OWNERS ?? ""),
    allowedDomains: parseDomains("AUTH_ALLOWED_DOMAINS", env.AUTH_ALLOWED_DOMAINS ?? ""),
    staffSessionDays: days("AUTH_STAFF_SESSION_DAYS", env.AUTH_STAFF_SESSION_DAYS, 30),
    sessionDays: days("AUTH_SESSION_DAYS", env.AUTH_SESSION_DAYS, 1)
  };
}

function whole(name: string, value: string | undefined, fallback: number, max: number): number {
  const text = optional(value);
  if (text === undefined) return fallback;
  const parsed = Number(text);
  if (!/^\d+$/.test(text) || parsed < 1 || parsed > max) throw new Error(`${name} must be a whole number from 1 to ${max}`);
  return parsed;
}

function flag(name: string, value: string | undefined, fallback: boolean): boolean {
  const text = optional(value);
  if (text === undefined) return fallback;
  if (text === "true" || text === "false") return text === "true";
  throw new Error(`${name} is "${text}"; use true or false`);
}

function wholeNumber(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a whole number, not ${raw}`);
  return value;
}

/** An origin, with a *. wildcard allowed for the host, or a scheme other than http and https, such as vscode-webview:. */
export const FRAME_ANCESTOR = /^(?:[a-z][a-z0-9+.-]*:\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?|(?!https?:)[a-z][a-z0-9+.-]*:)$/i;

/** The sources go into a CSP header as they are, so anything but a plain origin or scheme is refused. */
function parseFrameAncestors(value: string | undefined): string[] {
  const sources = (value ?? "").split(/\s+/).filter(Boolean);
  for (const source of sources) {
    if (!FRAME_ANCESTOR.test(source)) {
      throw new Error(`UI_FRAME_ANCESTORS lists origins, such as https://claude.ai or https://*.example.com, and schemes such as vscode-webview:, separated by spaces; "${source}" is neither`);
    }
  }
  return sources;
}

/** Cloudflare's binding where one is bound; elsewhere a bucket in the database, sized by the var, or the runtime's own in front of it. */
function rateLimiters(env: Env, store: Store): Record<RateLimitName, RateLimiter> {
  const entries = Object.entries(RATE_LIMITS).map(([name, limit]) => {
    const binding = env[limit.binding];
    if (binding) return [name, new BindingRateLimiter(binding)];
    const perMinute = wholeNumber(env[limit.perMinute], limit.perMinute, limit.fallback);
    const database = new StoreRateLimiter(store, name, perMinute, 60_000);
    return [name, env.RATE_LIMITER?.(name as RateLimitName, perMinute, database) ?? database];
  });
  return Object.fromEntries(entries) as Record<RateLimitName, RateLimiter>;
}

/** The memory a cache may use: CACHE_MEGABYTES, or the runtime's own default. */
export function cacheBytes(env: Pick<Env, "CACHE_MEGABYTES">, fallbackMegabytes: number): number {
  return whole("CACHE_MEGABYTES", env.CACHE_MEGABYTES, fallbackMegabytes, 65_536) * 1024 * 1024;
}

// WHY: an isolate has 128 MB in all, and the Cache API behind its memory holds what every isolate nearby shares.
const WORKER_CACHE_MEGABYTES = 8;

// WHY: the Worker reads its config on every request; one cache per database lasts as long as the isolate does.
const workerCaches = new WeakMap<object, ContentCache>();

/**
 * The cache the server runtime opened, or the Worker's own: memory, and on Cloudflare the Cache API behind it, which
 * every isolate in a data center shares. Redis needs the server runtime, which opens it from REDIS_URL.
 */
function contentCache(env: Env, database: object): ContentCache {
  if (env.CACHE) return env.CACHE;
  const driver = cacheDriver(env.CACHE_DRIVER);
  if (driver === "redis") throw new Error("CACHE_DRIVER=redis needs the server runtime (src/server.ts) and REDIS_URL; a Worker caches in memory and in the Cache API");
  let cache = workerCaches.get(database);
  if (!cache) {
    const edge = (globalThis as { caches?: { open(name: string): Promise<Cache> } }).caches;
    cache = openCache(driver, cacheBytes(env, WORKER_CACHE_MEGABYTES), edge ? new EdgeCache(() => edge.open("artifacts-content"), originOf(env.CONTENT_ORIGIN)!) : null);
    workerCaches.set(database, cache);
  }
  return cache;
}

const workerViews = new WeakMap<object, ViewQueue>();

/** The view queue the server runtime opened, or the Worker's own, over the database `database` names. */
function viewQueue(env: Env, database: object, store: Store): ViewQueue {
  if (env.VIEWS) return env.VIEWS;
  let views = workerViews.get(database);
  if (!views) {
    // WHY: a Worker has no process that outlives its requests, so it writes right after each response, with whatever else its isolate has waiting.
    views = cacheDriver(env.CACHE_DRIVER) === "none" ? new DirectViews(store) : new BufferedViews(store, 0);
    workerViews.set(database, views);
  }
  return views;
}

const EXAMPLE_ORIGINS = { APP_ORIGIN: "https://artifacts.example.com", CONTENT_ORIGIN: "https://artifacts-content.example.com" };
const OWN_HOST = "artifact pages need a host apart from the app's";

/**
 * The origin an http or https URL with no path names, as browsers write it in an Origin header (lowercase, no
 * default port, no trailing slash), or null for anything else.
 */
export function originOf(value: string | undefined): string | null {
  const text = value?.trim() ?? "";
  if (!URL.canParse(text)) return null;
  const url = new URL(text);
  const plain = url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password;
  return plain && (url.protocol === "https:" || url.protocol === "http:") ? url.origin : null;
}

/** What keeps APP_ORIGIN and CONTENT_ORIGIN from being origins on two hosts, naming the fix, or null. */
export function originsProblem(env: Pick<Env, "APP_ORIGIN" | "CONTENT_ORIGIN">): string | null {
  for (const name of ["APP_ORIGIN", "CONTENT_ORIGIN"] as const) {
    if (!env[name]?.trim()) {
      return `${name} is not set. Set APP_ORIGIN and CONTENT_ORIGIN to two hostnames, such as ${EXAMPLE_ORIGINS.APP_ORIGIN} and ${EXAMPLE_ORIGINS.CONTENT_ORIGIN}: ${OWN_HOST}.`;
    }
    if (!originOf(env[name])) return `${name} must be an origin with no path, such as ${EXAMPLE_ORIGINS[name]}.`;
  }
  if (new URL(originOf(env.APP_ORIGIN)!).host === new URL(originOf(env.CONTENT_ORIGIN)!).host) {
    return `APP_ORIGIN and CONTENT_ORIGIN are one host. Set CONTENT_ORIGIN to a second hostname, such as ${EXAMPLE_ORIGINS.CONTENT_ORIGIN}: ${OWN_HOST}.`;
  }
  return null;
}

/** What originsProblem found, which the Worker answers with in place of any page. */
export class OriginsError extends Error {}

/** Throws on a missing var or secret, so a half-configured deploy fails every request loudly. `ctx` is the request's, which keeps deferred writes alive. */
export function assertConfig(env: Env, ctx?: ExecutionContext): Config {
  const origins = originsProblem(env);
  if (origins) throw new OriginsError(origins);
  const signingKey = env.SIGNING_KEY?.trim();
  if (!signingKey) throw new Error("SIGNING_KEY is not set; run `wrangler secret put SIGNING_KEY`");
  // A D1 session per request, which assertConfig is called for.
  const store = env.STORE ?? (env.DB && d1Store(env.DB).session());
  if (!store) throw new Error("No database: bind a D1 database as DB in wrangler.jsonc");
  const blobs = env.FILES ?? (env.BLOBS && new R2Blobs(env.BLOBS));
  if (!blobs) throw new Error("No file storage: bind an R2 bucket as BLOBS in wrangler.jsonc");
  // WHY: versions.bytes is a 32-bit integer in Postgres, so a version stays under 2 GB.
  const limits = { files: whole("MAX_FILES", env.MAX_FILES, 500, 10_000), bytes: whole("MAX_MEGABYTES", env.MAX_MEGABYTES, 25, 1024) * 1024 * 1024 };
  const network = env.NETWORK ?? CLOUDFLARE_NETWORK;
  return {
    store,
    blobs,
    // WHY: form posts are checked against the Origin header byte for byte, so a trailing slash would refuse them all.
    appOrigin: originOf(env.APP_ORIGIN)!,
    contentOrigin: originOf(env.CONTENT_ORIGIN)!,
    signingKey,
    auth: assertAuthConfig(env),
    membersPublish: flag("MEMBERS_PUBLISH", env.MEMBERS_PUBLISH, true),
    limits,
    // WHY: saved state lives in the database, and D1 holds at most 10 GB for the whole instance.
    state: {
      bytes: whole("STATE_MAX_BYTES", env.STATE_MAX_BYTES, 1024 * 1024, 64 * 1024 * 1024),
      documents: whole("STATE_MAX_DOCUMENTS", env.STATE_MAX_DOCUMENTS, 1000, 100_000)
    },
    keyless: {
      enabled: flag("KEYLESS_PUBLISH", env.KEYLESS_PUBLISH, false),
      // WHY: a page published with no key becomes a version once claimed, which MAX_FILES and MAX_MEGABYTES cap.
      files: Math.min(KEYLESS_MAX_FILES, limits.files),
      bytes: Math.min(whole("KEYLESS_MAX_MEGABYTES", env.KEYLESS_MAX_MEGABYTES, 5, 1024) * 1024 * 1024, limits.bytes),
      livePerAddress: whole("KEYLESS_LIVE_PER_ADDRESS", env.KEYLESS_LIVE_PER_ADDRESS, 20, 100_000),
      liveMax: whole("KEYLESS_LIVE_MAX", env.KEYLESS_LIVE_MAX, 1000, 1_000_000),
      globalPerMinute: whole("KEYLESS_GLOBAL_PER_MINUTE", env.KEYLESS_GLOBAL_PER_MINUTE, 60, 100_000)
    },
    trashDays: parseTrashDays(env.TRASH_DAYS),
    analyticsDays: whole("ANALYTICS_DAYS", env.ANALYTICS_DAYS, 90, 3650),
    staleDays: whole("KNOWLEDGE_STALE_DAYS", env.KNOWLEDGE_STALE_DAYS, 90, 3650),
    quotas: {
      bytes: wholeNumber(env.QUOTA_BYTES, "QUOTA_BYTES", 5 * 1024 ** 3),
      artifacts: wholeNumber(env.QUOTA_ARTIFACTS, "QUOTA_ARTIFACTS", 5000),
      publishesPerDay: wholeNumber(env.QUOTA_PUBLISHES_PER_DAY, "QUOTA_PUBLISHES_PER_DAY", 500)
    },
    rateLimits: rateLimiters(env, store),
    maxConnectionDays: optional(env.MAX_CONNECTION_DAYS) === undefined ? null : whole("MAX_CONNECTION_DAYS", env.MAX_CONNECTION_DAYS, 1, LONGEST_CONNECTION_DAYS),
    deviceCodeMinutes: whole("DEVICE_CODE_MINUTES", env.DEVICE_CODE_MINUTES, 10, 60),
    cache: contentCache(env, env.STORE ?? env.DB!),
    // The binding's own store, not this request's session, since the writes outlive it.
    views: viewQueue(env, env.STORE ?? env.DB!, env.STORE ?? d1Store(env.DB!)),
    defer: (work) => (ctx ? ctx.waitUntil(work) : void work),
    network,
    uiFrameAncestors: parseFrameAncestors(env.UI_FRAME_ANCESTORS),
    renderer: renderer(env, network),
    slack: slack(env, network),
    mailer: mailer(env, network),
    // WHY: a Worker has no argon2id of its own, and its PBKDF2 stops short of what OWASP asks (src/password_hashing.ts).
    passwords: env.PASSWORD_HASHER ?? WASM_PASSWORDS
  };
}

/** The Browser Run binding where one is bound, else the browser BROWSER_URL names, else none. */
function renderer(env: Env, network: Network): OpenRenderer | null {
  if (env.RENDERER) return env.RENDERER;
  if (env.BROWSER) return bindingRenderer(env.BROWSER);
  const address = optional(env.BROWSER_URL);
  if (address === undefined) return null;
  if (!/^(?:wss?|https?):\/\/[^/\s]+/.test(address)) throw new Error(`BROWSER_URL is "${address}"; use a ws://, wss://, http:// or https:// address of a browser's DevTools endpoint`);
  return cdpRenderer(address, network.resolve);
}

function slack(env: Env, network: Network): SlackConfig | null {
  const token = optional(env.SLACK_BOT_TOKEN);
  const api = env.SLACK_API ?? (token ? slackWebAPI(token, network.fetch) : null);
  if (!api) return null;
  return { api, signingSecret: optional(env.SLACK_SIGNING_SECRET) ?? null };
}

function mailer(env: Env, network: Network): Mailer | null {
  if (env.MAILER) return env.MAILER;
  const key = optional(env.RESEND_API_KEY);
  if (!key) return null;
  const from = optional(env.MAIL_FROM);
  if (!from) throw new Error("RESEND_API_KEY is set without MAIL_FROM: name who notification emails come from, such as String Artifacts <artifacts@example.com>");
  return resendMailer(key, from, network.fetch);
}
