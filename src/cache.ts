import type { FileEntry } from "./artifacts";
import type { Cache } from "./cloudflare.types";

/** A version's files and where their bytes are stored, which its publish writes once and nothing changes. */
export type Manifest = { files: FileEntry[]; blobPrefix: string };

/**
 * What the content host keeps of what never changes: each version's manifest, by `<artifact id>@<version>`, and
 * file bytes by their storage key, which a publish writes once under an upload prefix of its own. It holds no
 * access decision: a manifest only lets the access query skip the file list, and bytes are read once the request
 * is authorized, so it never delays a revoke.
 */
export interface ContentCache {
  manifest(key: string): Promise<Manifest | null>;
  keepManifest(key: string, manifest: Manifest): Promise<void>;
  file(key: string): Promise<Uint8Array<ArrayBuffer> | null>;
  keepFile(key: string, bytes: Uint8Array<ArrayBuffer>): Promise<void>;
}

/**
 * File bytes in a cache every isolate or replica shares, behind each one's memory. Manifests stay in memory: a
 * shared one would cost a lookup before the access query to save the file list that query reads anyway.
 */
export type SharedFiles = Pick<ContentCache, "file" | "keepFile">;

export const CACHE_DRIVERS = ["none", "memory", "redis"] as const;
export type CacheDriver = (typeof CACHE_DRIVERS)[number];

/** A file larger than this streams from storage on every request instead of being kept. */
export const MAX_CACHED_FILE_BYTES = 4 * 1024 * 1024;

/** How long every cache keeps an entry, so a purged file's cached copy, which nothing serves, is gone within a day. */
export const CACHE_SECONDS = 24 * 3600;

export const manifestKey = (artifactID: string, version: number) => `${artifactID}@${version}`;

export function cacheDriver(value: string | undefined): CacheDriver {
  const driver = value?.trim() || "memory";
  if (!(CACHE_DRIVERS as readonly string[]).includes(driver)) throw new Error(`CACHE_DRIVER is "${driver}"; use none, memory or redis`);
  return driver as CacheDriver;
}

export const NO_CACHE: ContentCache = {
  manifest: async () => null,
  keepManifest: async () => {},
  file: async () => null,
  keepFile: async () => {}
};

type Entry = { value: Manifest | Uint8Array<ArrayBuffer>; bytes: number; expires: number };

/** Holds up to `maxBytes` for CACHE_SECONDS at most, letting go of what was used longest ago first. */
export class MemoryCache implements ContentCache {
  private readonly entries = new Map<string, Entry>();
  private size = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly now: () => number = Date.now
  ) {}

  async manifest(key: string): Promise<Manifest | null> {
    return (this.take(`m:${key}`) as Manifest | undefined) ?? null;
  }

  async keepManifest(key: string, manifest: Manifest): Promise<void> {
    this.keep(`m:${key}`, manifest, JSON.stringify(manifest).length);
  }

  async file(key: string): Promise<Uint8Array<ArrayBuffer> | null> {
    return (this.take(`f:${key}`) as Uint8Array<ArrayBuffer> | undefined) ?? null;
  }

  async keepFile(key: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    this.keep(`f:${key}`, bytes, bytes.byteLength);
  }

  private take(key: string): Entry["value"] | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.drop(key);
    if (entry.expires <= this.now()) return undefined;
    // WHY: a Map iterates in insertion order, so putting back what was just used keeps the oldest first.
    this.entries.set(key, entry);
    this.size += entry.bytes;
    return entry.value;
  }

  private keep(key: string, value: Entry["value"], bytes: number): void {
    // WHY: one entry may take an eighth at most, so a few large files cannot push out everything else.
    if (bytes > this.maxBytes / 8) return;
    this.drop(key);
    this.entries.set(key, { value, bytes, expires: this.now() + CACHE_SECONDS * 1000 });
    this.size += bytes;
    for (const oldest of this.entries.keys()) {
      if (this.size <= this.maxBytes) break;
      this.drop(oldest);
    }
  }

  private drop(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.size -= entry.bytes;
  }
}

/** Memory first; for a file, then the shared tier, whose hit memory keeps too. Keeping a file fills both. */
export class TieredCache implements ContentCache {
  constructor(
    private readonly memory: MemoryCache,
    private readonly shared: SharedFiles
  ) {}

  manifest(key: string): Promise<Manifest | null> {
    return this.memory.manifest(key);
  }

  keepManifest(key: string, manifest: Manifest): Promise<void> {
    return this.memory.keepManifest(key, manifest);
  }

  async file(key: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const kept = await this.memory.file(key);
    if (kept) return kept;
    const found = await this.shared.file(key);
    if (found) await this.memory.keepFile(key, found);
    return found;
  }

  async keepFile(key: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    await Promise.all([this.memory.keepFile(key, bytes), this.shared.keepFile(key, bytes)]);
  }
}

/** The cache CACHE_DRIVER names: none, or `bytes` of memory, in front of a shared tier where the runtime has one. */
export function openCache(driver: CacheDriver, bytes: number, shared: SharedFiles | null): ContentCache {
  if (driver === "none") return NO_CACHE;
  const memory = new MemoryCache(bytes);
  return shared ? new TieredCache(memory, shared) : memory;
}

/**
 * Files in the Cache API's cache in this Cloudflare data center, which every isolate here shares, so a page loaded
 * once stays warm for the next viewer nearby. Its keys are URLs on the content host that the Worker never serves.
 */
export class EdgeCache implements SharedFiles {
  // WHY: opened for each call, since an object one request made may not do I/O for another in a Worker.
  constructor(
    private readonly open: () => Promise<Cache>,
    private readonly origin: string
  ) {}

  async file(key: string): Promise<Uint8Array<ArrayBuffer> | null> {
    try {
      const found = await (await this.open()).match(this.request(key));
      return found ? new Uint8Array(await found.arrayBuffer()) : null;
    } catch (error) {
      cacheError("read", error);
      return null;
    }
  }

  async keepFile(key: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    try {
      const cache = await this.open();
      await cache.put(this.request(key), new Response(bytes, { headers: { "cache-control": `public, max-age=${CACHE_SECONDS}` } }));
    } catch (error) {
      cacheError("write", error);
    }
  }

  private request(key: string): Request {
    return new Request(`${this.origin}/__cache/${encodeURI(key)}`);
  }
}

/** A cache failure only costs the read it would have saved, so it is logged and the request goes on. */
export function cacheError(action: "read" | "write", error: unknown): void {
  console.error(JSON.stringify({ message: `cache ${action} failed`, error: error instanceof Error ? error.message : String(error) }));
}
