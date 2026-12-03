import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCLI } from "./cli";
import { getKeyBySecret, listPrincipals } from "./identity";
import { migrate } from "./migrate";
import { Settings } from "./settings";
import { FSBlobs } from "./store/fs";
import { SQLiteStore } from "./store/sqlite";

const directory = mkdtempSync(join(tmpdir(), "artifacts-cli-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
let made = 0;

/** A fresh database and file store per test, which the commands open from STORE_URL and BLOBS_URL. */
function install() {
  const root = join(directory, String(++made));
  const environment = { STORE_URL: `sqlite://${root}/artifacts.db`, BLOBS_URL: `file://${root}/blobs` };
  const run = async (args: string[], overrides: Record<string, string | undefined> = environment) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCLI(args, Settings.load(overrides), { out: (line) => out.push(line), err: (line) => err.push(line) });
    return { code, out, err: err.join("\n") };
  };
  const inspect = async <T>(read: (store: SQLiteStore) => Promise<T>) => {
    const store = SQLiteStore.open(join(root, "artifacts.db"));
    try {
      return await read(store);
    } finally {
      await store.close();
    }
  };
  return { root, run, inspect };
}

describe("the command line", () => {
  test("migrate applies each migration once and makes the directory BLOBS_URL names", async () => {
    const { root, run } = install();
    const first = await run(["migrate"]);
    expect(first.code).toBe(0);
    expect(first.err).toContain("applied 0001_init.sql, 0002_organizations.sql, 0003_string_organization.sql, 0004_provenance.sql");
    expect(existsSync(join(root, "blobs"))).toBe(true);
    expect(await run(["migrate"])).toMatchObject({ code: 0, err: "the database has every migration" });
  });

  test("check names the stores, writes, reads and deletes a test file, and names the setting that fails", async () => {
    const { root, run } = install();
    const passed = await run(["check"]);
    expect(passed.code).toBe(0);
    expect(passed.err).toBe(`records at sqlite://${root}/artifacts.db: connected\nfiles at file://${root}/blobs: wrote, read and deleted a test file`);
    const unreachable = await run(["check"], { STORE_URL: "postgres://artifacts:hunter2@127.0.0.1:1/artifacts", BLOBS_URL: `file://${root}/blobs` });
    expect(unreachable.code).toBe(1);
    expect(unreachable.err).toStartWith("check: STORE_URL postgres://artifacts@127.0.0.1:1/artifacts cannot be reached: ");
    expect(await run(["check"], { STORE_URL: `sqlite://${root}/artifacts.db`, BLOBS_URL: "s3://artifacts?endpoint=http://s3:9000" })).toMatchObject({
      code: 1,
      err: "check: BLOBS_URL is an S3 bucket, but S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are not set"
    });
  });

  test("mint-key prints the key alone, read-only unless asked, for a person it creates", async () => {
    const { run, inspect } = install();
    await run(["migrate"]);
    const reader = await run(["mint-key", "--email", "Ops@Example.com"]);
    expect(reader.code).toBe(0);
    expect(reader.out).toHaveLength(1);
    expect(reader.out[0]).toStartWith("sk_art_");
    expect(reader.err).toContain('A read key "command line" for ops@example.com');
    const writer = await run(["mint-key", "--email", "ops@example.com", "--scope", "write", "--name", "ci", "--expires-days", "30"]);

    await inspect(async (store) => {
      expect(await getKeyBySecret(store, reader.out[0])).toMatchObject({ scope: "read", name: "command line", expires_at: null });
      const key = await getKeyBySecret(store, writer.out[0]);
      expect(key).toMatchObject({ scope: "write", name: "ci", can_act_as: 0 });
      expect(Date.parse(key!.expires_at!) - Date.now()).toBeGreaterThan(29 * 86_400_000);
      expect((await listPrincipals(store, "user")).map((person) => person.email)).toEqual(["ops@example.com"]);
    });
  });

  test("create-service makes a service account, and with --key a key that may act for people", async () => {
    const { run, inspect } = install();
    await run(["migrate"]);
    expect(await run(["create-service", "--name", "gate-inbox"])).toMatchObject({ code: 0, out: [] });
    const helpdesk = await run(["create-service", "--name", "helpdesk", "--key", "production", "--scope", "write", "--can-act-as"]);
    expect(helpdesk.err).toContain('A write key "production" that may act for people');

    await inspect(async (store) => {
      expect((await listPrincipals(store, "service")).map((service) => service.name)).toEqual(["gate-inbox", "helpdesk"]);
      expect(await getKeyBySecret(store, helpdesk.out[0])).toMatchObject({ name: "production", scope: "write", can_act_as: 1 });
    });
  });

  test("reindex indexes what search lacks, and with --all every live artifact again, from the files BLOBS_URL holds", async () => {
    const { root, run, inspect } = install();
    await run(["migrate"]);
    const at = new Date().toISOString();
    const files = [{ path: "index.html", content_type: "text/html; charset=utf-8", bytes: 26 }];
    await inspect(async (store) => {
      await store.run("INSERT INTO principals (id, kind, email, name, created_at) VALUES ('usr_ops', 'user', 'ops@example.com', 'Ops', ?)", [at]);
      await store.run(
        `INSERT INTO artifacts (id, title, description, visibility, owner_id, current_version, created_by, created_at, updated_by, updated_at)
         VALUES ('art_runbook', 'Runbook', '', 'private', 'usr_ops', 1, 'usr_ops', ?, 'usr_ops', ?)`,
        [at, at]
      );
      await store.run(
        `INSERT INTO versions (artifact_id, version, title, blob_prefix, files, bytes, message, created_by, created_at)
         VALUES ('art_runbook', 1, 'Runbook', 'artifacts/art_runbook/up_1', ?, 26, '', 'usr_ops', ?)`,
        [JSON.stringify(files), at]
      );
    });
    await new FSBlobs(join(root, "blobs")).put("artifacts/art_runbook/up_1/index.html", new TextEncoder().encode("<p>restart the gateway</p>"));

    expect(await run(["reindex"])).toMatchObject({ code: 0, err: "Indexed 1 artifact." });
    expect(await run(["reindex"])).toMatchObject({ code: 0, err: "Indexed 0 artifacts." });
    expect(await run(["reindex", "--all"])).toMatchObject({ code: 0, err: "Indexed 1 artifact." });
    await inspect(async (store) => {
      expect(await store.query("SELECT artifact_id, version, title, body FROM artifact_text")).toEqual([
        { artifact_id: "art_runbook", version: 1, title: "Runbook", body: "restart the gateway" }
      ]);
    });
  });

  test("reindex names the migration a database is waiting for", async () => {
    const { root, run, inspect } = install();
    mkdirSync(root, { recursive: true });
    await inspect((store) => migrate(store, "0017"));
    expect(await run(["reindex"])).toMatchObject({
      code: 1,
      err: "reindex: Search is not enabled yet: this server's database is waiting for migration 0017_artifact_text.sql"
    });
  });

  test("refuses what it cannot run with the usage and exit code 2", async () => {
    const { run } = install();
    for (const args of [[], ["drop-tables"], ["mint-key"], ["mint-key", "--email", "ops@example.com", "--scope", "admin"], ["mint-key", "--nope"], ["create-service", "--name", "Helpdesk!"]]) {
      const result = await run(args);
      expect(result.code).toBe(2);
      expect(result.err).toContain("Usage: bun src/cli.ts <command>");
    }
  });

  test("names a setting it lacks", async () => {
    const { run } = install();
    const result = await run(["migrate"], {});
    expect(result.code).toBe(1);
    expect(result.err).toContain("migrate: STORE_URL is not set: set the environment variable STORE_URL or [storage] records");
  });
});
