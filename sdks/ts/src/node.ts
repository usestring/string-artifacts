import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";

import { BadRequestError, TooLargeError } from "./errors.js";
import { DEFAULT_LIMITS, ENTRY_FILE, uploadFile, type Limits } from "./files.js";
import type { UploadFile } from "./types.gen.js";

/**
 * Every regular file under `directory` with its path relative to it, so a page's relative links keep working. Dot
 * files and dot directories (.git, .DS_Store) and links are left out, and reading stops at the first limit passed.
 */
export async function filesFromDirectory(directory: string, limits: Limits = DEFAULT_LIMITS): Promise<UploadFile[]> {
  const files: UploadFile[] = [];
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.length >= limits.files) throw new TooLargeError(`${directory} holds more than ${limits.files} files, the most one artifact can`, 0);
      total += (await stat(path)).size;
      if (total > limits.bytes) throw new TooLargeError(`${directory} holds more than ${limits.bytes} bytes, the most one artifact can`, 0);
      files.push(uploadFile(relative(directory, path).split(sep).join("/"), new Uint8Array(await readFile(path))));
    }
  };
  await walk(directory);
  if (!files.some((file) => file.path === ENTRY_FILE)) throw new BadRequestError(`${directory} has no ${ENTRY_FILE} at its top; that is the page people open`, 0);
  return files;
}

/** What publishing `path` sends: a directory's files, or one .html file as index.html. */
export async function filesFromPath(path: string, limits: Limits = DEFAULT_LIMITS): Promise<UploadFile[]> {
  const info = await stat(path);
  if (info.isDirectory()) return filesFromDirectory(path, limits);
  const extension = extname(path).toLowerCase();
  if (extension !== ".html" && extension !== ".htm") throw new BadRequestError(`Cannot publish ${path}: name an .html file or a directory with ${ENTRY_FILE} at its top`, 0);
  if (info.size > limits.bytes) throw new TooLargeError(`${path} is ${info.size} bytes; an artifact holds at most ${limits.bytes}`, 0);
  return [uploadFile(ENTRY_FILE, new Uint8Array(await readFile(path)))];
}
