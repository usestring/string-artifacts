import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkStores, type CheckedStores } from "./check";
import { FSBlobs } from "./store/fs";
import { openBlobs, openStore } from "./store/open";
import { SQLiteStore } from "./store/sqlite";
import type { Store } from "./store/store";
import { blobKeys, buildEnv, fakeS3 } from "./testing/fakes";

const directory = mkdtempSync(join(tmpdir(), "artifacts-check-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

async function failure(stores: Partial<CheckedStores>, timeoutMs?: number): Promise<string> {
  const store = stores.store ?? SQLiteStore.open(":memory:");
  const checked = { store, blobs: new FSBlobs(mkdtempSync(join(directory, "blobs-"))), storeURL: "sqlite::memory:", blobsURL: "file:///data/blobs", ...stores };
  try {
    await checkStores(checked, () => {}, timeoutMs);
  } catch (error) {
    return (error as Error).message;
  } finally {
    await (store as Store & { close?(): Promise<void> }).close?.();
  }
  throw new Error("the check passed");
}

const refusingS3 = (status: number, code: string) => fakeS3(() => new Response(`<Error><Code>${code}</Code></Error>`, { status })).blobs;

describe("checking the stores", () => {
  test("names both, writes, reads and deletes a test file, and leaves nothing behind", async () => {
    const env = buildEnv();
    const lines: string[] = [];
    await checkStores({ store: env.STORE, blobs: env.FILES, storeURL: "postgres://artifacts:hunter2@db:5432/artifacts", blobsURL: "s3://artifacts?endpoint=http://s3:9000" }, (line) => lines.push(line));
    expect(lines).toEqual(["records at postgres://artifacts@db:5432/artifacts: connected", "files at s3://artifacts?endpoint=http://s3:9000: wrote, read and deleted a test file"]);
    expect(await blobKeys(env.FILES)).toEqual([]);
  });

  test("names STORE_URL, without its password, for a database it cannot reach", async () => {
    const storeURL = "postgres://artifacts:hunter2@127.0.0.1:1/artifacts";
    const message = await failure({ store: openStore(storeURL), storeURL });
    expect(message).toStartWith("STORE_URL postgres://artifacts@127.0.0.1:1/artifacts cannot be reached: ");
    expect(message).not.toContain("hunter2");
  });

  test("names STORE_URL for a database that never answers", async () => {
    const silent = { first: () => new Promise(() => {}) } as unknown as Store;
    expect(await failure({ store: silent, storeURL: "postgres://db.example.com/artifacts" }, 50)).toBe("STORE_URL postgres://db.example.com/artifacts cannot be reached: no answer in 0.05 seconds");
  });

  test("names BLOBS_URL for a missing bucket or a store it cannot reach, and the S3 key the store refuses", async () => {
    const blobsURL = "s3://artifacts?endpoint=http://s3:9000";
    expect(await failure({ blobs: refusingS3(404, "NoSuchBucket"), blobsURL })).toBe(
      `BLOBS_URL ${blobsURL} names a bucket that does not exist, which migrate creates: storage could not store (HTTP 404 NoSuchBucket)`
    );
    expect(await failure({ blobs: refusingS3(403, "InvalidAccessKeyId"), blobsURL })).toStartWith(`S3_ACCESS_KEY_ID is not a key the store at BLOBS_URL ${blobsURL} knows: `);
    expect(await failure({ blobs: refusingS3(403, "SignatureDoesNotMatch"), blobsURL })).toStartWith(`S3_SECRET_ACCESS_KEY is not the secret for S3_ACCESS_KEY_ID at BLOBS_URL ${blobsURL}: `);
    const unreachable = "s3://artifacts?endpoint=http://127.0.0.1:1";
    expect(await failure({ blobs: openBlobs(unreachable, { accessKeyID: "AKIDEXAMPLE", secretAccessKey: "secret" }), blobsURL: unreachable })).toStartWith(`BLOBS_URL ${unreachable} cannot be used: `);
  });

  test("names BLOBS_URL for a file store that loses what it was given, and deletes the test file", async () => {
    class Forgetful extends FSBlobs {
      override async get() {
        return null;
      }
    }
    const blobs = new Forgetful(mkdtempSync(join(directory, "forgetful-")));
    expect(await failure({ blobs })).toBe("BLOBS_URL file:///data/blobs cannot be used: the test file did not read back as written");
    expect(await blobKeys(blobs)).toEqual([]);
  });
});
