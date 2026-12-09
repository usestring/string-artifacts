import type { RateLimit } from "./cloudflare.types";
import { statement, type Statement, type Store } from "./store/store";

/** Resolves true when one more call may go ahead for `key`, false when it is over the limit. */
export interface RateLimiter {
  limit(key: string): Promise<boolean>;
}

/** The per-minute limits. Each has a Cloudflare binding and, for a runtime without one, a var. */
export const RATE_LIMITS = {
  key_writes: { binding: "KEY_WRITES_LIMITER", perMinute: "KEY_WRITES_PER_MINUTE", fallback: 60 },
  key_reads: { binding: "KEY_READS_LIMITER", perMinute: "KEY_READS_PER_MINUTE", fallback: 600 },
  sign_ins: { binding: "SIGN_INS_LIMITER", perMinute: "SIGN_INS_PER_MINUTE", fallback: 30 },
  abuse_reports: { binding: "ABUSE_REPORTS_LIMITER", perMinute: "ABUSE_REPORTS_PER_MINUTE", fallback: 5 },
  state_writes: { binding: "STATE_WRITES_LIMITER", perMinute: "STATE_WRITES_PER_MINUTE", fallback: 60 },
  state_reads: { binding: "STATE_READS_LIMITER", perMinute: "STATE_READS_PER_MINUTE", fallback: 600 },
  oauth_registrations: { binding: "OAUTH_REGISTRATIONS_LIMITER", perMinute: "OAUTH_REGISTRATIONS_PER_MINUTE", fallback: 10 },
  keyless_publishes: { binding: "KEYLESS_PUBLISHES_LIMITER", perMinute: "KEYLESS_PUBLISHES_PER_MINUTE", fallback: 5 },
  device_logins: { binding: "DEVICE_LOGINS_LIMITER", perMinute: "DEVICE_LOGINS_PER_MINUTE", fallback: 10 },
  // Per email address, beside sign_ins per client address, so guesses spread over many networks still wait.
  password_attempts: { binding: "PASSWORD_ATTEMPTS_LIMITER", perMinute: "PASSWORD_ATTEMPTS_PER_MINUTE", fallback: 10 }
} as const;
export type RateLimitName = keyof typeof RATE_LIMITS;

export class BindingRateLimiter implements RateLimiter {
  constructor(private readonly binding: RateLimit) {}

  async limit(key: string): Promise<boolean> {
    return (await this.binding.limit({ key })).success;
  }
}

const SWEEP_CHANCE = 0.01;

// The bucket's level once it has leaked since its last call, held between 0 and the capacity.
// ?2 is now, ?3 the leak per millisecond, ?4 the capacity, ?5 the calls a take spends. WHY: the cast keeps
// Postgres from reading the fraction ?3 as an integer, the type of what it multiplies.
const LEAKED = "(rate_limits.level - (CASE WHEN ?2 > rate_limits.updated_at THEN ?2 - rate_limits.updated_at ELSE 0 END) * CAST(?3 AS DOUBLE PRECISION))";
const LEVEL = `(CASE WHEN ${LEAKED} < 0 THEN 0 WHEN ${LEAKED} > ?4 THEN ?4 ELSE ${LEAKED} END)`;
const TAKE = `INSERT INTO rate_limits (bucket, level, updated_at) VALUES (?1, ?5, ?2)
  ON CONFLICT (bucket) DO UPDATE SET level = ${LEVEL} + ?5,
    updated_at = CASE WHEN ?2 > rate_limits.updated_at THEN ?2 ELSE rate_limits.updated_at END
  WHERE ${LEVEL} + ?5 <= ?4`;

/**
 * A leaky bucket in the database: `capacity` calls at once, leaking evenly over `periodMs`. It
 * serves a runtime without Cloudflare's bindings and the daily quota, which is longer than any
 * binding's period. The level counts calls, so a changed capacity applies to what was already
 * used. Until migration 0008 adds its table it allows every call.
 */
export class StoreRateLimiter implements RateLimiter {
  constructor(
    private readonly store: Store,
    private readonly name: string,
    private readonly capacity: number,
    private readonly periodMs: number,
    private readonly now: () => number = Date.now
  ) {}

  async limit(key: string): Promise<boolean> {
    if (this.capacity <= 0) return false;
    if (!(await this.store.hasTable("rate_limits"))) return true;
    // WHY: one statement, so two racing calls cannot both take the last place. A refused call
    // matches no row and changes nothing.
    const take = this.take(key);
    const { changes } = await this.store.run(take.sql, take.params);
    if (Math.random() < SWEEP_CHANCE) {
      // A bucket idle for a whole period has leaked empty, which is the same as no row. WHY: a prefix
      // match, not a range, since Postgres orders text by its locale, where ":" and ";" need not sort apart.
      const prefix = `${this.name}:`;
      await this.store.run("DELETE FROM rate_limits WHERE substr(bucket, 1, ?) = ? AND updated_at < ?", [prefix.length, prefix, this.now() - this.periodMs]);
    }
    return changes > 0;
  }

  /** Whether there is room for `calls` more, without spending them. */
  async allows(key: string, calls = 1): Promise<boolean> {
    if (this.capacity <= 0 || calls > this.capacity) return false;
    if (!(await this.store.hasTable("rate_limits"))) return true;
    const row = await this.store.first<{ level: number; updated_at: number }>("SELECT level, updated_at FROM rate_limits WHERE bucket = ?", [this.bucket(key)]);
    if (!row) return true;
    const leaked = row.level - Math.max(0, this.now() - row.updated_at) * (this.capacity / this.periodMs);
    return Math.min(this.capacity, Math.max(0, leaked)) + calls <= this.capacity;
  }

  /** Spends `calls` when there is room for all of them; for a caller's own batch, once the table exists. */
  take(key: string, calls = 1): Statement {
    return statement(TAKE, [this.bucket(key), this.now(), this.capacity / this.periodMs, this.capacity, calls]);
  }

  private bucket(key: string): string {
    return `${this.name}:${key}`;
  }
}
