import type { Blobs } from "./store/blobs";
import { redacted } from "./store/open";
import { S3Error } from "./store/s3";
import type { Store } from "./store/store";

const TIMEOUT_MS = 30_000;

export type CheckedStores = { store: Store; blobs: Blobs; storeURL: string; blobsURL: string };

async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: Timer | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1000} seconds`)), ms)));
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The setting a file store's failure points at: an S3 key the store says is wrong, or else BLOBS_URL. */
function blobsFailure(blobsURL: string, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  const code = error instanceof S3Error ? error.code : "";
  if (code === "InvalidAccessKeyId") return `S3_ACCESS_KEY_ID is not a key the store at BLOBS_URL ${blobsURL} knows: ${reason}`;
  if (code === "SignatureDoesNotMatch") return `S3_SECRET_ACCESS_KEY is not the secret for S3_ACCESS_KEY_ID at BLOBS_URL ${blobsURL}: ${reason}`;
  if (code === "NoSuchBucket") return `BLOBS_URL ${blobsURL} names a bucket that does not exist, which migrate creates: ${reason}`;
  return `BLOBS_URL ${blobsURL} cannot be used: ${reason}`;
}

/**
 * Names the records and the files in use, connects to the database, and writes, reads, lists and deletes one test
 * file, throwing an error that names the setting to fix. Each request gets `timeoutMs`. `check` runs it, and so
 * does the server before it listens.
 */
export async function checkStores({ store, blobs, storeURL, blobsURL }: CheckedStores, say: (line: string) => void, timeoutMs = TIMEOUT_MS): Promise<void> {
  try {
    await within(store.first("SELECT 1 AS ok"), timeoutMs);
  } catch (error) {
    throw new Error(`STORE_URL ${redacted(storeURL)} cannot be reached: ${error instanceof Error ? error.message : String(error)}`);
  }
  say(`records at ${redacted(storeURL)}: connected`);

  // WHY: under artifacts/, where keys and bucket policies scoped to the artifacts reach; artifact ids start with art_.
  const key = `artifacts/check-${crypto.randomUUID()}/check.txt`;
  const written = `check ${key}`;
  let stored = false;
  try {
    await within(blobs.put(key, new TextEncoder().encode(written), "text/plain"), timeoutMs);
    stored = true;
    const read = await within(blobs.get(key), timeoutMs);
    if (!read || new TextDecoder().decode(await within(read.arrayBuffer(), timeoutMs)) !== written) throw new Error("the test file did not read back as written");
    if (!(await within(blobs.list(key), timeoutMs)).keys.includes(key)) throw new Error("the test file is missing from the list of files");
    await within(blobs.delete([key]), timeoutMs);
    stored = false;
    if (await within(blobs.get(key), timeoutMs)) throw new Error("the test file is still there after deleting it");
  } catch (error) {
    if (stored) await within(blobs.delete([key]), timeoutMs).catch(() => {});
    throw new Error(blobsFailure(blobsURL, error));
  }
  say(`files at ${blobsURL}: wrote, read and deleted a test file`);
}
