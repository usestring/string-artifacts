import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExecutionContext } from "./cloudflare.types";
import { mintKey, recordSignIn } from "./identity";
import { migrate, migrationNames } from "./migrate";
import { asReceived, assertSignIn, BackgroundTasks, prepareStores, proxyHops, serve, signingKey, type ServeOptions } from "./server";
import { Settings } from "./settings";
import { openStore } from "./store/open";
import { R2Blobs } from "./store/r2";
import { SQLiteStore } from "./store/sqlite";
import { blobKeys, buildEnv, FakeR2, fakeS3 } from "./testing/fakes";

const PACKAGE = join(import.meta.dirname, "..");
const directory = mkdtempSync(join(tmpdir(), "artifacts-server-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

/** A server over an in-memory database, on a free port. */
async function start(options: Omit<Partial<ServeOptions>, "env"> = {}) {
  const store = SQLiteStore.open(":memory:");
  await migrate(store);
  const files = new R2Blobs(new FakeR2());
  const env = { ...buildEnv({ FILES: files }), STORE: store };
  const running = serve({ env, port: 0, hostname: "127.0.0.1", ...options });
  return { store, files, running, base: `http://127.0.0.1:${running.url.port}` };
}

const asApp = { "x-forwarded-proto": "https", "x-forwarded-host": "artifacts.test" };

describe("the server", () => {
  test("answers /health and /ready on any host, and /ready fails while the database does", async () => {
    const { store, running, base } = await start();
    try {
      expect(await (await fetch(`${base}/health`)).text()).toBe("ok");
      expect((await fetch(`${base}/ready`)).status).toBe(200);
      const log = spyOn(console, "error").mockImplementation(() => {});
      const first = spyOn(store, "first").mockRejectedValue(new Error("connection refused"));
      expect(await fetch(`${base}/ready`).then((response) => [response.status, response.statusText])).toEqual([503, "Service Unavailable"]);
      expect(log.mock.calls[0][0]).toContain("database unreachable");
      first.mockRestore();
      log.mockRestore();
    } finally {
      await running.stop();
    }
  });

  test("serves public/ before the Worker, on either host, and nothing outside it", async () => {
    const { running, base } = await start({ trustProxy: true });
    try {
      const mark = await fetch(`${base}/brand/string-mark.svg`, { headers: asApp });
      expect(mark.status).toBe(200);
      expect(mark.headers.get("content-type")).toStartWith("image/svg+xml");
      expect((await fetch(`${base}/brand/string-mark.svg`, { headers: { ...asApp, "x-forwarded-host": "artifacts-content.test" } })).status).toBe(200);
      const escape = await fetch(`${base}/brand/%2e%2e/%2e%2e/package.json`, { headers: asApp, redirect: "manual" });
      expect(escape.status).not.toBe(200);
      expect(await escape.text()).not.toContain("@usestring/string-artifacts");
    } finally {
      await running.stop();
    }
  });

  test("believes X-Forwarded-Proto and X-Forwarded-Host only with TRUST_PROXY", async () => {
    const trusting = await start({ trustProxy: true });
    const wary = await start();
    try {
      const behindProxy = await fetch(`${trusting.base}/`, { headers: asApp, redirect: "manual" });
      expect([behindProxy.status, behindProxy.headers.get("location")]).toEqual([302, "/auth/login?return=%2F"]);
      expect((await fetch(`${wary.base}/`, { headers: asApp, redirect: "manual" })).status).toBe(404);
    } finally {
      await trusting.running.stop();
      await wary.running.stop();
    }
    const hosts = new Set(["artifacts.example.com", "content.example.com"]);
    const behind = (headers: Record<string, string>) => asReceived(new Request("http://10.0.0.7:8787/a/x?v=2", { headers }), "10.0.0.9", hosts).url;
    // A proxy that appends puts its own value last, after whatever the client sent.
    expect(behind({ "x-forwarded-proto": "http, https", "x-forwarded-host": "elsewhere.example, artifacts.example.com" })).toBe("https://artifacts.example.com/a/x?v=2");
    expect(behind({ "x-forwarded-proto": "https", "x-forwarded-host": "elsewhere.example" })).toBe("https://10.0.0.7:8787/a/x?v=2");
    expect(behind({ "x-forwarded-proto": "gopher", "x-forwarded-host": "Content.Example.com" })).toBe("http://content.example.com/a/x?v=2");
  });

  test("gives the Worker the client's address in cf-connecting-ip, never the one a client sends", async () => {
    const handler = { fetch: async (request: Request) => new Response(request.headers.get("cf-connecting-ip")) };
    const wary = await start({ handler });
    const trusting = await start({ handler, trustProxy: true });
    const twoProxies = await start({ handler, trustProxy: 2 });
    const forged = { "cf-connecting-ip": "198.51.100.7" };
    try {
      expect(await (await fetch(`${wary.base}/`, { headers: { ...forged, "x-forwarded-for": "203.0.113.5" } })).text()).toBe("127.0.0.1");
      // The proxy appends the address it saw after whatever the client claimed.
      expect(await (await fetch(`${trusting.base}/`, { headers: { ...forged, "x-forwarded-for": "198.51.100.7, 203.0.113.5" } })).text()).toBe("203.0.113.5");
      expect(await (await fetch(`${trusting.base}/`, { headers: forged })).text()).toBe("127.0.0.1");
      // Behind Google's load balancer the client's address comes second from the end, before the balancer's own.
      expect(await (await fetch(`${twoProxies.base}/`, { headers: { ...forged, "x-forwarded-for": "198.51.100.7, 203.0.113.5, 192.0.2.1" } })).text()).toBe("203.0.113.5");
    } finally {
      await wary.running.stop();
      await trusting.running.stop();
      await twoProxies.running.stop();
    }
  });

  test("with TRUST_PROXY set to a number of proxies, takes the client's address that many values from the end", () => {
    const client = (forwarded: string, hops?: number) =>
      asReceived(new Request("http://10.0.0.7:8787/", { headers: { "x-forwarded-for": forwarded } }), "10.0.0.9", new Set(), hops).headers.get("cf-connecting-ip");
    // A Google load balancer appends the client's address and then its own.
    expect(client("198.51.100.7, 203.0.113.5, 192.0.2.1", 2)).toBe("203.0.113.5");
    expect(client("203.0.113.5, 192.0.2.1")).toBe("192.0.2.1");
    // Fewer values than proxies means the header did not come through them all, so the connection's address counts.
    expect(client("192.0.2.1", 2)).toBe("10.0.0.9");
    expect([proxyHops(undefined), proxyHops("false"), proxyHops("true"), proxyHops("2")]).toEqual([0, 0, 1, 2]);
    expect(() => proxyHops("yes")).toThrow('TRUST_PROXY must be true, false or a number of proxies from 1 to 9; it is "yes"');
  });

  test("drops a cf-ray a client sends, so the audit log's request ids are the server's own", () => {
    const received = asReceived(new Request("http://10.0.0.7:8787/mcp", { headers: { "cf-ray": "forged-ray" } }), "10.0.0.9", null);
    expect(received.headers.get("cf-ray")).toBeNull();
  });

  test("logs a waitUntil that fails, and lets stop wait for background work before closing the database", async () => {
    const tasks = new BackgroundTasks();
    const log = spyOn(console, "error").mockImplementation(() => {});
    tasks.waitUntil(Promise.reject(new Error("purge failed")));
    await Bun.sleep(0);
    expect(log.mock.calls[0][0]).toContain('"message":"background task failed"');
    expect(tasks.pending.size).toBe(0);
    log.mockRestore();

    let finished = false;
    const handler = {
      async fetch(_: Request, __: unknown, ctx: ExecutionContext) {
        ctx.waitUntil(Bun.sleep(100).then(() => (finished = true)));
        return new Response("queued");
      }
    };
    const { store, running, base } = await start({ handler });
    const close = spyOn(store, "close");
    expect(await (await fetch(`${base}/anything`)).text()).toBe("queued");
    await running.stop();
    expect(finished).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("stops within shutdownMs when a request never ends", async () => {
    const handler = { fetch: () => new Promise<Response>(() => {}) };
    const { store, running, base } = await start({ handler, shutdownMs: 200 });
    const close = spyOn(store, "close");
    const client = new AbortController();
    const hanging = fetch(`${base}/forever`, { signal: client.signal }).catch(() => null);
    await Bun.sleep(50);
    const started = performance.now();
    await running.stop();
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(close).toHaveBeenCalledTimes(1);
    client.abort();
    await hanging;
  });

  test("runs the Worker's scheduled() on its timer, one run at a time", async () => {
    let runs = 0;
    let active = 0;
    let most = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const handler = {
      fetch: async () => new Response("ok"),
      async scheduled(controller: { scheduledTime: number }) {
        expect(Math.abs(controller.scheduledTime - Date.now())).toBeLessThan(1_000);
        runs++;
        most = Math.max(most, ++active);
        if (runs === 1) await held;
        active--;
      }
    };
    const until = async (done: () => boolean) => {
      while (!done()) await Bun.sleep(5);
    };
    const { running } = await start({ handler, scheduleEveryMs: 5 });
    await until(() => runs === 1);
    // The timer fires several times while the first run is held, and each must wait for it.
    await Bun.sleep(50);
    expect(runs).toBe(1);
    release();
    await until(() => runs >= 2);
    await running.stop();
    expect(most).toBe(1);
  });
});

describe("starting the server", () => {
  const signIn = { AUTH_PROVIDER: "github", AUTH_CLIENT_ID: "client", AUTH_CLIENT_SECRET: "secret", AUTH_BOOTSTRAP_ADMINS: "ops@example.com" };

  test("names every sign-in setting it lacks: with no provider, password sign-in's first admin; with one, its client and redirect URI", () => {
    expect(() => assertSignIn(Settings.load({ APP_ORIGIN: "http://app.artifacts.localhost:8787" }))).toThrow(
      "sign-in is not set up: set AUTH_BOOTSTRAP_ADMINS (the first admin's email address) or AUTH_ADMIN_RULE (docs/auth/README.md)"
    );
    expect(() => assertSignIn(Settings.load({ AUTH_BOOTSTRAP_ADMINS: "ops@example.com" }))).not.toThrow();
    expect(() => assertSignIn(Settings.load({ AUTH_PROVIDER: "password", AUTH_ADMIN_RULE: "domain:example.com" }))).not.toThrow();
    expect(() => assertSignIn(Settings.load({ APP_ORIGIN: "http://app.artifacts.localhost:8787", AUTH_PROVIDER: "github" }))).toThrow(
      "sign-in is not set up: set AUTH_CLIENT_ID, AUTH_CLIENT_SECRET, AUTH_BOOTSTRAP_ADMINS (the first admin's email address) or AUTH_ADMIN_RULE; " +
        "the redirect URI to register is http://app.artifacts.localhost:8787/auth/callback (docs/auth/README.md)"
    );
    const { AUTH_BOOTSTRAP_ADMINS: _, AUTH_CLIENT_SECRET: __, ...partial } = signIn;
    expect(() => assertSignIn(Settings.load(partial))).toThrow(
      "sign-in is not set up: set AUTH_CLIENT_SECRET, AUTH_BOOTSTRAP_ADMINS (the first admin's email address) or AUTH_ADMIN_RULE (docs/auth/README.md)"
    );
    expect(() => assertSignIn(Settings.load(signIn))).not.toThrow();
    expect(() => assertSignIn(Settings.load({ ...partial, AUTH_CLIENT_SECRET: "secret", AUTH_ADMIN_RULE: "domain:example.com" }))).not.toThrow();
    const supabase = { AUTH_PROVIDER: "supabase", AUTH_BOOTSTRAP_ADMINS: "ops@example.com" };
    expect(() => assertSignIn(Settings.load(supabase))).toThrow("sign-in is not set up: set AUTH_ISSUER, AUTH_SUPABASE_PUBLISHABLE_KEY (docs/auth/README.md)");
    expect(() => assertSignIn(Settings.load({ ...supabase, AUTH_ISSUER: "https://abc.supabase.co/auth/v1", AUTH_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_abc" }))).not.toThrow();
  });

  test("after a migration that gives up, names the setting the check finds wrong", async () => {
    const store = SQLiteStore.open(":memory:");
    const { blobs } = fakeS3(() => new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403 }));
    const lines: string[] = [];
    const stores = { store, blobs, storeURL: "sqlite::memory:", blobsURL: "s3://bucket?endpoint=https://s3.example.com" };
    await expect(prepareStores(stores, true, (line) => lines.push(line), 0)).rejects.toThrow(
      "S3_SECRET_ACCESS_KEY is not the secret for S3_ACCESS_KEY_ID at BLOBS_URL s3://bucket?endpoint=https://s3.example.com"
    );
    expect(lines).toContain(`applied ${migrationNames("sqlite").join(", ")}`);
    await store.close();
  });

  test("on SQLite without SIGNING_KEY, makes a key once and keeps it beside the database, readable only by the server", async () => {
    const root = join(directory, "generated-key");
    const store = openStore(`sqlite://${root}/artifacts.db`);
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const key = signingKey(Settings.load({}), store);
      expect(key).toMatch(/^[\w-]{43}$/);
      expect(statSync(join(root, "signing-key")).mode & 0o777).toBe(0o600);
      expect(signingKey(Settings.load({}), store)).toBe(key);
      expect(log.mock.calls.map(([line]) => JSON.parse(line).message)).toEqual(["generated a signing key"]);
      expect(signingKey(Settings.load({ SIGNING_KEY: "configured" }), store)).toBe("configured");
      writeFileSync(join(root, "signing-key"), "\n");
      expect(() => signingKey(Settings.load({}), store)).toThrow(`${join(root, "signing-key")} is empty: delete it for a new signing key, or set SIGNING_KEY`);
    } finally {
      log.mockRestore();
      await store.close();
    }
  });

  test("requires SIGNING_KEY on Postgres, which several servers can share, and on a database in memory", async () => {
    for (const url of ["postgres://artifacts@127.0.0.1:1/artifacts", "sqlite::memory:"]) {
      const store = openStore(url);
      try {
        expect(() => signingKey(Settings.load({}), store)).toThrow("SIGNING_KEY is not set");
      } finally {
        await store.close();
      }
    }
  });
});

describe("the server's timer", () => {
  test("runs the Worker's jobs, so an artifact whose trash window has ended is purged as on Cloudflare", async () => {
    const { store, files, running, base } = await start({ trustProxy: true, scheduleEveryMs: 20 });
    const quiet = spyOn(console, "log").mockImplementation(() => {});
    try {
      const now = new Date().toISOString();
      const ana = await recordSignIn(store, "ana@string.example", "ana", null, now);
      const { secret } = await mintKey(store, { principalID: ana.id, name: "test", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null }, now);
      const call = async (name: string, args: Record<string, unknown>) => {
        const response = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: { ...asApp, authorization: `Bearer ${secret}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
        });
        return ((await response.json()) as { result: { structuredContent: { id: string } } }).result.structuredContent;
      };
      const { id } = await call("publish_artifact", { title: "Gone soon", html: "<p>x</p>" });
      expect(await blobKeys(files)).toHaveLength(1);
      // Delete now: the window ends at once, and the next run removes the files.
      await call("purge_artifact", { artifact_id: id });
      const purgedAt = async () => (await store.first<{ purged_at: string | null }>("SELECT purged_at FROM artifacts WHERE id = ?", [id]))?.purged_at ?? "";
      for (let attempt = 0; attempt < 100 && !/^\d/.test(await purgedAt()); attempt++) await Bun.sleep(20);
      expect(await purgedAt()).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(await blobKeys(files)).toEqual([]);
    } finally {
      quiet.mockRestore();
      await running.stop();
    }
  });
});

describe("bun src/server.ts", () => {
  const environment = (root: string, port: number) => ({
    ...process.env,
    STORE_URL: `sqlite://${root}/artifacts.db`,
    BLOBS_URL: `file://${root}/blobs`,
    APP_ORIGIN: `http://localhost:${port}`,
    CONTENT_ORIGIN: `http://127.0.0.1:${port}`,
    SIGNING_KEY: "server-test-signing-key",
    AUTH_PROVIDER: "github",
    AUTH_CLIENT_ID: "placeholder",
    AUTH_CLIENT_SECRET: "placeholder",
    AUTH_BOOTSTRAP_ADMINS: "ops@example.com",
    PORT: String(port)
  });
  const run = async (args: string[], env: Record<string, string | undefined>) => {
    const child = Bun.spawn(["bun", ...args], { cwd: PACKAGE, env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { out, err, code };
  };
  /** Starts the server until /ready answers, then stops it and returns what it logged. */
  const serveOnce = async (env: Record<string, string | undefined>, port: number) => {
    const server = Bun.spawn(["bun", "src/server.ts"], { cwd: PACKAGE, env, stdout: "pipe", stderr: "pipe" });
    let ready = false;
    for (let attempt = 0; attempt < 100 && !ready; attempt++) {
      ready = await fetch(`http://127.0.0.1:${port}/ready`).then((response) => response.ok, () => false);
      if (!ready) await Bun.sleep(100);
    }
    server.kill("SIGTERM");
    const [out, err, code] = await Promise.all([new Response(server.stdout).text(), new Response(server.stderr).text(), server.exited]);
    return { ready, out, err, code };
  };

  test("migrates, mints a key, serves the smoke test end to end and stops on SIGTERM", async () => {
    const root = join(directory, "end-to-end");
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    const env = environment(root, port);
    expect((await run(["src/cli.ts", "migrate"], env)).code).toBe(0);
    const minted = await run(["src/cli.ts", "mint-key", "--email", "ops@example.com", "--scope", "write"], env);
    expect(minted.code).toBe(0);

    const server = Bun.spawn(["bun", "src/server.ts"], { cwd: PACKAGE, env, stdout: "pipe", stderr: "pipe" });
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await fetch(`http://127.0.0.1:${port}/health`).then((response) => response.ok, () => false)) break;
        await Bun.sleep(100);
      }
      const smoke = await run(["scripts/smoke.ts", "--app", `http://localhost:${port}`, "--content", `http://127.0.0.1:${port}`, "--provider", "https://github.com/login/oauth/authorize"], {
        ...env,
        SMOKE_KEY: minted.out.trim()
      });
      expect(smoke.err).toBe("");
      expect(smoke.out).toContain("ok   the content host sandboxes it without allow-same-origin");
      expect(smoke.out).toContain("ok   sign-in sends the visitor to the provider");
      expect(smoke.code).toBe(0);
    } finally {
      server.kill("SIGTERM");
    }
    expect(await server.exited).toBe(0);
    expect(await new Response(server.stdout).text()).toContain('"message":"stopping","signal":"SIGTERM"');
  }, 60_000);

  test("with MIGRATE_ON_START, migrates its own database first, and keeps the signing key it makes", async () => {
    const root = join(directory, "migrate-on-start");
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    const { SIGNING_KEY: _, ...env } = { ...environment(root, port), MIGRATE_ON_START: "true" };

    const first = await serveOnce(env, port);
    expect(first).toMatchObject({ ready: true, code: 0 });
    expect(first.out).toContain(`"message":"applied ${migrationNames("sqlite").join(", ")}"`);
    expect(first.out).toContain('"message":"generated a signing key"');
    const key = readFileSync(join(root, "signing-key"), "utf8");
    expect((await run(["src/cli.ts", "mint-key", "--email", "ops@example.com"], env)).code).toBe(0);

    const second = await serveOnce(env, port);
    expect(second).toMatchObject({ ready: true, code: 0 });
    expect(second.out).toContain('"message":"the database has every migration"');
    expect(second.out).toContain(": wrote, read and deleted a test file");
    expect(second.out).not.toContain("generated a signing key");
    expect(readFileSync(join(root, "signing-key"), "utf8")).toBe(key);
  }, 60_000);

  test("refuses to start without a setting, naming it", async () => {
    const { STORE_URL: _, ...env } = environment(join(directory, "missing"), 1);
    const result = await run(["src/server.ts"], env);
    expect(result.code).toBe(1);
    expect(result.err).toContain("STORE_URL is not set: set the environment variable STORE_URL");
  });

  test("refuses to start when a store fails the check, naming its setting", async () => {
    const env = { ...environment(join(directory, "unreachable-files"), 1), BLOBS_URL: "s3://artifacts?endpoint=http://127.0.0.1:1", S3_ACCESS_KEY_ID: "artifacts", S3_SECRET_ACCESS_KEY: "secret" };
    const result = await run(["src/server.ts"], env);
    expect(result.code).toBe(1);
    expect(result.out).toContain("connected");
    expect(result.err).toContain("BLOBS_URL s3://artifacts?endpoint=http://127.0.0.1:1 cannot be used: ");
  });

  test("refuses to start without sign-in, naming every setting it needs", async () => {
    const { AUTH_PROVIDER: _, AUTH_CLIENT_ID: __, AUTH_CLIENT_SECRET: ___, AUTH_BOOTSTRAP_ADMINS: ____, ...env } = environment(join(directory, "no-sign-in"), 8787);
    const result = await run(["src/server.ts"], env);
    expect(result.code).toBe(1);
    expect(result.err).toContain("sign-in is not set up: set AUTH_BOOTSTRAP_ADMINS (the first admin's email address) or AUTH_ADMIN_RULE (docs/auth/README.md)");
  });

  test("with no AUTH_PROVIDER, signs the first admin in with the password set-password made", async () => {
    const root = join(directory, "password");
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    const { AUTH_PROVIDER: _, AUTH_CLIENT_ID: __, AUTH_CLIENT_SECRET: ___, ...env } = { ...environment(root, port), MIGRATE_ON_START: "true" };
    const server = Bun.spawn(["bun", "src/server.ts"], { cwd: PACKAGE, env, stdout: "pipe", stderr: "pipe" });
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await fetch(`http://127.0.0.1:${port}/ready`).then((response) => response.ok, () => false)) break;
        await Bun.sleep(100);
      }
      const made = await run(["src/cli.ts", "set-password", "--email", "ops@example.com"], env);
      expect(made.code).toBe(0);
      const app = `http://localhost:${port}`;
      expect(await (await fetch(`${app}/auth/login`)).text()).toContain('type="password" name="password"');
      const signIn = await fetch(`${app}/auth/login`, {
        method: "POST",
        redirect: "manual",
        headers: { origin: app, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ email: "ops@example.com", password: made.out.trim() })
      });
      expect(signIn.status).toBe(302);
      const cookie = signIn.headers.getSetCookie()[0]?.split(";")[0] ?? "";
      expect((await fetch(`${app}/admin`, { headers: { cookie }, redirect: "manual" })).status).toBe(200);
    } finally {
      server.kill("SIGTERM");
    }
    expect(await server.exited).toBe(0);
  }, 60_000);
});
