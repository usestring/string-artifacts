import { base64Encode } from "../crypto_helpers";
import type { BlobObject, Blobs, ByteRange } from "./blobs";
import { canonicalQuery, sha256, sign, uriEncode, type Credentials } from "./sigv4";

export type S3Options = {
  /** Such as https://s3.us-east-1.amazonaws.com, https://<account>.r2.cloudflarestorage.com, https://storage.googleapis.com or http://minio:9000. */
  endpoint: string;
  /** auto for R2 and GCS; the bucket's region for AWS; us-east-1 for most self-hosted stores. */
  region: string;
  bucket: string;
  /** Prepended to every key, so several installs can share a bucket; empty for the bucket's root. */
  prefix?: string;
  /** endpoint/bucket/key, which MinIO and most self-hosted stores need, rather than bucket.endpoint/key. */
  pathStyle: boolean;
  credentials: Credentials;
  fetch?: typeof fetch;
};

const PAGE = 1000;
/** Where Supabase Storage serves S3, on a project's own host, a custom domain or a self-hosted gateway. */
const SUPABASE_STORAGE = /\/storage\/v1\/s3\/?$/;
const PARALLEL_DELETES = 8;
/** What a store without bulk delete (GCS among them), or one that wants an MD5 WebCrypto cannot make, answers DeleteObjects with. */
const NO_BULK_DELETE = new Set(["NotImplemented", "MethodNotAllowed", "MissingContentMD5", "InvalidDigest", "InvalidArgument", "InvalidRequest"]);

function xmlText(value: string): string {
  return value.replace(/&(lt|gt|quot|apos|amp|#x[0-9a-f]+|#\d+);/gi, (_, entity: string) => {
    const named: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
    if (entity.toLowerCase() in named) return named[entity.toLowerCase()];
    return String.fromCodePoint(entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10));
  });
}

function xmlEscape(value: string): string {
  return value.replace(/[<>&'"]/g, (char) => `&#${char.charCodeAt(0)};`);
}

/**
 * A refusal from the store, with the S3 error code it gave, such as NoSuchBucket or SignatureDoesNotMatch, and for a
 * file too large the most bytes it takes, when it says (MaxSizeAllowed).
 */
export class S3Error extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly maxBytes: number | null = null
  ) {
    super(message);
  }
}

/** Any S3-compatible bucket, over HTTP with Signature Version 4: AWS S3, R2, GCS, MinIO, Ceph, Backblaze B2. */
export class S3Blobs implements Blobs {
  // WHY: a store without bulk delete refuses it every time, so its first refusal switches to single deletes.
  private bulkDelete = true;
  private readonly prefix: string;
  private readonly supabase: boolean;

  constructor(private readonly options: S3Options) {
    this.prefix = options.prefix ?? "";
    this.supabase = SUPABASE_STORAGE.test(new URL(options.endpoint).pathname);
  }

  /**
   * The object's key in the bucket. Supabase Storage refuses "~" in a key (VALID_OBJECT_KEY in supabase/storage), which
   * a file path may hold, and takes "!", which no key here holds (file paths are letters, digits and . _ - @ + ~, ids
   * base64url), so on Supabase one stands for the other, both ways.
   */
  private objectKey(key: string): string {
    return this.supabase ? (this.prefix + key).replaceAll("~", "!") : this.prefix + key;
  }

  /** A key as listed, back in the form it was stored under, without the prefix. */
  private keyOf(objectKey: string): string {
    return (this.supabase ? objectKey.replaceAll("!", "~") : objectKey).slice(this.prefix.length);
  }

  async put(key: string, bytes: Uint8Array<ArrayBuffer>, contentType: string): Promise<void> {
    await this.expect("store", await this.send("PUT", this.objectKey(key), {}, { "content-type": contentType }, bytes), [200]);
  }

  async get(key: string, range?: ByteRange): Promise<BlobObject | null> {
    const headers: Record<string, string> = range ? { range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : {};
    const response = await this.send("GET", this.objectKey(key), {}, headers);
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (response.status !== 200 && response.status !== 206) await this.expect("read", response, [200, 206]);
    if (!response.body) throw new Error("storage returned no body");
    return { body: response.body, arrayBuffer: () => response.arrayBuffer() };
  }

  async delete(keys: string[]): Promise<void> {
    for (let start = 0; start < keys.length; start += PAGE) {
      const page = keys.slice(start, start + PAGE).map((key) => this.objectKey(key));
      if (this.bulkDelete && (await this.deleteInBulk(page))) continue;
      for (let at = 0; at < page.length; at += PARALLEL_DELETES) {
        await Promise.all(
          page.slice(at, at + PARALLEL_DELETES).map(async (key) => this.expect("delete", await this.send("DELETE", key), [200, 204, 404]))
        );
      }
    }
  }

  async list(prefix: string, cursor?: string | null): Promise<{ keys: string[]; cursor: string | null }> {
    const response = await this.send("GET", "", {
      prefix: this.objectKey(prefix),
      "max-keys": String(PAGE),
      ...(cursor ? { marker: this.objectKey(cursor) } : {})
    });
    const body = await this.expect("list", response, [200]);
    const keys = [...body.matchAll(/<Contents>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<\/Contents>/g)].map((match) => this.keyOf(xmlText(match[1])));
    const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(body);
    return { keys, cursor: truncated && keys.length ? keys[keys.length - 1] : null };
  }

  /** Creates the bucket unless it exists, for an install that brings up its own store. */
  async ensureBucket(): Promise<"exists" | "created"> {
    const head = await this.send("HEAD", "");
    if (head.status === 200) return "exists";
    if (head.status !== 404) throw new Error(`storage could not check bucket ${this.options.bucket} (HTTP ${head.status})`);
    // WHY: AWS creates a bucket outside us-east-1 only when the request names its region.
    const located = this.options.region !== "us-east-1" && this.options.region !== "auto";
    const body = located
      ? new TextEncoder().encode(`<CreateBucketConfiguration><LocationConstraint>${xmlEscape(this.options.region)}</LocationConstraint></CreateBucketConfiguration>`)
      : undefined;
    const created = await this.send("PUT", "", {}, {}, body);
    await this.expect("create the bucket", created, [200, 409]);
    // WHY: a 409 after the 404 is another migrate creating it first.
    return created.status === 200 ? "created" : "exists";
  }

  /** DeleteObjects for up to 1,000 keys; false when it was refused, which for a store without bulk delete is for good. */
  private async deleteInBulk(keys: string[]): Promise<boolean> {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${keys.map((key) => `<Object><Key>${xmlEscape(key)}</Key></Object>`).join("")}</Delete>`;
    const body = new TextEncoder().encode(xml);
    const response = await this.send("POST", "", { delete: "" }, {
      "content-type": "application/xml",
      "x-amz-checksum-sha256": base64Encode(new Uint8Array(await sha256(body))),
      "x-amz-sdk-checksum-algorithm": "SHA256"
    }, body);
    if (response.status === 400 || response.status === 405 || response.status === 501) {
      const code = (await response.text()).match(/<Code>([\s\S]*?)<\/Code>/)?.[1] ?? "";
      if (response.status !== 400 || NO_BULK_DELETE.has(code)) this.bulkDelete = false;
      return false;
    }
    const result = await this.expect("delete", response, [200]);
    const failed = [...result.matchAll(/<Error>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<Code>([\s\S]*?)<\/Code>/g)];
    if (failed.length) throw new Error(`storage refused to delete ${failed.length} of ${keys.length} files, first ${xmlText(failed[0][1])}: ${failed[0][2]}`);
    return true;
  }

  private async send(method: string, key: string, query: Record<string, string> = {}, headers: Record<string, string> = {}, body?: Uint8Array<ArrayBuffer>): Promise<Response> {
    const endpoint = new URL(this.options.endpoint);
    const bucket = uriEncode(this.options.bucket);
    const path = `${endpoint.pathname.replace(/\/+$/, "")}${this.options.pathStyle ? `/${bucket}` : ""}/${uriEncode(key, true)}`;
    const url = new URL(`${endpoint.protocol}//${this.options.pathStyle ? "" : `${bucket}.`}${endpoint.host}${path}`);
    url.search = canonicalQuery(query);
    const signed = await sign({ method, url, headers, body }, this.options.credentials, this.options.region);
    return (this.options.fetch ?? fetch)(url, { method, headers: signed, body });
  }

  /** The response's body as text, or an error naming the operation and the store's code, never a credential. */
  private async expect(operation: string, response: Response, statuses: number[]): Promise<string> {
    const body = await response.text();
    if (statuses.includes(response.status)) return body;
    const code = xmlText(body.match(/<Code>([\s\S]*?)<\/Code>/)?.[1] ?? response.statusText);
    const most = body.match(/<MaxSizeAllowed>\s*(\d+)\s*<\/MaxSizeAllowed>/)?.[1];
    throw new S3Error(`storage could not ${operation} (HTTP ${response.status} ${code})`, response.status, code, most === undefined ? null : Number(most));
  }
}
