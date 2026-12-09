// The stores the tests run over, picked by STORE and BLOBS so the whole suite runs over each pair:
//   STORE=d1 (default) is the D1 adapter over bun:sqlite standing in for D1; STORE=sqlite the SQLite
//   adapter; STORE=postgres a schema of its own in the database at POSTGRES_URL.
//   BLOBS=r2 (default) is the R2 adapter over an in-memory bucket; BLOBS=fs a temporary directory;
//   BLOBS=s3 a key prefix of its own in the bucket S3_BUCKET at S3_ENDPOINT.
// Every database is a throwaway built from the real migrations, so the SQL the Worker runs is checked
// against the schema that ships; it is not a migration of any environment, which a human applies.
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { D1Database, D1DatabaseSession, D1PreparedStatement, D1Result, ExecutionContext, R2Bucket, R2Object, R2ObjectBody } from "../cloudflare.types";
import type { Env } from "../config";
import { applyMigrationFile, createLedger, migrationNames, migrationsDirectory } from "../migrate";
import type { Blobs } from "../store/blobs";
import { D1Store } from "../store/d1";
import { FSBlobs } from "../store/fs";
import { PLACEHOLDER_OR_QUOTED, PostgresStore, postgresSQL } from "../store/postgres";
import { R2Blobs } from "../store/r2";
import { S3Blobs, type S3Options } from "../store/s3";
import { SQLiteStore } from "../store/sqlite";
import type { Candidates, Dialect, JSONType, Statement, Store, TextMatch, TextQuery, Value } from "../store/store";
import type { Network } from "../network";

/** D1 refuses a LIKE or GLOB pattern longer than this many bytes. */
const MAX_LIKE_PATTERN_BYTES = 50;
const OPERATOR = /\b(?:LIKE|GLOB)\b/i;
const SQL_TOKEN = new RegExp(`${PLACEHOLDER_OR_QUOTED.source}|${OPERATOR.source}`, "gi");
const BEFORE_PATTERN = /^(?:\s|\(|\w+\s*\()*$/;
const encoder = new TextEncoder();

/**
 * The pattern of each LIKE and GLOB: the literal or bound value right after it, inside any calls such as
 * LOWER(?). One built with || in the SQL is not measured.
 */
export function likePatterns(sql: string, values: readonly Value[]): string[] {
  const patterns: string[] = [];
  if (!OPERATOR.test(sql)) return patterns;
  let highest = 0;
  let operatorEnd: number | null = null;
  for (const match of sql.matchAll(SQL_TOKEN)) {
    const [token, number] = match;
    if (/^\w/.test(token)) {
      operatorEnd = match.index + token.length;
      continue;
    }
    const isPattern = operatorEnd !== null && BEFORE_PATTERN.test(sql.slice(operatorEnd, match.index));
    operatorEnd = null;
    if (token.startsWith("?")) {
      const position = number ? Number(number) : highest + 1;
      highest = Math.max(highest, position);
      const value = values[position - 1];
      if (isPattern && typeof value === "string") patterns.push(value);
    } else if (isPattern && token.startsWith("'")) {
      patterns.push(token.slice(1, -1).replaceAll("''", "'"));
    }
  }
  return patterns;
}

class FakeStatement implements D1PreparedStatement {
  constructor(
    private readonly db: Database,
    readonly sql: string,
    readonly values: Value[] = []
  ) {}

  bind(...values: Value[]): FakeStatement {
    for (const value of values) if (value === undefined) throw new Error(`D1 rejects undefined binds: ${this.sql}`);
    return new FakeStatement(this.db, this.sql, values);
  }

  // WHY: D1 fails the statement only once it compares a row; failing it outright makes a test fail whatever rows it holds.
  private assertPatternsFit(): void {
    for (const pattern of likePatterns(this.sql, this.values)) {
      if (encoder.encode(pattern).length > MAX_LIKE_PATTERN_BYTES) throw new Error("D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR");
    }
  }

  // WHY: prepare, not bun:sqlite's cached query(), which keeps a `SELECT *`'s columns from before a migration; D1 does not.
  async first<T>(): Promise<T | null> {
    this.assertPatternsFit();
    return (this.db.prepare(this.sql).get(...this.values) as T | null) ?? null;
  }

  async all<T>(): Promise<D1Result<T>> {
    this.assertPatternsFit();
    return { results: this.db.prepare(this.sql).all(...this.values) as T[], success: true, meta: { changes: 0 } };
  }

  async run(): Promise<D1Result> {
    return this.runSync();
  }

  runSync(): D1Result {
    this.assertPatternsFit();
    const { changes } = this.db.prepare(this.sql).run(...this.values);
    return { results: [], success: true, meta: { changes } };
  }
}

/** D1 applies each migration file as one transaction, with foreign keys enforced. */
export function applyMigration(db: Database, file: string): void {
  db.transaction(() => db.exec(readFileSync(join(migrationsDirectory("sqlite"), file), "utf8")))();
}

/** `before` stops short of that migration, for a database a person has not migrated yet. */
function applyMigrations(db: Database, before?: string): void {
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of migrationNames("sqlite")) if (!before || file < before) applyMigration(db, file);
}

export class FakeD1 implements D1Database {
  readonly db = new Database(":memory:");
  /** The constraint each session was opened with, and the statements each one prepared. */
  readonly sessions: { constraint: string; prepared: string[] }[] = [];

  constructor(before?: string) {
    applyMigrations(this.db, before);
  }

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this.db, sql);
  }

  /** D1 runs a batch as one transaction: one failing statement rolls back the rest. */
  async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    // WHY: D1 refuses an empty batch, which bun:sqlite would run as an empty transaction.
    if (statements.length === 0) throw new Error("D1_ERROR: No SQL statements detected.");
    return this.db.transaction(() => statements.map((statement) => (statement as FakeStatement).runSync()))();
  }

  /** One database has no replicas, so a session reads the same rows; it records what ran through it. */
  withSession(constraint: "first-primary" | "first-unconstrained"): D1DatabaseSession {
    const session = { constraint, prepared: [] as string[] };
    this.sessions.push(session);
    return {
      prepare: (sql) => (session.prepared.push(sql), this.prepare(sql)),
      batch: (statements) => this.batch(statements)
    };
  }
}

export class FakeR2 implements R2Bucket {
  readonly objects = new Map<string, { bytes: Uint8Array<ArrayBuffer>; contentType?: string }>();

  async put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<R2Object> {
    this.objects.set(key, { bytes: value.slice(), contentType: options?.httpMetadata?.contentType });
    return { key, size: value.length };
  }

  async get(key: string, options?: { range?: { offset: number; length: number } }): Promise<R2ObjectBody | null> {
    const object = this.objects.get(key);
    if (!object) return null;
    const range = options?.range;
    const bytes = range ? object.bytes.slice(range.offset, range.offset + range.length) : object.bytes;
    return {
      key,
      size: bytes.length,
      httpMetadata: { contentType: object.contentType },
      body: new Blob([bytes]).stream(),
      arrayBuffer: async () => bytes.slice().buffer
    };
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }

  /** Like R2's, the cursor survives deleting what was listed: it names the last key of the page. */
  async list(options: { prefix: string; cursor?: string; limit?: number }) {
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(options.prefix) && (!options.cursor || key > options.cursor)).sort();
    const page = keys.slice(0, options.limit ?? 1000);
    const truncated = keys.length > page.length;
    return {
      objects: page.map((key) => ({ key, size: this.objects.get(key)?.bytes.length ?? 0 })),
      truncated,
      cursor: truncated ? page[page.length - 1] : undefined
    };
  }
}

export class FakeContext implements ExecutionContext {
  readonly pending: Promise<unknown>[] = [];

  waitUntil(promise: Promise<unknown>): void {
    this.pending.push(promise);
  }

  async settle(): Promise<void> {
    await Promise.all(this.pending);
  }
}

const migrators = new WeakMap<Store, (file: string) => void | Promise<void>>();

const POSTGRES_URL = process.env.POSTGRES_URL || "postgres://postgres:postgres@127.0.0.1:5432/artifacts_test";
const S3: Omit<S3Options, "prefix"> = {
  endpoint: process.env.S3_ENDPOINT || "http://127.0.0.1:9000",
  region: process.env.S3_REGION || "us-east-1",
  bucket: process.env.S3_BUCKET || "artifacts-test",
  pathStyle: true,
  credentials: { accessKeyID: process.env.S3_ACCESS_KEY_ID || "minioadmin", secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || "minioadmin" }
};
/** In every schema and key prefix this run makes, so cleanup removes exactly what it made. */
const RUN = `artifacts_test_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
/** The run's own Postgres database, beside POSTGRES_URL's, which holds every schema the run makes. */
const RUN_URL = (() => {
  const url = new URL(POSTGRES_URL);
  url.pathname = `/${RUN}`;
  return url.toString();
})();
let made = 0;

/** A Postgres store whose schema is made at its first query, since buildEnv hands a store back at once. */
class PendingStore implements Store {
  readonly dialect: Dialect = "postgres";
  private store: Promise<PostgresStore> | undefined;

  constructor(private readonly make: () => Promise<PostgresStore>) {}

  // WHY: not in buildEnv, since a test that never queries, such as a config check, would leave a schema migrating
  // that the next test file's queries wait behind.
  get ready(): Promise<PostgresStore> {
    return (this.store ??= this.make());
  }

  async query<T>(sql: string, params?: Value[]): Promise<T[]> {
    return (await this.ready).query<T>(sql, params);
  }

  async first<T>(sql: string, params?: Value[]): Promise<T | null> {
    return (await this.ready).first<T>(sql, params);
  }

  async run(sql: string, params?: Value[]): Promise<{ changes: number }> {
    return (await this.ready).run(sql, params);
  }

  async batch(statements: Statement[]): Promise<{ changes: number }[]> {
    return (await this.ready).batch(statements);
  }

  async hasTable(table: string): Promise<boolean> {
    return (await this.ready).hasTable(table);
  }

  async hasColumn(table: string, column: string): Promise<boolean> {
    return (await this.ready).hasColumn(table, column);
  }

  jsonValue(column: string, field: string, type: JSONType): string {
    return postgresSQL.jsonValue(column, field, type);
  }

  containsText(column: string): string {
    return postgresSQL.containsText(column);
  }

  jsonElements(column: string): string {
    return postgresSQL.jsonElements(column);
  }

  isUniqueViolation(error: unknown, table: string): boolean {
    return postgresSQL.isUniqueViolation(error, table);
  }

  async searchArtifacts(query: TextQuery, candidates: Candidates, limit: number, offset: number): Promise<TextMatch[]> {
    return (await this.ready).searchArtifacts(query, candidates, limit, offset);
  }
}

/** Connected to POSTGRES_URL's database, to make and drop the run's own. */
let server: PostgresStore | undefined;
/** Connected to the run's database, to make its schemas. */
let admin: Promise<PostgresStore> | undefined;
/** Each schema with the test file that made it, which bun names in Bun.main while it loads and runs that file. */
const schemas: { name: string; file: string; store: Promise<PostgresStore> }[] = [];
let testFile: string | undefined;
let dropping = Promise.resolve();

function runDatabase(): Promise<PostgresStore> {
  return (admin ??= (async () => {
    server ??= PostgresStore.open(POSTGRES_URL, { max: 1 });
    await server.run(`CREATE DATABASE ${RUN}`);
    // WHY: a commit then returns without waiting for Postgres to flush its log to disk. Every test commits, and on a
    // CI runner whose disk stalled for seconds those waits ran tests past their timeout. The database is thrown away.
    await server.run(`ALTER DATABASE ${RUN} SET synchronous_commit = off`);
    return PostgresStore.open(RUN_URL, { max: 2 });
  })());
}

/** A schema of its own, with no tables yet, in the run's database, dropped after the run; `url` connects to it. */
export function postgresSchema(): { name: string; url: string; store: Promise<PostgresStore> } {
  const name = `${RUN}_${++made}`;
  const store = (async () => {
    await (await runDatabase()).run(`CREATE SCHEMA ${name}`);
    // WHY: the store sends and reads no arrays, and reading the array types of every schema the run has made, on
    // every new connection, slowed late test files to seconds a test and kept tens of thousands of parsers per store.
    return PostgresStore.open(RUN_URL, { schema: name, max: 1, idleSeconds: 1, fetchTypes: false });
  })();
  schemas.push({ name, file: Bun.main, store });
  return { name, url: RUN_URL, store };
}

/** Drops the schemas earlier test files made once a new file's first test starts; preload.ts runs it before each test. */
export function dropEarlierSchemas(): void {
  if (Bun.main === testFile) return;
  testFile = Bun.main;
  const done = schemas.filter(({ file }) => file !== testFile);
  if (done.length === 0) return;
  schemas.splice(0, schemas.length, ...schemas.filter(({ file }) => file === testFile));
  // WHY: in the background, so the drops overlap the next file's tests instead of adding to them. A lock timeout leaves
  // a schema a forgotten transaction still holds to the run's DROP DATABASE.
  dropping = dropping.then(async () => {
    for (const { name, store } of done) {
      await store
        .then((opened) => opened.close())
        .then(runDatabase)
        .then((database) =>
          database.batch([
            { sql: "SET LOCAL lock_timeout = '10s'", params: [] },
            { sql: `DROP SCHEMA IF EXISTS ${name} CASCADE`, params: [] }
          ])
        )
        .catch(() => undefined);
    }
  });
}

const postgresMigrations = new Map<string, string>();

/** A Postgres migration file's text, read once a run; a statement on its last line without a `;` still ends there. */
function postgresMigration(name: string): string {
  let text = postgresMigrations.get(name);
  if (text === undefined) postgresMigrations.set(name, (text = `${readFileSync(join(migrationsDirectory("postgres"), name), "utf8")}\n;\n`));
  return text;
}

/**
 * Leaves a new schema as migrate(store, before) does, each file recorded in _migrations, but in one transaction for
 * them all instead of one per file. migrations.test.ts and the store tests run migrate() itself, file by file.
 */
async function migrateAtOnce(store: PostgresStore, before?: string): Promise<void> {
  await createLedger(store);
  const [first, ...rest] = migrationNames("postgres").filter((name) => before === undefined || name < before);
  if (first === undefined) return;
  const at = new Date().toISOString();
  const recordAndRun = (name: string) => `INSERT INTO _migrations (name, applied_at) VALUES ('${name}', '${at}');\n${postgresMigration(name)}`;
  await store.applyMigration(first, postgresMigration(first) + rest.map(recordAndRun).join(""), at);
}

function postgresStore(before?: string): Store {
  const pending = new PendingStore(async () => {
    const opened = await postgresSchema().store;
    // WHY: every Postgres test makes a schema, and a transaction a migration file was most of what that cost.
    await migrateAtOnce(opened, before);
    return opened;
  });
  migrators.set(pending, async (file) => {
    await applyMigrationFile(await pending.ready, file);
  });
  return pending;
}

function testStore(before?: string): Store {
  const kind = process.env.STORE || "d1";
  if (kind === "d1") {
    const d1 = new FakeD1(before);
    const store = new D1Store(d1);
    migrators.set(store, (file) => applyMigration(d1.db, file));
    return store;
  }
  if (kind === "sqlite") {
    const store = SQLiteStore.open(":memory:");
    applyMigrations(store.db, before);
    migrators.set(store, (file) => applyMigration(store.db, file));
    return store;
  }
  if (kind === "postgres") return postgresStore(before);
  throw new Error(`STORE is "${kind}"; use d1, sqlite or postgres`);
}

/** Applies one more migration to a store from buildEnv, as a person does after a deploy. */
export async function applyMigrationTo(store: Store, file: string): Promise<void> {
  const migrate = migrators.get(store);
  if (!migrate) throw new Error("applyMigrationTo takes a store that buildEnv made");
  await migrate(file);
}

const blobDirectories: string[] = [];
let s3Used = false;

/** Makes what the chosen stores need before the first test, and fails early naming the one it cannot reach. */
export async function prepareTestStorage(): Promise<void> {
  if (process.env.STORE === "postgres") {
    server ??= PostgresStore.open(POSTGRES_URL, { max: 1 });
    await server.run("SELECT 1").catch((error: Error) => {
      throw new Error(`STORE=postgres cannot reach POSTGRES_URL (${new URL(POSTGRES_URL).host}): ${error.message}`);
    });
  }
  if (process.env.BLOBS === "s3") {
    await new S3Blobs({ ...S3, prefix: "" }).ensureBucket().catch((error: Error) => {
      throw new Error(`BLOBS=s3 cannot use bucket ${S3.bucket} at S3_ENDPOINT (${S3.endpoint}): ${error.message}`);
    });
  }
}

/** Removes what the stores the tests made left behind; preload.ts runs it after the last test file. */
export async function removeTestStorage(): Promise<void> {
  for (const directory of blobDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
  await dropping;
  await Promise.all(schemas.splice(0).map(async ({ store }) => (await store.catch(() => undefined))?.close()));
  if (admin) {
    await (await admin.catch(() => undefined))?.close();
    admin = undefined;
    // WHY: one database for the run, dropped whole, since dropping its schemas one by one locks every object in each
    // and took minutes after a full run.
    await server?.run(`DROP DATABASE IF EXISTS ${RUN} WITH (FORCE)`);
  }
  await server?.close();
  server = undefined;
  if (s3Used) {
    const bucket = new S3Blobs({ ...S3, prefix: "" });
    let cursor: string | null = null;
    do {
      const page = await bucket.list(RUN, cursor);
      await bucket.delete(page.keys);
      cursor = page.cursor;
    } while (cursor);
  }
}

function testBlobs(): Blobs {
  const kind = process.env.BLOBS || "r2";
  if (kind === "r2") return new R2Blobs(new FakeR2());
  if (kind === "fs") {
    const directory = mkdtempSync(join(tmpdir(), "artifacts-blobs-"));
    blobDirectories.push(directory);
    return new FSBlobs(directory);
  }
  if (kind === "s3") {
    s3Used = true;
    return new S3Blobs({ ...S3, prefix: `${RUN}_${++made}/` });
  }
  throw new Error(`BLOBS is "${kind}"; use r2, fs or s3`);
}

export type SentToS3 = { method: string; url: URL; headers: Headers; body: string };

/** An S3 that records each request and answers with `respond`. */
export function fakeS3(respond: (request: SentToS3) => Response, options: Partial<S3Options> = {}) {
  const sent: SentToS3[] = [];
  const fetcher = (async (input: URL, init: RequestInit) => {
    const request = {
      method: init.method ?? "GET",
      url: new URL(input),
      headers: new Headers(init.headers),
      body: init.body ? new TextDecoder().decode(init.body as Uint8Array) : ""
    };
    sent.push(request);
    return respond(request);
  }) as unknown as typeof fetch;
  const blobs = new S3Blobs({
    endpoint: "https://s3.example.com",
    region: "us-east-1",
    bucket: "bucket",
    pathStyle: true,
    credentials: { accessKeyID: "AKIDEXAMPLE", secretAccessKey: "secret-never-shown" },
    fetch: fetcher,
    ...options
  });
  return { blobs, sent };
}

/** Every key a file store holds. */
export async function blobKeys(blobs: Blobs): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await blobs.list("", cursor);
    keys.push(...page.keys);
    cursor = page.cursor;
  } while (cursor);
  return keys;
}

export const APP = "https://artifacts.test";
export const CONTENT = "https://artifacts-content.test";
export const CLERK = "https://clerk.test";

/** What a key is told when it calls a tool its restrictions leave out, and when it is read-only. */
export const notAllowed = (tool: string, page = "agents") => `This API key may not call ${tool}; ask its owner for a key that may, at ${APP}/${page}`;
export const readOnlyRefused = (tool: string, page = "agents") => `This API key is read-only, so it may not call ${tool}; ask its owner for one that can write, at ${APP}/${page}`;

export type TestEnv = Env & { STORE: Store; FILES: Blobs };

/** No test reaches the network unless it passes buildEnv a NETWORK of its own. */
const OFFLINE: Network = {
  resolve: async () => {
    throw new Error("tests look up no names; pass buildEnv a NETWORK");
  },
  fetch: async () => {
    throw new Error("tests send no requests; pass buildEnv a NETWORK");
  }
};

/** Stores come from STORE and BLOBS unless `overrides` names its own, or none with undefined. */
export function buildEnv(overrides: Partial<Env> = {}, migrationsBefore?: string): TestEnv {
  return {
    STORE: "STORE" in overrides ? overrides.STORE : testStore(migrationsBefore),
    FILES: "FILES" in overrides ? overrides.FILES : testBlobs(),
    APP_ORIGIN: APP,
    CONTENT_ORIGIN: CONTENT,
    // A deployed instance's kind of settings: Clerk sign-in, an admin rule by email domain, members who do not publish.
    AUTH_PROVIDER: "clerk",
    AUTH_ISSUER: CLERK,
    AUTH_CLIENT_ID: "artifacts-client",
    AUTH_CLIENT_SECRET: "client-secret",
    AUTH_ADMIN_RULE: "domain:string.example",
    MEMBERS_PUBLISH: "false",
    SIGNING_KEY: "test-signing-key",
    NETWORK: OFFLINE,
    ...overrides
  } as TestEnv;
}
