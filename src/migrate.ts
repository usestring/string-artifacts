import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Blobs } from "./store/blobs";
import { PostgresStore } from "./store/postgres";
import { S3Blobs } from "./store/s3";
import type { Dialect, Store } from "./store/store";

// WHY: wrangler.jsonc's migrations_dir and SQLite read migrations/ as it is; Postgres reads its twin files.
const MIGRATIONS = join(import.meta.dirname, "..", "migrations");

export function migrationsDirectory(dialect: Dialect): string {
  return dialect === "postgres" ? join(MIGRATIONS, "postgres") : MIGRATIONS;
}

export function migrationNames(dialect: Dialect): string[] {
  return readdirSync(migrationsDirectory(dialect))
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

/** SQLite and Postgres, which this runner migrates. D1 is migrated by wrangler, through migrate_artifacts.yml. */
export interface MigratingStore extends Store {
  /** Runs one migration file and records its name, in one transaction; false when the name was already recorded. */
  applyMigration(name: string, script: string, at: string): Promise<boolean>;
}

/**
 * Applies, in order, every migration that _migrations does not record yet, each in its own transaction, and
 * returns the names it applied. `before` stops short of that file. Two runners at once are safe: a file is
 * claimed by its _migrations row, so the second runner skips it.
 */
export async function migrate(store: MigratingStore, before?: string): Promise<string[]> {
  await createLedger(store);
  const recorded = new Set((await store.query<{ name: string }>("SELECT name FROM _migrations")).map((row) => row.name));
  const applied: string[] = [];
  for (const name of migrationNames(store.dialect)) {
    if (recorded.has(name) || (before !== undefined && name >= before)) continue;
    if (await apply(store, name)) applied.push(name);
  }
  return applied;
}

/** Applies one named migration, whatever else is pending. */
export async function applyMigrationFile(store: MigratingStore, name: string): Promise<boolean> {
  await createLedger(store);
  return apply(store, name);
}

function apply(store: MigratingStore, name: string): Promise<boolean> {
  return store.applyMigration(name, readFileSync(join(migrationsDirectory(store.dialect), name), "utf8"), new Date().toISOString());
}

/** Makes the _migrations table that records each applied file, if it is not there yet. */
export async function createLedger(store: MigratingStore): Promise<void> {
  try {
    await store.run("CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  } catch (error) {
    // WHY: Postgres can refuse one of two IF NOT EXISTS creates that race, though the table then exists.
    if (!(await store.hasTable("_migrations"))) throw error;
  }
}

/** Tries `attempt` for up to `seconds`, for a store a container starts beside this one. */
async function waitFor<T>(name: string, attempt: () => Promise<T>, say: (line: string) => void, seconds = 60): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (Date.now() >= deadline) throw new Error(`gave up waiting for ${name} after ${seconds} seconds: ${reason}`);
      say(`waiting for ${name}: ${reason}`);
      await Bun.sleep(2000);
    }
  }
}

/**
 * Applies the migrations the database has not recorded, then creates the bucket, waiting up to a minute for each store.
 * Returns the migrations it applied.
 */
export async function migrateStores(store: MigratingStore, blobs: Blobs | null, say: (line: string) => void, waitSeconds = 60): Promise<string[]> {
  await waitFor("STORE_URL", () => store.first("SELECT 1 AS ok"), say, waitSeconds);
  if (store instanceof PostgresStore) await store.createSchema();
  const applied = await migrate(store);
  say(applied.length ? `applied ${applied.join(", ")}` : "the database has every migration");
  if (blobs instanceof S3Blobs) say(`bucket ${await waitFor("BLOBS_URL", () => blobs.ensureBucket(), say, waitSeconds)}`);
  return applied;
}
