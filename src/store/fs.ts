import { mkdir, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { BlobObject, Blobs, ByteRange } from "./blobs";

const PAGE = 1000;
// WHY: one key can name a file where another names a directory (`docs` and `docs/index.html`), which a
// directory tree cannot hold as given. Every file name ends in this mark and no directory name can, since
// names escape it.
const FILE_MARK = "%";

const encodeName = (segment: string) => segment.replaceAll("%", "%25");
const decodeName = (name: string) => name.replaceAll("%25", "%");

/**
 * A case-sensitive directory on this machine: storage for a single container with a volume, and for
 * tests. Keys differing only by case must remain distinct; a case-insensitive filesystem loses data.
 */
export class FSBlobs implements Blobs {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  async put(key: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    const path = this.fileOf(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }

  async get(key: string, range?: ByteRange): Promise<BlobObject | null> {
    const whole = Bun.file(this.fileOf(key));
    if (!(await whole.exists())) return null;
    const file = range ? whole.slice(range.offset, range.offset + range.length) : whole;
    return { body: file.stream(), arrayBuffer: () => file.arrayBuffer() };
  }

  async delete(keys: string[]): Promise<void> {
    const paths = keys.map((key) => this.fileOf(key));
    await Promise.all(paths.map((path) => rm(path, { force: true })));
    // WHY: one at a time, so a parent that only the whole batch empties is still removed.
    for (const directory of new Set(paths.map((path) => dirname(path)))) await this.removeEmpty(directory);
  }

  async list(prefix: string, cursor?: string | null): Promise<{ keys: string[]; cursor: string | null }> {
    const keys: string[] = [];
    await this.collect("", prefix, cursor ?? "", keys);
    const page = keys.slice(0, PAGE);
    return { keys: page, cursor: keys.length > PAGE ? page[page.length - 1] : null };
  }

  /**
   * Adds the keys under the directory whose keys start with `base` that also start with `prefix` and sort
   * after `after`, in key order, until one more than a page is found. Directories that cannot hold such a
   * key are never read, so a page costs about its own size however much the store holds.
   */
  private async collect(base: string, prefix: string, after: string, keys: string[]): Promise<void> {
    const entries = await readdir(this.directoryOf(base), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const named = entries
      .flatMap((entry) => {
        if (entry.isDirectory()) return [{ key: `${base}${decodeName(entry.name)}/`, directory: true }];
        return entry.name.endsWith(FILE_MARK) ? [{ key: `${base}${decodeName(entry.name.slice(0, -FILE_MARK.length))}`, directory: false }] : [];
      })
      .sort((a, b) => (a.key < b.key ? -1 : 1));
    for (const { key, directory } of named) {
      if (keys.length > PAGE) return;
      if (!directory) {
        if (key.startsWith(prefix) && key > after) keys.push(key);
      } else if ((key.startsWith(prefix) || prefix.startsWith(key)) && (key > after || after.startsWith(key))) {
        await this.collect(key, prefix, after, keys);
      }
    }
  }

  private fileOf(key: string): string {
    return this.within(key, `${key.split("/").map(encodeName).join("/")}${FILE_MARK}`);
  }

  /** The directory holding the keys that start with `base`, which is empty or ends in a slash. */
  private directoryOf(base: string): string {
    return base === "" ? this.root : this.within(base, base.split("/").map(encodeName).join("/"));
  }

  private within(key: string, path: string): string {
    const absolute = resolve(this.root, path);
    if (!this.holds(absolute)) throw new Error(`blob key "${key}" is outside the storage directory`);
    return absolute;
  }

  private holds(path: string): boolean {
    const inside = relative(this.root, path);
    return inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
  }

  /** Removes the directories a deletion emptied, stopping at the first that still holds something. */
  private async removeEmpty(directory: string): Promise<void> {
    for (let current = directory; this.holds(current); current = dirname(current)) {
      try {
        await rmdir(current);
      } catch {
        return;
      }
    }
  }
}
