import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCLI, type Remote } from "./cli";
import { createSession, getKeyBySecret, getUserByEmail, listPrincipals, recordSignIn } from "./identity";
import { migrate } from "./migrate";
import { BUN_PASSWORDS } from "./password_hashing";
import { setPasswordAsOperator, storedPassword } from "./passwords";
import { Settings } from "./settings";
import { D1Store } from "./store/d1";
import { FSBlobs } from "./store/fs";
import { SQLiteStore } from "./store/sqlite";
import type { Store } from "./store/store";
import { sessionCookieFrom } from "./testing/fake_issuer";
import { APP, buildEnv, FakeContext, FakeD1 } from "./testing/fakes";
import worker from "./worker";

const directory = mkdtempSync(join(tmpdir(), "artifacts-cli-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
let made = 0;

/** A fresh database and file store per test, which the commands open from STORE_URL and BLOBS_URL. */
function install() {
  const root = join(directory, String(++made));
  const environment = { STORE_URL: `sqlite://${root}/artifacts.db`, BLOBS_URL: `file://${root}/blobs` };
  const run = async (args: string[], overrides: Record<string, string | undefined> = environment, remote: Remote = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCLI(args, Settings.load(overrides), { out: (line) => out.push(line), err: (line) => err.push(line) }, remote);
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
  return { root, environment, run, inspect };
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

const PASSWORD = "seven lanterns over the harbor";
/** set-password reads stdin, which a test pipes in. */
const piped = (text: string): Remote => ({ stdin: async () => text });
const sessionsOf = async (store: Store, email: string) =>
  (await store.query<{ count: number }>("SELECT COUNT(*) AS count FROM sessions s JOIN principals p ON p.id = s.principal_id WHERE p.email = ?", [email]))[0].count;

describe("set-password", () => {
  test("sets the password piped in, less one line ending, for a person it creates, and ends their sessions", async () => {
    const { run, inspect } = install();
    await run(["migrate"]);
    expect(await run(["set-password", "--email", "Ops@Example.com"], undefined, piped(`${PASSWORD}\n`))).toMatchObject({
      code: 0,
      out: [],
      err: "Set the password for ops@example.com."
    });
    await inspect(async (store) => {
      const stored = await storedPassword(store, "ops@example.com");
      expect(await BUN_PASSWORDS.verify(PASSWORD, stored!.hash)).toBe(true);
      expect(await BUN_PASSWORDS.verify(`${PASSWORD}\n`, stored!.hash)).toBe(false);
      await createSession(store, stored!.principal.id, new Date(), 1);
      expect(await sessionsOf(store, "ops@example.com")).toBe(1);
    });
    expect((await run(["set-password", "--email", "ops@example.com"], undefined, piped("a heron waits by the cold river"))).code).toBe(0);
    await inspect(async (store) => {
      expect(await sessionsOf(store, "ops@example.com")).toBe(0);
      expect(await BUN_PASSWORDS.verify(PASSWORD, (await storedPassword(store, "ops@example.com"))!.hash)).toBe(false);
      expect(await store.query("SELECT action, actor_id FROM events WHERE action = 'password.set'")).toEqual([
        { action: "password.set", actor_id: "svc_system" },
        { action: "password.set", actor_id: "svc_system" }
      ]);
    });
  });

  test("with nothing piped, makes a password and prints it alone, once", async () => {
    const { run, inspect } = install();
    await run(["migrate"]);
    const made = await run(["set-password", "--email", "ops@example.com"], undefined, piped(""));
    expect(made.code).toBe(0);
    expect(made.out).toHaveLength(1);
    expect(made.out[0]).toMatch(/^[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/);
    expect(made.err).toBe("A password for ops@example.com, who now signs in with it. It is shown once:");
    await inspect(async (store) => expect(await BUN_PASSWORDS.verify(made.out[0], (await storedPassword(store, "ops@example.com"))!.hash)).toBe(true));
  });

  test("refuses a password the rules refuse, an address that could never sign in, and a database without migration 0039", async () => {
    const { root, environment, run, inspect } = install();
    await run(["migrate"]);
    expect(await run(["set-password", "--email", "ops@example.com"], undefined, piped("hunter2"))).toMatchObject({
      code: 1,
      err: "set-password: Use at least 15 characters: a few unrelated words make a good password"
    });
    expect(await run(["set-password", "--email", "ops@example.org"], { ...environment, AUTH_ALLOWED_DOMAINS: "example.com" }, piped(PASSWORD))).toMatchObject({
      code: 1,
      err: "set-password: ops@example.org is not at a domain AUTH_ALLOWED_DOMAINS lets sign in (example.com)"
    });
    expect((await run(["set-password"], undefined, piped(PASSWORD))).code).toBe(2);
    await inspect(async (store) => expect(await store.query("SELECT * FROM passwords")).toEqual([]));

    const older = install();
    mkdirSync(older.root, { recursive: true });
    await older.inspect((store) => migrate(store, "0039"));
    expect(await older.run(["set-password", "--email", "ops@example.com"], undefined, piped(PASSWORD))).toMatchObject({
      code: 1,
      err: "set-password: the database lacks migrations/0039_passwords.sql; run `bun src/cli.ts migrate` first"
    });
    expect(root).not.toBe(older.root);
  });

  test("says that nobody signs in with it while another provider is set", async () => {
    const { environment, run } = install();
    await run(["migrate"]);
    expect((await run(["set-password", "--email", "ops@example.com"], { ...environment, AUTH_PROVIDER: "github" }, piped(PASSWORD))).err).toBe(
      'Set the password for ops@example.com.\nAUTH_PROVIDER is "github": nobody signs in with a password until it is password, or unset.'
    );
    expect((await run(["set-password", "--email", "ops@example.com"], { ...environment, AUTH_PROVIDER: "password" }, piped(PASSWORD))).err).toBe("Set the password for ops@example.com.");
  });

  test("--sql prints, with no STORE_URL, the SQL that sets the password on a Worker's D1 database, for anyone", async () => {
    const { run } = install();
    const printed = await run(["set-password", "--email", "ops@example.com", "--sql"], {}, piped(PASSWORD));
    expect(printed.code).toBe(0);
    expect(printed.err).toBe("Run the SQL below on the Worker's database, as `bunx wrangler d1 execute DB --remote --file <file>`, and ops@example.com signs in with it.");
    const [sql] = printed.out;
    expect(sql).not.toContain(PASSWORD);
    const made = await run(["set-password", "--email", "lee@example.com", "--sql"], {}, piped(""));
    expect(made.err).toStartWith("A password for lee@example.com, shown once:\n");

    // A database where ops@example.com signed in before and has a session, and one where nobody has.
    const before = new FakeD1();
    const now = new Date().toISOString();
    const known = await recordSignIn(new D1Store(before), "ops@example.com", "Ops", "team", now);
    await createSession(new D1Store(before), known.id, new Date(), 1);
    const fresh = new FakeD1();
    for (const d1 of [before, fresh]) {
      d1.db.run(sql);
      d1.db.run(made.out[0]);
      const env = buildEnv({ STORE: new D1Store(d1), AUTH_PROVIDER: undefined, AUTH_ISSUER: undefined, AUTH_CLIENT_ID: undefined, AUTH_CLIENT_SECRET: undefined });
      const signIn = (email: string, password: string) =>
        worker.fetch(
          new Request(`${APP}/auth/login`, { method: "POST", headers: { origin: APP, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ email, password }) }),
          env,
          new FakeContext()
        );
      expect(sessionCookieFrom(await signIn("ops@example.com", PASSWORD))).not.toBeNull();
      expect(sessionCookieFrom(await signIn("lee@example.com", made.err.split("\n")[1]))).not.toBeNull();
    }
    expect((await getUserByEmail(new D1Store(before), "ops@example.com"))!.id).toBe(known.id);
    expect(await sessionsOf(new D1Store(before), "ops@example.com")).toBe(1);

    // The event is the one the command line writes through a store, for the same person.
    const viaStore = new FakeD1();
    await recordSignIn(new D1Store(viaStore), "ops@example.com", "Ops", "team", now);
    await setPasswordAsOperator(new D1Store(viaStore), BUN_PASSWORDS, "ops@example.com", PASSWORD, now);
    const event = async (d1: FakeD1) => {
      const id = (await getUserByEmail(new D1Store(d1), "ops@example.com"))!.id;
      const row = await new D1Store(d1).first<Record<string, unknown>>(
        "SELECT action, actor_id, on_behalf_of, artifact_id, detail, organization_id, project_id, result, deny_reason, key_id, actor_kind, sponsor_id, client_name, ip, user_agent, request_id, target_principal_id FROM events WHERE action = 'password.set' AND detail LIKE ?",
        [`%${id}%`]
      );
      return JSON.stringify(row).replaceAll(id, "<person>");
    };
    expect(await event(before)).toBe(await event(viaStore));
    expect(await event(before)).toContain('"target_principal_id":"<person>"');
  });
});
