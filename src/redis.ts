// Redis or Valkey, for a server runtime with more than one replica: the file cache and the per-minute rate limits
// they share. Only src/server.ts imports this; a Worker caches in memory and the Cache API, and limits with
// Cloudflare's rate-limiting bindings.
import { RedisClient, type RedisOptions } from "bun";

import { CACHE_SECONDS, cacheError, type SharedFiles } from "./cache";
import type { RateLimiter } from "./rate_limit";
import type { Store } from "./store/store";
import { retryable, sleep, viewsNotWritten, writeViews, type ViewQueue, type ViewWrite } from "./views";
import { redacted } from "./store/open";

const PREFIX = "artifacts:";
const COMMAND_TIMEOUT_MS = 250;

async function withRedisTimeout<T>(command: Promise<T>): Promise<T> {
  let timer: Timer | undefined;
  try {
    return await Promise.race([
      command,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Redis command timed out")), COMMAND_TIMEOUT_MS);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A client for REDIS_URL (redis://, rediss:// for TLS, or valkey://) once it answers within five seconds, or an error
 * naming the setting. It reconnects for as long as the server runs, and while it is disconnected a command fails at
 * once rather than wait, so the cache falls back to storage and the limits to the database.
 */
export async function openRedis(url: string, options: RedisOptions = {}): Promise<RedisClient> {
  const redis = new RedisClient(url, {
    connectionTimeout: 5_000,
    enableOfflineQueue: false,
    maxRetries: 0xffffffff,
    ...options
  });
  let timer: Timer | undefined;
  try {
    await Promise.race([
      redis.connect(),
      new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("no answer within 5 seconds")), 5_000)))
    ]);
    await withRedisTimeout(redis.send("PING", []));
  } catch (error) {
    redis.close();
    throw new Error(`REDIS_URL (${redacted(url)}) does not answer: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
  return redis;
}

/** File bytes every replica shares, each kept CACHE_SECONDS. */
export class RedisCache implements SharedFiles {
  constructor(private readonly redis: RedisClient) {}

  async file(key: string): Promise<Uint8Array<ArrayBuffer> | null> {
    try {
      return await withRedisTimeout(this.redis.getBuffer(`${PREFIX}f:${key}`));
    } catch (error) {
      cacheError("read", error);
      return null;
    }
  }

  async keepFile(key: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    await withRedisTimeout(this.redis.set(`${PREFIX}f:${key}`, bytes, "EX", CACHE_SECONDS)).catch((error) => cacheError("write", error));
  }
}

// A leaky bucket as StoreRateLimiter keeps in the database: `capacity` calls at once, leaking evenly over the
// period. ARGV: now in ms, the leak per ms, the capacity, and the period, after which an idle bucket is empty.
const TAKE = `
local stored = redis.call('HMGET', KEYS[1], 'level', 'at')
local now = tonumber(ARGV[1])
local at = tonumber(stored[2] or ARGV[1])
local level = math.max(0, tonumber(stored[1] or '0') - math.max(0, now - at) * tonumber(ARGV[2]))
if level + 1 > tonumber(ARGV[3]) then return 0 end
redis.call('HSET', KEYS[1], 'level', tostring(level + 1), 'at', tostring(math.max(now, at)))
redis.call('PEXPIRE', KEYS[1], ARGV[4])
return 1`;
const TAKE_SHA = new Bun.CryptoHasher("sha1").update(TAKE).digest("hex");

/** A per-minute limit every replica shares. When Redis does not answer, `fallback` decides, and the failure is logged. */
export class RedisRateLimit implements RateLimiter {
  constructor(
    private readonly redis: RedisClient,
    private readonly name: string,
    private readonly capacity: number,
    private readonly fallback: RateLimiter,
    private readonly periodMs = 60_000,
    private readonly now: () => number = Date.now
  ) {}

  async limit(key: string): Promise<boolean> {
    if (this.capacity <= 0) return false;
    const args = [
      "1",
      `${PREFIX}rl:${this.name}:${key}`,
      String(this.now()),
      String(this.capacity / this.periodMs),
      String(this.capacity),
      String(this.periodMs)
    ];
    try {
      // WHY: by its hash, so the script is sent only when Redis has not seen it, once after each restart.
      const taken = await withRedisTimeout(this.redis.send("EVALSHA", [TAKE_SHA, ...args])).catch((error: unknown) => {
        if (error instanceof Error && error.message.startsWith("NOSCRIPT"))
          return withRedisTimeout(this.redis.send("EVAL", [TAKE, ...args]));
        throw error;
      });
      return taken === 1;
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "rate limit fell back to the database",
          limit: this.name,
          error: error instanceof Error ? error.message : String(error)
        })
      );
      return this.fallback.limit(key);
    }
  }
}

const VIEWS_KEY = `${PREFIX}views`;
/** How many queued writes one drain takes at a time, and at most how many batches. */
const DRAIN_BATCH = 500;
const DRAIN_BATCHES = 20;

/**
 * Views and beacons in one Redis list that every replica drains, in the order they came, so a beacon follows its
 * view whichever replica took either. A replica that queues one drains after `windowMs`; the flush-views job drains
 * what a replica left behind. While Redis does not answer, each write goes straight to the database.
 */
export class RedisViews implements ViewQueue {
  private draining: Promise<number> | null = null;

  constructor(
    private readonly redis: RedisClient,
    private readonly store: Store,
    private readonly windowMs = 1_000
  ) {}

  async add(write: ViewWrite): Promise<void> {
    try {
      await withRedisTimeout(this.redis.send("RPUSH", [VIEWS_KEY, JSON.stringify(write)]));
    } catch (error) {
      cacheError("write", error);
      await writeViews(this.store, [write]).catch((failed: unknown) => viewsNotWritten(1, failed));
      return;
    }
    this.draining ??= sleep(this.windowMs).then(() => {
      this.draining = null;
      return this.flush();
    });
    await this.draining;
  }

  async flush(): Promise<number> {
    let taken = 0;
    for (let batch = 0; batch < DRAIN_BATCHES; batch++) {
      let entries: string[] | null;
      try {
        entries = (await withRedisTimeout(this.redis.send("LPOP", [VIEWS_KEY, String(DRAIN_BATCH)]))) as string[] | null;
      } catch (error) {
        cacheError("read", error);
        break;
      }
      if (!entries?.length) break;
      taken += entries.length;
      let again: ViewWrite[];
      try {
        again = retryable(
          await writeViews(
            this.store,
            entries.map((entry) => JSON.parse(entry) as ViewWrite)
          )
        );
      } catch (error) {
        viewsNotWritten(entries.length, error);
        continue;
      }
      // WHY: a beacon whose view no replica wrote yet goes back to the end of the list, for the next drain.
      if (again.length > 0) {
        await withRedisTimeout(this.redis.send("RPUSH", [VIEWS_KEY, ...again.map((write) => JSON.stringify(write))])).catch((error) =>
          viewsNotWritten(again.length, error)
        );
        break;
      }
    }
    return taken;
  }
}
