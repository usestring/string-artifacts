// String Artifacts outside Cloudflare: the same Worker under Bun.serve, over the stores STORE_URL and BLOBS_URL
// name. docs/deploy/README.md lists the settings; src/cli.ts migrates the database and mints the first key.
import { lookup } from "node:dns/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

import { cacheDriver, openCache } from "./cache";
import { checkStores, type CheckedStores } from "./check";
import type { ExecutionContext, ScheduledController } from "./cloudflare.types";
import { assertConfig, cacheBytes, type Env } from "./config";
import { randomSecret } from "./crypto_helpers";
import { migrateStores, type MigratingStore } from "./migrate";
import { BUN_PASSWORDS } from "./password_hashing";
import { openRedis, RedisCache, RedisRateLimit, RedisViews } from "./redis";
import { Settings } from "./settings";
import { BufferedViews, DirectViews } from "./views";
import { openBlobs, openStore, redacted } from "./store/open";
import { SQLiteStore } from "./store/sqlite";
import type { Network } from "./network";
import worker from "./worker";

export type Handler = {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
  scheduled?(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void>;
};

export type ServeOptions = {
  env: Env & { STORE: { close(): Promise<void> } & NonNullable<Env["STORE"]> };
  port: number;
  hostname?: string;
  /**
   * Believe the X-Forwarded-For, X-Forwarded-Proto and X-Forwarded-Host the operator's proxy sets; a number is how many
   * proxies append to X-Forwarded-For, as proxyHops reads TRUST_PROXY.
   */
  trustProxy?: boolean | number;
  maxRequestBytes?: number;
  handler?: Handler;
  /** How often the timer runs the Worker's scheduled jobs (src/jobs.ts): every minute unless set. */
  scheduleEveryMs?: number;
  /** How long `stop` waits for requests and background work before it closes the database regardless. */
  shutdownMs?: number;
};

const PUBLIC = resolve(import.meta.dirname, "..", "public");
const SHUTDOWN_MS = 20_000;
const SERVER_CACHE_MEGABYTES = 32;
/** How long a server gathers page views before writing them together. */
const SERVER_VIEW_WINDOW_MS = 1_000;

/**
 * Whether Bun `bunVersion` holds a certificate to tls.serverName. Bun before 1.4 held it to the Host header (1.3.10
 * took another name's certificate whenever the Host header matched it), so there no request goes to a checked address.
 */
export const checksServerName = (bunVersion: string) => Bun.semver.satisfies(bunVersion, ">=1.4.0");

/**
 * The network of a server running Bun `bunVersion`: webhooks, imports and app client_id fetches look a name up with
 * the system's resolver, as the server's own fetch does.
 */
export function systemNetwork(bunVersion: string): Network {
  const pins = checksServerName(bunVersion);
  return {
    resolve: async (host) => (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address),
    fetch: (url, init) => fetch(url, init),
    // WHY: a request to an address someone gave, a webhook's endpoint, an import or an app's client_id document,
    // connects to the address that was checked, so a name that answers a private address to a second lookup reaches
    // nothing. Bun's tls.serverName keeps the name for SNI and the certificate check, and each request has a
    // connection of its own, so none carries another name's request whatever Bun's pool does. Of a caller's TLS
    // settings only a certificate authority stays, which the tests trust their servers by.
    fetchAt: (url, address, init) => {
      if (!pins) return Promise.reject(new Error("this server's Bun is older than 1.4, which sending to a checked address needs"));
      const target = new URL(url);
      const name = target.hostname.replace(/^\[|\]$/g, "");
      const headers = new Headers(init.headers);
      headers.set("host", target.host);
      target.hostname = address.includes(":") ? `[${address}]` : address;
      const ca = (init as BunFetchRequestInit).tls?.ca;
      return fetch(target.href, { ...init, headers, redirect: "manual", keepalive: false, tls: ca === undefined ? { serverName: name } : { ca, serverName: name } } as BunFetchRequestInit);
    }
  };
}

export const SYSTEM_NETWORK = systemNetwork(Bun.version);

function log(message: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ message, ...fields }));
}

function logError(message: string, error: unknown): void {
  console.error(JSON.stringify({ message, error: error instanceof Error ? (error.stack ?? error.message) : String(error) }));
}

/** The Worker's waitUntil: each promise is kept until it settles, so shutdown can wait for it, and a failure is logged. */
export class BackgroundTasks implements ExecutionContext {
  readonly pending = new Set<Promise<unknown>>();

  waitUntil(promise: Promise<unknown>): void {
    const settled: Promise<unknown> = promise.catch((error) => logError("background task failed", error)).finally(() => this.pending.delete(settled));
    this.pending.add(settled);
  }
}

/** A header's last value, which the proxy nearest the server set when proxies append to it. */
function nearest(request: Request, name: string, hops = 1): string | undefined {
  return request.headers.get(name)?.split(",").at(-hops)?.trim() || undefined;
}

/**
 * The request as Cloudflare hands it to the Worker, with the client's address in cf-connecting-ip. With `trusted`,
 * the app's and the content's hosts, the proxy's X-Forwarded headers give the client, the scheme and the host;
 * the scheme must be http or https and the host one of those two, so a forged header can claim no other.
 */
export function asReceived(request: Request, socketAddress: string | undefined, trusted: ReadonlySet<string> | null, hops = 1): Request {
  const url = new URL(request.url);
  const proto = trusted && nearest(request, "x-forwarded-proto");
  const host = trusted && nearest(request, "x-forwarded-host")?.toLowerCase();
  const scheme = proto === "http" || proto === "https" ? `${proto}:` : url.protocol;
  const authority = host && trusted.has(host) ? host : url.host;
  // WHY: built afresh, since setting url.host to a host without a port keeps the server's own port.
  const received = new Request(`${scheme}//${authority}${url.pathname}${url.search}`, request);
  // WHY: on Cloudflare only Cloudflare sets these headers, and the rate limits and the audit log trust them, so a
  // client's own are replaced or dropped.
  // WHY: each of `hops` proxies appends one address, the client's first, so the client's is `hops` from the end.
  received.headers.set("cf-connecting-ip", (trusted && nearest(request, "x-forwarded-for", hops)) || socketAddress || "unknown");
  received.headers.delete("cf-ray");
  return received;
}

/** public/'s files by URL path. Cloudflare serves them before the Worker runs, on either host, and so does the server. */
function publicFiles(): Map<string, string> {
  const files = new Map<string, string>();
  for (const name of new Bun.Glob("**").scanSync({ cwd: PUBLIC })) files.set(`/${name.split(sep).join("/")}`, join(PUBLIC, name));
  return files;
}

function decodedPath(url: URL): string | null {
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
}

/** Waits until `work` settles or `ms` have passed. */
async function settleWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timeout: Timer | undefined;
  await Promise.race([work.catch(() => {}), new Promise((resolve) => (timeout = setTimeout(resolve, Math.max(0, ms))))]);
  clearTimeout(timeout);
}

/** Starts the server; `stop` lets requests in flight and background work finish, then closes the database. */
export function serve(options: ServeOptions): { url: URL; stop(): Promise<void> } {
  const { env } = options;
  const handler: Handler = options.handler ?? worker;
  const tasks = new BackgroundTasks();
  const files = publicFiles();
  const hosts = new Set([env.APP_ORIGIN, env.CONTENT_ORIGIN].map((origin) => new URL(origin).host));
  let stopping = false;

  const server = Bun.serve({
    port: options.port,
    hostname: options.hostname ?? "0.0.0.0",
    maxRequestBodySize: options.maxRequestBytes,
    // WHY: Bun's default of 10 seconds is shorter than proxies keep an idle connection to reuse, and than a large
    // publish to a slow bucket can take; this is Bun's longest.
    idleTimeout: 255,
    async fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === "/health") return new Response("ok");
      if (url.pathname === "/ready") {
        if (stopping) return new Response("stopping", { status: 503 });
        const reachable = await env.STORE.first("SELECT 1 AS ok").then(
          () => true,
          (error) => (logError("database unreachable", error), false)
        );
        return new Response(reachable ? "ready" : "database unreachable", { status: reachable ? 200 : 503 });
      }
      const file = (request.method === "GET" || request.method === "HEAD") && files.get(decodedPath(url) ?? "");
      if (file) return new Response(Bun.file(file));
      return handler.fetch(asReceived(request, server.requestIP(request)?.address, options.trustProxy ? hosts : null, typeof options.trustProxy === "number" ? options.trustProxy : 1), env, tasks);
    },
    error(error) {
      logError("unhandled server error", error);
      return new Response("Internal error", { status: 500 });
    }
  });

  let running: Promise<void> | null = null;
  const { scheduled } = handler;
  const timer = scheduled
    ? setInterval(() => {
        running ??= scheduled
          .call(handler, { scheduledTime: Date.now() }, env, tasks)
          .catch((error) => logError("scheduled run failed", error))
          .finally(() => (running = null));
      }, options.scheduleEveryMs ?? 60_000)
    : null;

  return {
    url: server.url,
    async stop() {
      stopping = true;
      if (timer) clearInterval(timer);
      // WHY: bounded, so a request that never ends cannot keep the process past its platform's stop timeout.
      const deadline = Date.now() + (options.shutdownMs ?? SHUTDOWN_MS);
      await settleWithin(server.stop(), deadline - Date.now());
      await settleWithin(Promise.allSettled([running, ...tasks.pending]), deadline - Date.now());
      await env.STORE.close();
    }
  };
}

function portNumber(value: string | undefined): number {
  if (value === undefined) return 8787;
  if (!/^\d+$/.test(value) || Number(value) > 65_535) throw new Error(`PORT must be a port number; it is "${value}"`);
  return Number(value);
}

/** TRUST_PROXY as how many proxies append to X-Forwarded-For: none when false, one when true, or the number given. */
export function proxyHops(value: string | undefined): number {
  if (value === undefined || value === "false") return 0;
  if (value === "true") return 1;
  if (/^[1-9]$/.test(value)) return Number(value);
  throw new Error(`TRUST_PROXY must be true, false or a number of proxies from 1 to 9; it is "${value}"`);
}

function flag(name: string, value: string | undefined): boolean {
  if (value === undefined || value === "false") return false;
  if (value === "true") return true;
  throw new Error(`${name} must be true or false; it is "${value}"`);
}

/**
 * The sign-in settings a server cannot start without, named together, since a first start usually lacks them all.
 * assertConfig then checks the values, an issuer included.
 */
export function assertSignIn(settings: Settings): void {
  const missing: string[] = [];
  // Unset is password sign-in, the default.
  const provider = settings.get("AUTH_PROVIDER") ?? "password";
  // WHY: a Supabase project holds each provider's client itself; the app needs only its address and publishable key.
  // Password sign-in has no provider at all.
  const client =
    provider === "password" ? [] : provider === "supabase" ? (["AUTH_ISSUER", "AUTH_SUPABASE_PUBLISHABLE_KEY"] as const) : (["AUTH_CLIENT_ID", "AUTH_CLIENT_SECRET"] as const);
  for (const name of client) {
    if (!settings.get(name)) missing.push(name);
  }
  if (!settings.get("AUTH_BOOTSTRAP_ADMINS") && !settings.get("AUTH_ADMIN_RULE")) missing.push("AUTH_BOOTSTRAP_ADMINS (the first admin's email address) or AUTH_ADMIN_RULE");
  if (missing.length === 0) return;
  const app = settings.get("APP_ORIGIN");
  const redirect = app && provider !== "password" ? `; the redirect URI to register is ${app}/auth/callback` : "";
  throw new Error(`sign-in is not set up: set ${missing.join(", ")}${redirect} (docs/auth/README.md)`);
}

/**
 * SIGNING_KEY, or on SQLite with none set, a key made at the first start and kept beside the database, so a restart
 * signs nobody out. Servers sharing a Postgres database need one key between them, so Postgres still needs SIGNING_KEY.
 */
export function signingKey(settings: Settings, store: ReturnType<typeof openStore>): string {
  const configured = settings.get("SIGNING_KEY");
  if (configured) return configured;
  if (!(store instanceof SQLiteStore) || store.db.filename === ":memory:") return settings.require("SIGNING_KEY");
  const file = join(dirname(resolve(store.db.filename)), "signing-key");
  try {
    writeFileSync(file, `${randomSecret()}\n`, { flag: "wx", mode: 0o600 });
    log("generated a signing key", { file });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  let key = readFileSync(file, "utf8").trim();
  if (!key) {
    // WHY: a server starting at the same moment may have created the file and not yet written it.
    Bun.sleepSync(200);
    key = readFileSync(file, "utf8").trim();
  }
  if (!key) throw new Error(`${file} is empty: delete it for a new signing key, or set SIGNING_KEY`);
  return key;
}

/**
 * With `migrate`, applies the migrations and creates the bucket first, then checks both stores. A migration that
 * gives up is followed by the check, whose error names the setting to fix where the migration's names only the store.
 */
export async function prepareStores(stores: CheckedStores & { store: MigratingStore }, migrate: boolean, say: (line: string) => void, waitSeconds?: number): Promise<void> {
  if (migrate) {
    await migrateStores(stores.store, stores.blobs, say, waitSeconds).catch(async (error: unknown) => {
      await checkStores(stores, () => {});
      throw error;
    });
  }
  await checkStores(stores, say);
}

async function main(): Promise<void> {
  const settings = Settings.load();
  assertSignIn(settings);
  const storeURL = settings.require("STORE_URL");
  const blobsURL = settings.require("BLOBS_URL");
  const port = portNumber(settings.get("PORT"));
  const trustProxy = proxyHops(settings.get("TRUST_PROXY"));
  const migrateOnStart = flag("MIGRATE_ON_START", settings.get("MIGRATE_ON_START"));
  const driver = cacheDriver(settings.get("CACHE_DRIVER"));
  const store = openStore(storeURL);
  const files = openBlobs(blobsURL, settings.s3Credentials());
  const redis = driver === "redis" ? await openRedis(settings.require("REDIS_URL")) : null;
  const workerEnv = settings.workerEnv();
  const env: ServeOptions["env"] = {
    ...workerEnv,
    SIGNING_KEY: signingKey(settings, store),
    STORE: store,
    FILES: files,
    NETWORK: SYSTEM_NETWORK,
    PASSWORD_HASHER: BUN_PASSWORDS,
    CACHE: openCache(driver, cacheBytes(workerEnv, SERVER_CACHE_MEGABYTES), redis && new RedisCache(redis)),
    VIEWS: redis ? new RedisViews(redis, store) : driver === "none" ? new DirectViews(store) : new BufferedViews(store, SERVER_VIEW_WINDOW_MS),
    // With Redis, every replica shares the per-minute limits there rather than in the database.
    RATE_LIMITER: redis ? (name, perMinute, database) => new RedisRateLimit(redis, name, perMinute, database) : undefined
  };
  const config = assertConfig(env);
  await prepareStores({ store, blobs: files, storeURL, blobsURL }, migrateOnStart, (line) => log(line));
  // WHY: the refusals themselves go to webhook logs, imports and sign-in pages, whose readers cannot upgrade Bun.
  if (!checksServerName(Bun.version)) {
    log("this Bun sends nothing to an address someone gave: webhooks, imports and app sign-in lookups fail until it is 1.4 or newer", { bun: Bun.version });
  }
  // WHY: files arrive base64-encoded in JSON, a third larger than they are.
  const maxRequestBytes = Math.ceil(config.limits.bytes * 1.4) + 1024 * 1024;
  const running = serve({ env, port, hostname: settings.get("HOST"), trustProxy, maxRequestBytes });
  log("listening", { url: running.url.href, app: config.appOrigin, content: config.contentOrigin, records: redacted(storeURL), files: blobsURL, cache: driver });
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, async () => {
      log("stopping", { signal });
      await running.stop();
      redis?.close();
      process.exit(0);
    });
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(JSON.stringify({ message: "cannot start", error: error instanceof Error ? error.message : String(error) }));
    process.exit(1);
  });
}
