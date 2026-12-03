import { describe, expect, test } from "bun:test";

import { BindingRateLimiter, StoreRateLimiter } from "./rate_limit";
import { buildEnv } from "./testing/fakes";

/** A database from STORE, migrated up to `before` when given. */
const database = (before?: string) => buildEnv({}, before).STORE;

describe("StoreRateLimiter", () => {
  test("lets a burst of the capacity through, refuses the next, and refills evenly", async () => {
    let now = 1_000_000;
    const limiter = new StoreRateLimiter(database(), "test", 3, 60_000, () => now);
    expect([await limiter.limit("a"), await limiter.limit("a"), await limiter.limit("a")]).toEqual([true, true, true]);
    expect(await limiter.limit("a")).toBe(false);
    expect(await limiter.limit("b")).toBe(true);
    now += 19_999;
    expect(await limiter.limit("a")).toBe(false);
    now += 1;
    expect(await limiter.limit("a")).toBe(true);
    expect(await limiter.limit("a")).toBe(false);
    now += 10 * 60_000;
    expect([await limiter.limit("a"), await limiter.limit("a"), await limiter.limit("a"), await limiter.limit("a")]).toEqual([true, true, true, false]);
  });

  test("a capacity that does not divide the period still allows all of it", async () => {
    const limiter = new StoreRateLimiter(database(), "test", 7, 86_400_000, () => 5_000);
    const results = [];
    for (let call = 0; call < 8; call++) results.push(await limiter.limit("a"));
    expect(results).toEqual([true, true, true, true, true, true, true, false]);
  });

  test("a changed capacity applies to what was already used", async () => {
    const db = database();
    const at = () => 7_000;
    for (let call = 0; call < 5; call++) await new StoreRateLimiter(db, "q", 5, 86_400_000, at).limit("k");
    expect(await new StoreRateLimiter(db, "q", 5, 86_400_000, at).limit("k")).toBe(false);
    expect(await new StoreRateLimiter(db, "q", 3, 86_400_000, at).limit("k")).toBe(false);
    expect(await new StoreRateLimiter(db, "q", 6, 86_400_000, at).limit("k")).toBe(true);
    expect(await new StoreRateLimiter(db, "q", 6, 86_400_000, at).limit("k")).toBe(false);
  });

  test("allows peeks without spending, and take spends inside a caller's batch", async () => {
    const db = database();
    const limiter = new StoreRateLimiter(db, "q", 1, 60_000, () => 9_000);
    expect(await limiter.allows("k")).toBe(true);
    expect(await limiter.allows("k")).toBe(true);
    await db.batch([limiter.take("k")]);
    expect(await limiter.allows("k")).toBe(false);
    expect(await limiter.limit("k")).toBe(false);
  });

  test("keeps buckets of different names apart", async () => {
    const db = database();
    const one = new StoreRateLimiter(db, "one", 1, 60_000);
    const other = new StoreRateLimiter(db, "other", 1, 60_000);
    expect(await one.limit("k")).toBe(true);
    expect(await one.limit("k")).toBe(false);
    expect(await other.limit("k")).toBe(true);
  });

  test("refuses everything at capacity 0", async () => {
    expect(await new StoreRateLimiter(database(), "test", 0, 60_000).limit("a")).toBe(false);
  });

  test("allows every call on a database without migration 0008", async () => {
    const limiter = new StoreRateLimiter(database("0008"), "test", 1, 60_000);
    expect([await limiter.limit("a"), await limiter.limit("a")]).toEqual([true, true]);
  });

  test("a clock that went backwards never refills a bucket", async () => {
    let now = 5_000_000;
    const limiter = new StoreRateLimiter(database(), "test", 1, 60_000, () => now);
    expect(await limiter.limit("a")).toBe(true);
    now -= 30_000;
    expect(await limiter.limit("a")).toBe(false);
  });
});

describe("BindingRateLimiter", () => {
  test("passes the key to the binding and returns its verdict", async () => {
    const keys: string[] = [];
    const limiter = new BindingRateLimiter({ limit: async ({ key }) => (keys.push(key), { success: key === "ok" }) });
    expect([await limiter.limit("ok"), await limiter.limit("no")]).toEqual([true, false]);
    expect(keys).toEqual(["ok", "no"]);
  });
});
