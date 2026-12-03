import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { systemEventStatement } from "../events";
import { migrate } from "../migrate";
import { postgresSchema } from "../testing/fakes";
import { PostgresStore, safeInteger, toPositional } from "./postgres";
import { statement } from "./store";

describe("batch", () => {
  test.if(process.env.STORE === "postgres")("commits event ids in order: a write that appends one, run alone or in a batch, waits for an earlier one still open", async () => {
    const schema = postgresSchema();
    const first = await schema.store;
    await migrate(first);
    const second = PostgresStore.open(schema.url, { schema: schema.name, max: 1, fetchTypes: false });
    const gate = PostgresStore.open(schema.url, { schema: schema.name, max: 1, fetchTypes: false });
    const event = (action: string) => systemEventStatement(action, "art_order", {}, new Date().toISOString(), undefined, true);
    let wrote = false;
    const waiting = async (query: string) => {
      const sql = "SELECT 1 AS waiting FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND wait_event = 'advisory' AND query = ?";
      while (!wrote && (await gate.query(sql, [query])).length === 0) await Bun.sleep(10);
    };
    try {
      // The first stays open, its event written, until the gate lets go, however slow the runner.
      const held = "SELECT pg_advisory_xact_lock_shared(4242)";
      await gate.run("SELECT pg_advisory_lock(4242)");
      const open = first.batch([event("artifact.publish"), statement(held)]);
      await waiting(held);
      const settings = event("artifact.settings");
      const writing = second.run(settings.sql, settings.params).then(() => (wrote = true));
      await waiting("SELECT pg_advisory_xact_lock('events'::regclass::oid::bigint)");
      expect(wrote).toBe(false);
      await gate.run("SELECT pg_advisory_unlock(4242)");
      await Promise.all([open, writing]);
      // The second took its id once the first had committed, so whoever sees it sees the first's lower one too.
      const rows = await second.query<{ action: string }>("SELECT action FROM events WHERE artifact_id = 'art_order' ORDER BY id");
      expect(rows.map((row) => row.action)).toEqual(["artifact.publish", "artifact.settings"]);
    } finally {
      await Promise.all([second.close(), gate.close()]);
    }
  });
});

describe("toPositional", () => {
  test("numbers each placeholder in order", () => {
    expect(toPositional("SELECT * FROM t WHERE a = ? AND b IN (?, ?) LIMIT ?")).toBe("SELECT * FROM t WHERE a = $1 AND b IN ($2, $3) LIMIT $4");
  });

  test("leaves a ? inside quotes, quoted names and comments alone", () => {
    expect(toPositional("SELECT '?', 'it''s ?', \"col?\" FROM t WHERE a = ?")).toBe("SELECT '?', 'it''s ?', \"col?\" FROM t WHERE a = $1");
    expect(toPositional("-- why?\nSELECT /* a ? here */ ?")).toBe("-- why?\nSELECT /* a ? here */ $1");
  });

  test("keeps SQLite's numbered placeholders, which a statement may repeat", () => {
    expect(toPositional("VALUES (?1, ?2) WHERE ?2 > b AND ?1 = c")).toBe("VALUES ($1, $2) WHERE $2 > b AND $1 = c");
    expect(toPositional("WHERE a = ?2 AND b = ?")).toBe("WHERE a = $2 AND b = $3");
  });

  test("reads a backslash in a string as itself, as Postgres does", () => {
    expect(toPositional("WHERE LOWER(a) LIKE LOWER(?) ESCAPE '\\' AND b = ?")).toBe("WHERE LOWER(a) LIKE LOWER($1) ESCAPE '\\' AND b = $2");
  });
});

describe("createSchema", () => {
  const stores: PostgresStore[] = [];
  afterEach(async () => {
    for (const store of stores.splice(0)) await store.close();
  });

  function open(schema?: string) {
    const store = PostgresStore.open("postgres://unused:unused@localhost/unused", { schema });
    stores.push(store);
    return store;
  }

  test("does nothing for the default schema", async () => {
    const store = open();
    const first = spyOn(store, "first").mockResolvedValue(null);
    const run = spyOn(store, "run").mockResolvedValue({ changes: 0 });
    await store.createSchema();
    expect(first).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  test("uses an existing schema without requesting database CREATE privilege", async () => {
    const store = open("artifacts");
    const first = spyOn(store, "first").mockResolvedValue({ exists: 1 });
    const run = spyOn(store, "run").mockRejectedValue(new Error("permission denied for database app"));
    await store.createSchema();
    expect(first).toHaveBeenCalledWith("SELECT 1 FROM pg_namespace WHERE nspname = ?", ["artifacts"]);
    expect(run).not.toHaveBeenCalled();
  });

  test("creates a missing schema", async () => {
    const store = open("artifacts");
    spyOn(store, "first").mockResolvedValue(null);
    const run = spyOn(store, "run").mockResolvedValue({ changes: 0 });
    await store.createSchema();
    expect(run).toHaveBeenCalledWith("CREATE SCHEMA IF NOT EXISTS artifacts");
  });

  test("accepts a schema created concurrently after the initial probe", async () => {
    const store = open("artifacts");
    const first = spyOn(store, "first").mockResolvedValueOnce(null).mockResolvedValueOnce({ exists: 1 });
    spyOn(store, "run").mockRejectedValue(new Error("duplicate key value violates unique constraint pg_namespace_nspname_index"));
    await store.createSchema();
    expect(first).toHaveBeenCalledTimes(2);
  });

  test("preserves the create error when the schema is still missing", async () => {
    const store = open("artifacts");
    spyOn(store, "first").mockResolvedValue(null);
    const error = new Error("permission denied for database app");
    spyOn(store, "run").mockRejectedValue(error);
    await expect(store.createSchema()).rejects.toBe(error);
  });
});


test("Postgres numeric codec rejects unsafe integers instead of rounding", () => {
  expect(safeInteger("9007199254740991")).toBe(Number.MAX_SAFE_INTEGER);
  expect(safeInteger("-9007199254740991")).toBe(Number.MIN_SAFE_INTEGER);
  for (const value of ["9007199254740992", "9007199254740993", "-9223372036854775808", Infinity]) {
    expect(() => safeInteger(value)).toThrow(RangeError);
  }
});
