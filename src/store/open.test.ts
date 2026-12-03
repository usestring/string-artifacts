import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FSBlobs } from "./fs";
import { openBlobs, openStore, redacted } from "./open";
import { PostgresStore } from "./postgres";
import { S3Blobs } from "./s3";
import { SQLiteStore } from "./sqlite";

const directory = mkdtempSync(join(tmpdir(), "artifacts-open-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const CREDENTIALS = { accessKeyID: "AKIDEXAMPLE", secretAccessKey: "secret" };
const optionsOf = (blobs: unknown) => (blobs as { options: Record<string, unknown> }).options;

describe("STORE_URL", () => {
  test("opens a SQLite file, making its directory, or one in memory", async () => {
    const absolute = openStore(`sqlite://${directory}/data/artifacts.db`);
    expect(absolute).toBeInstanceOf(SQLiteStore);
    expect(existsSync(join(directory, "data", "artifacts.db"))).toBe(true);
    await absolute.close();
    const memory = openStore("sqlite::memory:");
    expect(await memory.first<{ ok: number }>("SELECT 1 AS ok")).toEqual({ ok: 1 });
    await memory.close();
  });

  test("opens Postgres, in the schema ?schema= names, without connecting yet", async () => {
    const store = openStore("postgres://artifacts:secret@db.invalid:5432/artifacts?schema=artifacts&sslmode=require");
    expect(store).toBeInstanceOf(PostgresStore);
    await store.close();
    expect(() => openStore("postgres://db.invalid/artifacts?schema=a;b")).toThrow("schema must be letters, digits and _");
  });

  test("refuses a Supabase database in the schema its Data API serves, or through the pooler that loses the schema", async () => {
    const pooler = "postgres://postgres.abcdefghijklmnopqrst:secret@aws-0-eu-west-1.pooler.supabase.com";
    for (const url of [`${pooler}:5432/postgres`, `${pooler}:5432/postgres?schema=public`, "postgres://postgres:secret@db.abcdefghijklmnopqrst.supabase.co:5432/postgres"]) {
      expect(() => openStore(url)).toThrow("STORE_URL is a Supabase database, whose Data API serves the public schema to anyone with the project's publishable key; add ?schema=artifacts");
    }
    expect(() => openStore(`${pooler}:6543/postgres?schema=artifacts`)).toThrow("use the session pooler on port 5432");
    const session = openStore(`${pooler}:5432/postgres?schema=artifacts`);
    expect(session).toBeInstanceOf(PostgresStore);
    await session.close();
  });

  test("refuses another scheme, keeping the password out of the message", () => {
    expect(() => openStore("mysql://root:hunter2@db/artifacts")).toThrow('STORE_URL must start with sqlite: or postgres://; it is "mysql://root@db/artifacts"');
    expect(redacted("postgres://artifacts:hunter2@db:5432/artifacts")).toBe("postgres://artifacts@db:5432/artifacts");
    expect(redacted("postgres://artifacts:hunt/er2@db:5432/artifacts")).toBe("postgres://artifacts@db:5432/artifacts");
  });
});

describe("BLOBS_URL", () => {
  test("opens a directory, making it, after checking that names differ by case and leaving no probe behind", () => {
    const blobs = openBlobs(`file://${directory}/blobs`, null);
    expect(blobs).toBeInstanceOf(FSBlobs);
    expect(readdirSync(join(directory, "blobs"))).toEqual([]);
  });

  test("opens an S3 bucket: AWS by bucket host without an endpoint, any other endpoint by path", () => {
    const aws = openBlobs("s3://artifacts/install-1?region=eu-west-1", CREDENTIALS);
    expect(aws).toBeInstanceOf(S3Blobs);
    expect(optionsOf(aws)).toMatchObject({ endpoint: "https://s3.eu-west-1.amazonaws.com", region: "eu-west-1", bucket: "artifacts", prefix: "install-1/", pathStyle: false });
    const minio = openBlobs("s3://artifacts?endpoint=http://s3:9000", CREDENTIALS);
    expect(optionsOf(minio)).toMatchObject({ endpoint: "http://s3:9000", region: "us-east-1", prefix: "", pathStyle: true });
    const r2 = openBlobs("s3://artifacts?endpoint=https://account.r2.cloudflarestorage.com&region=auto&path_style=false", CREDENTIALS);
    expect(optionsOf(r2)).toMatchObject({ region: "auto", pathStyle: false });
  });

  test("wants the S3 keys from the settings, never the URL or its endpoint", () => {
    expect(() => openBlobs("s3://artifacts", null)).toThrow("S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are not set");
    expect(() => openBlobs("s3://AKID:secret@artifacts", CREDENTIALS)).toThrow("not in BLOBS_URL");
    for (const endpoint of ["http://AKID:secret@s3:9000", "http://AKID:sec/ret@s3:9000", "AKID:secret@s3:9000"]) {
      expect(() => openBlobs(`s3://artifacts?endpoint=${endpoint}`, CREDENTIALS)).toThrow(
        "BLOBS_URL's endpoint must be an http:// or https:// URL without keys; they go in S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY"
      );
    }
  });

  test("refuses another scheme without repeating the URL, whose keys would reach the logs", () => {
    expect(() => openBlobs("https://AKID:secret@artifacts.s3.amazonaws.com", CREDENTIALS)).toThrow(/^BLOBS_URL must start with file: or s3:\/\/$/);
  });
});
