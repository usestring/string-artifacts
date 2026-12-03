import { TEAM } from "./config";
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { RedisClient } from "bun";

import { SESSION_COOKIE } from "./auth";
import { CACHE_SECONDS, MemoryCache, TieredCache } from "./cache";
import { createSession, mintKey, recordSignIn } from "./identity";
import { openRedis, RedisCache, RedisRateLimit, RedisViews } from "./redis";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";

// The tests that need Redis or Valkey run where REDIS_URL names one, as Postgres-only tests run where STORE does.
const url = process.env.REDIS_URL;
const unique = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);
const refuseAll = { limit: async () => false };

describe.if(Boolean(url))("Redis", () => {
  let redis: RedisClient;
  let env: ReturnType<typeof buildEnv>;
  let ctx: FakeContext;

  beforeEach(async () => {
    redis ??= await openRedis(url ?? "");
    env = buildEnv();
    ctx = new FakeContext();
  });

  afterAll(() => redis?.close());

  async function send(request: Request): Promise<Response> {
    const response = await worker.fetch(request, env, ctx);
    await ctx.settle();
    return response;
  }

  async function personKey(email: string): Promise<{ key: string; cookie: string }> {
    const user = await recordSignIn(env.STORE, email, email.split("@")[0], TEAM.id, new Date().toISOString());
    const { secret } = await mintKey(
      env.STORE,
      { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null },
      new Date().toISOString()
    );
    return { key: secret, cookie: `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}` };
  }

  async function call(
    key: string,
    name: string,
    args: Record<string, unknown>
  ): Promise<{ isError?: boolean; structuredContent?: any; content: { text: string }[] }> {
    const response = await send(
      new Request(`${APP}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
      })
    );
    return ((await response.json()) as { result: any }).result;
  }

  test("keeps a file's bytes as stored, for a day", async () => {
    const cache = new RedisCache(redis);
    const key = `artifacts/art_${unique()}/up_1/index.html`;
    const bytes = new Uint8Array([0, 255, 10, 13, 0]);
    await cache.keepFile(key, bytes);
    expect(await cache.file(key)).toEqual(bytes);
    expect(await cache.file(`${key}.missing`)).toBeNull();
    const ttl = await redis.ttl(`artifacts:f:${key}`);
    expect(ttl).toBeGreaterThan(CACHE_SECONDS - 60);
    expect(ttl).toBeLessThanOrEqual(CACHE_SECONDS);
  });

  test("a second replica serves a page from Redis without storage, and a revoke still refuses its next request", async () => {
    let reads = 0;
    const get = env.FILES.get.bind(env.FILES);
    env.FILES.get = (key, range) => (reads++, get(key, range));
    const shared = new RedisCache(redis);
    const replica = () => new TieredCache(new MemoryCache(1024 * 1024), shared);
    env = { ...env, CACHE: replica() };
    const ana = await personKey("ana@string.example");
    const { structuredContent: page } = await call(ana.key, "publish_artifact", {
      title: "Shared",
      visibility: "org",
      html: "<p>shared</p>"
    });
    const viewer = await send(new Request(`${APP}/a/${page.id}`, { headers: { cookie: ana.cookie } }));
    const frame = (await viewer.text()).match(/<iframe class="frame" src="([^"]+)"/)?.[1]?.replace(/&amp;/g, "&") ?? "";
    expect((await send(new Request(frame))).status).toBe(200);
    expect(reads).toBe(1);

    env = { ...env, CACHE: replica() };
    expect(await (await send(new Request(frame))).text()).toContain("<p>shared</p>");
    expect(reads).toBe(1);
    await call(ana.key, "delete_artifact", { artifact_id: page.id });
    expect((await send(new Request(frame))).status).toBe(410);
  });

  test("replicas share one list of views, so a beacon one replica took is added to the view another took", async () => {
    const ana = await personKey(`ana-${unique()}@string.example`);
    const { structuredContent: page } = await call(ana.key, "publish_artifact", { title: "Counted", html: "<p>counted</p>" });
    const id = `vw_${unique()}`;
    const view = {
      id,
      artifact_id: page.id,
      version: 1,
      viewer_id: null,
      anon_hash: "h",
      at: new Date().toISOString(),
      referrer_host: null,
      ua_family: "Chrome"
    };
    const [first, second] = [new RedisViews(redis, env.STORE, 20), new RedisViews(redis, env.STORE, 20)];
    await Promise.all([
      first.add({ view }),
      second.add({ viewID: id, artifactID: page.id, beacon: { durationMs: 900, clicks: 3, links: [] } })
    ]);
    expect(await env.STORE.query("SELECT id, duration_ms, clicks FROM views WHERE artifact_id = ?", [page.id])).toEqual([
      { id, duration_ms: 900, clicks: 3 }
    ]);
    expect(await redis.send("LLEN", ["artifacts:views"])).toBe(0);
  });

  test("replicas share one bucket per key that leaks over the minute, and Redis forgetting the script changes nothing", async () => {
    let now = 1_000_000;
    const name = `test_${unique()}`;
    const [first, second] = [
      new RedisRateLimit(redis, name, 3, refuseAll, 60_000, () => now),
      new RedisRateLimit(redis, name, 3, refuseAll, 60_000, () => now)
    ];
    const results = [];
    for (const limiter of [first, second, first, second]) results.push(await limiter.limit("k"));
    expect(results).toEqual([true, true, true, false]);
    expect(await first.limit("other")).toBe(true);
    now += 20_000;
    await redis.send("SCRIPT", ["FLUSH"]);
    expect(await second.limit("k")).toBe(true);
    expect(await first.limit("k")).toBe(false);
  });

  test("limit each key's writes across replicas in the database's place", async () => {
    const name = unique();
    env = {
      ...env,
      KEY_WRITES_PER_MINUTE: "1",
      RATE_LIMITER: (limit, perMinute, database) => new RedisRateLimit(redis, `${name}_${limit}`, perMinute, database)
    };
    const ana = await personKey(`ana-${unique()}@string.example`);
    expect((await call(ana.key, "publish_artifact", { title: "One", html: "1" })).isError).toBeUndefined();
    const refused = await call(ana.key, "publish_artifact", { title: "Two", html: "2" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("over its per-minute limit");
    expect(
      await redis.exists(
        `artifacts:rl:${name}_key_writes:${(await env.STORE.first<{ id: string }>("SELECT id FROM api_keys ORDER BY created_at DESC LIMIT 1"))?.id}`
      )
    ).toBe(true);
  });
});

describe("without Redis", () => {
  test("an open socket that stops answering bounds cache waits and uses the database limit", async () => {
    let stalled = false;
    let commands = 0;
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, data) {
          commands++;
          if (!stalled) socket.write(data.toString().includes("HELLO") ? "%1\r\n+proto\r\n:3\r\n" : "+PONG\r\n");
        }
      }
    });
    const logged = spyOn(console, "error").mockImplementation(() => {});
    let redis: RedisClient | undefined;
    try {
      redis = await openRedis(`redis://127.0.0.1:${server.port}`, { autoReconnect: false });
      stalled = true;
      const connectedCommands = commands;
      const cache = new RedisCache(redis);
      const asked: string[] = [];
      const fallback = { limit: async (key: string) => (asked.push(key), key === "allowed") };
      const limiter = new RedisRateLimit(redis, "sign_ins", 30, fallback);
      const started = performance.now();
      const results = await Promise.all([
        cache.file("missing"),
        cache.keepFile("file", new Uint8Array([1])),
        limiter.limit("allowed"),
        limiter.limit("refused")
      ]);
      expect(results).toEqual([null, undefined, true, false]);
      expect(asked).toEqual(["allowed", "refused"]);
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(commands).toBeGreaterThan(connectedCommands);
      expect(logged.mock.calls.some(([message]) => String(message).includes("Redis command timed out"))).toBe(true);
    } finally {
      redis?.close();
      server.stop(true);
      logged.mockRestore();
    }
  });

  test("a server that cannot reach REDIS_URL says so, without its password", async () => {
    const error = await openRedis("redis://user:hunter2@127.0.0.1:9/0", { autoReconnect: false }).catch((thrown: Error) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toStartWith("REDIS_URL (redis://user@127.0.0.1:9/0) does not answer");
    expect((error as Error).message).not.toContain("hunter2");
  });

  test("a rate limit falls back to the database's bucket, and logs it, while Redis does not answer", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const unreachable = new RedisClient("redis://127.0.0.1:9", {
      connectionTimeout: 500,
      autoReconnect: false,
      maxRetries: 0,
      enableOfflineQueue: false
    });
    const asked: string[] = [];
    try {
      const fallback = { limit: async (key: string) => (asked.push(key), false) };
      expect(await new RedisRateLimit(unreachable, "sign_ins", 30, fallback).limit("k")).toBe(false);
      expect(asked).toEqual(["k"]);
      expect(JSON.parse(String(logged.mock.calls[0][0]))).toMatchObject({
        message: "rate limit fell back to the database",
        limit: "sign_ins"
      });
    } finally {
      unreachable.close();
      logged.mockRestore();
    }
  });
});
