/** A stored file: its bytes as a stream, for a response, or all at once. */
export type BlobObject = { body: ReadableStream<Uint8Array>; arrayBuffer(): Promise<ArrayBuffer> };

/** `length` bytes of a file from `offset`. */
export type ByteRange = { offset: number; length: number };

/**
 * Where artifact files live: R2 on Cloudflare, a directory or an S3-compatible bucket anywhere else.
 * Keys are `artifacts/<id>/<upload>/<path>`, made only of characters publishing allows in a path.
 */
export interface Blobs {
  put(key: string, bytes: Uint8Array<ArrayBuffer>, contentType: string): Promise<void>;
  /** The file, or only `range` of it; null for a key that holds none. */
  get(key: string, range?: ByteRange): Promise<BlobObject | null>;
  /** Removes every key; one that is already gone is not an error. */
  delete(keys: string[]): Promise<void>;
  /** One page of the keys under `prefix`, in key order; `cursor` asks for the next page and is null after the last. */
  list(prefix: string, cursor?: string | null): Promise<{ keys: string[]; cursor: string | null }>;
}
