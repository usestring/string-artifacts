import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyMigration, applyMigrationTo, buildEnv, FakeD1, likePatterns } from "../testing/fakes";
import { D1Store } from "./d1";
import { SQLiteStore } from "./sqlite";
import { statement, type Value } from "./store";

const AT = "2026-10-19T00:00:00.000Z";
const INSERT_SERVICE = "INSERT INTO principals (id, kind, email, name, created_at) VALUES (?, 'service', NULL, ?, ?)";

describe(`the record store (STORE=${process.env.STORE || "d1"})`, () => {
  test("reads rows, a first row or null, and counts the rows a write changed", async () => {
    const { STORE: store } = buildEnv();
    expect(await store.run(INSERT_SERVICE, ["svc_a", "alpha", AT])).toEqual({ changes: 1 });
    await store.run(INSERT_SERVICE, ["svc_b", "beta", AT]);

    expect(await store.query<{ id: string }>("SELECT id FROM principals WHERE name IN ('alpha', 'beta') ORDER BY id")).toEqual([{ id: "svc_a" }, { id: "svc_b" }]);
    expect(await store.first<{ name: string }>("SELECT name FROM principals WHERE id = ?", ["svc_b"])).toEqual({ name: "beta" });
    expect(await store.first("SELECT name FROM principals WHERE id = ?", ["svc_none"])).toBeNull();
    expect(await store.run("UPDATE principals SET disabled_at = ? WHERE name IN ('alpha', 'beta')", [AT])).toEqual({ changes: 2 });
  });

  test("a batch is one transaction: a failing statement undoes the ones before it", async () => {
    const { STORE: store } = buildEnv();
    await expect(store.batch([statement(INSERT_SERVICE, ["svc_a", "alpha", AT]), statement(INSERT_SERVICE, ["svc_a", "again", AT])])).rejects.toThrow();
    expect(await store.first("SELECT id FROM principals WHERE id = ?", ["svc_a"])).toBeNull();

    const results = await store.batch([
      statement(INSERT_SERVICE, ["svc_a", "alpha", AT]),
      statement("UPDATE principals SET name = ? WHERE id = ?", ["renamed", "svc_a"])
    ]);
    expect(results).toEqual([{ changes: 1 }, { changes: 1 }]);
    expect(await store.first<{ name: string }>("SELECT name FROM principals WHERE id = ?", ["svc_a"])).toEqual({ name: "renamed" });
  });

  test("names a unique-key refusal by its table", async () => {
    const { STORE: store } = buildEnv();
    await store.run(INSERT_SERVICE, ["svc_a", "alpha", AT]);
    const refused = await store.run(INSERT_SERVICE, ["svc_a", "again", AT]).catch((error: unknown) => error);
    expect(store.isUniqueViolation(refused, "principals")).toBe(true);
    expect(store.isUniqueViolation(refused, "api_keys")).toBe(false);
    expect(store.isUniqueViolation(new Error("UNIQUE constraint failed elsewhere"), "principals")).toBe(false);
  });

  test("reads a field of JSON text as text or as an integer", async () => {
    const { STORE: store } = buildEnv();
    await store.run(INSERT_SERVICE, ["svc_a", "alpha", AT]);
    await store.run("INSERT INTO events (at, actor_id, action, detail) VALUES (?, 'svc_a', 'artifact.create', ?)", [AT, '{"key_id":"key_1","version":2}']);
    const key = store.jsonValue("detail", "key_id", "text");
    const version = store.jsonValue("detail", "version", "integer");
    expect(await store.first<{ key_id: string; version: number }>(`SELECT ${key} AS key_id, ${version} AS version FROM events`)).toEqual({ key_id: "key_1", version: 2 });
    expect(await store.first<{ action: string }>(`SELECT action FROM events WHERE ${version} = ?`, [2])).toEqual({ action: "artifact.create" });
    expect(await store.first<{ missing: null }>(`SELECT ${store.jsonValue("detail", "missing", "text")} AS missing FROM events`)).toEqual({ missing: null });
    expect(() => store.jsonValue("detail", "key_id') OR ('1", "text")).toThrow("not a JSON field name");
  });

  test("finds text a column contains in either case, %, _ and \\ taken literally, at any length", async () => {
    const { STORE: store } = buildEnv();
    const long = `Quarterly ${"revenue ".repeat(24)}`.trim();
    const wide = "四半期売上報告書".repeat(3);
    for (const [id, name] of [["svc_a", long], ["svc_b", wide], ["svc_c", "100%_done\\ok"]]) await store.run(INSERT_SERVICE, [id, name, AT]);
    const named = async (text: string) =>
      (await store.query<{ id: string }>(`SELECT id FROM principals WHERE kind = 'service' AND ${store.containsText("name")} ORDER BY id`, [text])).map((row) => row.id);
    expect(await named("QUARTERLY")).toEqual(["svc_a"]);
    expect(await named(long.toUpperCase())).toEqual(["svc_a"]);
    expect(await named(wide.slice(1))).toEqual(["svc_b"]);
    expect(await named("%_d")).toEqual(["svc_c"]);
    expect(await named("\\")).toEqual(["svc_c"]);
    expect(await named("_")).toEqual(["svc_c"]);
    expect(await named(`${long} more`)).toEqual([]);
  });

  test("finds a migration's table or column once a person has applied it", async () => {
    const { STORE: store } = buildEnv({}, "0004_provenance.sql");
    expect(await store.hasTable("versions")).toBe(true);
    expect(await store.hasTable("no_such_table")).toBe(false);
    expect(await store.hasColumn("versions", "title")).toBe(true);
    expect(await store.hasColumn("versions", "provenance")).toBe(false);
    expect(await store.hasColumn("no_such_table", "provenance")).toBe(false);

    await applyMigrationTo(store, "0004_provenance.sql");
    expect(await store.hasColumn("versions", "provenance")).toBe(true);
    await expect(store.hasTable("versions; DROP TABLE versions")).rejects.toThrow("not a table name");
  });
});

describe("FakeD1", () => {
  test("refuses a LIKE or GLOB pattern over 50 bytes, bound or literal, as D1 does", async () => {
    const store = new D1Store(new FakeD1());
    await store.run(INSERT_SERVICE, ["svc_a", "alpha", AT]);
    const select = (sql: string, params: Value[] = []) => store.query(`SELECT id FROM principals WHERE ${sql}`, params);
    const refused = "LIKE or GLOB pattern too complex";
    expect(await select("name LIKE ?", [`%${"a".repeat(48)}%`])).toEqual([]);
    await expect(select("name LIKE ?", [`%${"a".repeat(49)}%`])).rejects.toThrow(refused);
    await expect(select("LOWER(name) NOT LIKE LOWER(?) ESCAPE '\\'", [`%${"文".repeat(17)}%`])).rejects.toThrow(refused);
    await expect(select("id = ? AND name GLOB ?", ["svc_a", "x".repeat(51)])).rejects.toThrow(refused);
    await expect(select(`name LIKE '${"b".repeat(51)}'`)).rejects.toThrow(refused);
    await expect(store.batch([statement(INSERT_SERVICE, ["svc_b", "beta", AT]), statement("DELETE FROM principals WHERE name LIKE ?2 OR id = ?1", ["svc_none", "c".repeat(51)])])).rejects.toThrow(refused);
    expect(await store.first("SELECT id FROM principals WHERE id = 'svc_b'")).toBeNull();
    expect(await select("name LIKE 'al%' AND id <> ?", ["d".repeat(200)])).toEqual([{ id: "svc_a" }]);
    expect(likePatterns("a LIKE ? AND b = '?' AND c LIKE ?3 AND d GLOB ? -- LIKE ?", ["p1", "x", "p3", "p4"])).toEqual(["p1", "p3", "p4"]);
  });
});

describe("SQLiteStore", () => {
  test("opens a file with foreign keys enforced and write-ahead logging", async () => {
    const directory = mkdtempSync(join(tmpdir(), "artifacts-sqlite-"));
    try {
      const store = SQLiteStore.open(join(directory, "artifacts.db"));
      applyMigration(store.db, "0001_init.sql");
      expect(await store.first<{ journal_mode: string }>("PRAGMA journal_mode")).toEqual({ journal_mode: "wal" });
      await expect(store.run("INSERT INTO sessions (token_hash, principal_id, created_at, expires_at) VALUES ('t', 'usr_none', ?, ?)", [AT, AT])).rejects.toThrow(
        "FOREIGN KEY"
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("reads the columns a migration adds while the store is open", async () => {
    const store = SQLiteStore.open(":memory:");
    for (const file of ["0001_init.sql", "0002_organizations.sql", "0003_string_organization.sql"]) applyMigration(store.db, file);
    await store.run(INSERT_SERVICE, ["svc_a", "alpha", AT]);
    expect(await store.query("SELECT * FROM versions")).toEqual([]);

    applyMigration(store.db, "0004_provenance.sql");
    await store.batch([
      statement(
        "INSERT INTO artifacts (id, title, visibility, owner_id, current_version, created_by, created_at, updated_by, updated_at) VALUES ('art_a', 'A', 'private', 'svc_a', 1, 'svc_a', ?, 'svc_a', ?)",
        [AT, AT]
      ),
      statement(
        "INSERT INTO versions (artifact_id, version, title, blob_prefix, files, bytes, created_by, created_at, provenance) VALUES ('art_a', 1, 'A', 'p', '[]', 0, 'svc_a', ?, '{}')",
        [AT]
      )
    ]);
    expect(await store.query("SELECT * FROM versions")).toEqual([expect.objectContaining({ artifact_id: "art_a", provenance: "{}" })]);
  });
});
