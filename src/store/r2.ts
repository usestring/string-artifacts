import type { R2Bucket } from "../cloudflare.types";
import type { BlobObject, Blobs, ByteRange } from "./blobs";

/** Cloudflare R2, through the Worker's binding. */
export class R2Blobs implements Blobs {
  constructor(private readonly bucket: R2Bucket) {}

  async put(key: string, bytes: Uint8Array<ArrayBuffer>, contentType: string): Promise<void> {
    await this.bucket.put(key, bytes, { httpMetadata: { contentType } });
  }

  get(key: string, range?: ByteRange): Promise<BlobObject | null> {
    return range ? this.bucket.get(key, { range }) : this.bucket.get(key);
  }

  async delete(keys: string[]): Promise<void> {
    if (keys.length > 0) await this.bucket.delete(keys);
  }

  async list(prefix: string, cursor?: string | null): Promise<{ keys: string[]; cursor: string | null }> {
    const page = await this.bucket.list({ prefix, cursor: cursor ?? undefined, limit: 1000 });
    return { keys: page.objects.map((object) => object.key), cursor: page.truncated ? (page.cursor ?? null) : null };
  }
}
