import { ENTRY_FILE, type UploadFile } from "./artifacts";
import type { Config } from "./config";
import { badRequest, HTTPError, tooLarge } from "./errors";

type Limits = Config["limits"];

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const END_RECORD_SIZE = 22;
const MAX_COMMENT = 0xffff;
const STORED = 0;
const DEFLATED = 8;
const ENCRYPTED = 0x1;
const SYMLINK = 0o120000;
const FILE_TYPE = 0o170000;
/** What an archive made by a desktop or a browser holds beside the folder's files. */
const JUNK_SEGMENT = new Set(["__MACOSX"]);
const JUNK_NAME = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

type Entry = { path: string; method: number; crc: number; packed: number; size: number; offset: number };

const unreadable = (reason: string) => badRequest(`zip is not an archive this server can read: ${reason}`);

/**
 * The files of a zip archive, as a publish of the folder it was made from would send them: directories and what macOS
 * and Windows add are dropped, and when index.html sits inside one folder that folder becomes the top. Every entry's
 * declared size counts against `limits` before anything is inflated, and inflating stops at that size, so a small
 * archive cannot expand past what one version may hold.
 */
export async function unzipFiles(archive: Uint8Array<ArrayBuffer>, limits: Limits): Promise<UploadFile[]> {
  const entries = readDirectory(archive, limits).filter((entry) => !isJunk(entry.path));
  if (entries.length > limits.files) throw tooLarge(`At most ${limits.files} files per artifact; the zip holds ${entries.length}`);
  const declared = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (declared > limits.bytes) throw tooLarge(`An artifact can hold at most ${limits.bytes / 1024 / 1024} MB; the zip unpacks to more`);
  const root = rootOf(entries);
  const files: UploadFile[] = [];
  for (const entry of entries) {
    files.push({ path: entry.path.slice(root.length), bytes: await inflate(archive, entry) });
  }
  return files;
}

function readDirectory(archive: Uint8Array<ArrayBuffer>, limits: Limits): Entry[] {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const end = findEndOfDirectory(view);
  if (view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0) throw unreadable("it spans several disks");
  const count = view.getUint16(end + 10, true);
  const size = view.getUint32(end + 12, true);
  const start = view.getUint32(end + 16, true);
  if (count === 0xffff || size === 0xffffffff || start === 0xffffffff) throw unreadable("ZIP64 archives are not supported");
  if (start + size > end) throw unreadable("its directory lies outside it");
  // WHY: directories and dropped junk do not count against the file limit, but an archive of millions of them must not be walked.
  if (count > limits.files * 4) throw tooLarge(`At most ${limits.files} files per artifact; the zip lists ${count} entries`);
  const decoder = new TextDecoder();
  const entries: Entry[] = [];
  const seen = new Set<string>();
  let at = start;
  for (let index = 0; index < count; index++) {
    if (at + 46 > start + size || view.getUint32(at, true) !== DIRECTORY_ENTRY) throw unreadable("its directory is cut short");
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true);
    const packed = view.getUint32(at + 20, true);
    const unpacked = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const mode = view.getUint32(at + 38, true) >>> 16;
    const offset = view.getUint32(at + 42, true);
    const name = decoder.decode(archive.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;
    if (at > start + size) throw unreadable("its directory is cut short");
    assertInside(name);
    if (name.endsWith("/")) continue;
    if (flags & ENCRYPTED) throw badRequest(`zip: "${name}" is encrypted; send an archive without a password`);
    if ((mode & FILE_TYPE) === SYMLINK) throw badRequest(`zip: "${name}" is a symbolic link; send the file it points to instead`);
    if (method !== STORED && method !== DEFLATED) throw badRequest(`zip: "${name}" uses a compression method other than deflate`);
    if (packed === 0xffffffff || unpacked === 0xffffffff || offset === 0xffffffff) throw unreadable("ZIP64 archives are not supported");
    if (seen.has(name)) throw badRequest(`zip: "${name}" appears twice`);
    seen.add(name);
    entries.push({ path: name, method, crc, packed, size: unpacked, offset });
  }
  return entries;
}

function findEndOfDirectory(view: DataView): number {
  const last = view.byteLength - END_RECORD_SIZE;
  for (let at = last; at >= Math.max(0, last - MAX_COMMENT); at--) {
    if (view.getUint32(at, true) === END_OF_DIRECTORY) return at;
  }
  throw unreadable("no end of central directory record");
}

/** Refuses a name that would land outside the folder: absolute, a drive, a backslash, or a . or .. segment. */
function assertInside(name: string): void {
  const segments = name.replace(/\/$/, "").split("/");
  if (name.startsWith("/") || name.includes("\\") || /^[A-Za-z]:/.test(name) || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw badRequest(`zip: "${name}" points outside the archive's folder`);
  }
}

function isJunk(path: string): boolean {
  const segments = path.split("/");
  return segments.some((segment) => JUNK_SEGMENT.has(segment)) || JUNK_NAME.has(segments[segments.length - 1]!);
}

/** The folder that holds the shallowest index.html, "" for the top; every file must sit inside it. */
function rootOf(entries: Entry[]): string {
  const depth = (path: string) => path.split("/").length;
  const pages = entries.filter((entry) => entry.path === ENTRY_FILE || entry.path.endsWith(`/${ENTRY_FILE}`));
  if (pages.length === 0) return "";
  const shallowest = Math.min(...pages.map((page) => depth(page.path)));
  const tops = pages.filter((page) => depth(page.path) === shallowest);
  if (tops.length > 1) throw badRequest(`zip: ${tops.map((page) => page.path).join(" and ")} could each be the page; keep one ${ENTRY_FILE} at the top`);
  const root = tops[0]!.path.slice(0, -ENTRY_FILE.length);
  const outside = entries.find((entry) => !entry.path.startsWith(root));
  if (outside) throw badRequest(`zip: "${outside.path}" sits outside ${root}, the folder that holds ${ENTRY_FILE}`);
  return root;
}

async function inflate(archive: Uint8Array<ArrayBuffer>, entry: Entry): Promise<Uint8Array<ArrayBuffer>> {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  if (entry.offset + 30 > archive.byteLength || view.getUint32(entry.offset, true) !== LOCAL_HEADER) throw unreadable(`"${entry.path}" has no local header`);
  const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true);
  if (start + entry.packed > archive.byteLength) throw unreadable(`"${entry.path}" runs past the end of the archive`);
  const packed = archive.subarray(start, start + entry.packed);
  let bytes: Uint8Array<ArrayBuffer>;
  if (entry.method === STORED) {
    if (entry.packed !== entry.size) throw unreadable(`"${entry.path}" is stored with two different sizes`);
    bytes = packed.slice();
  } else {
    bytes = await inflateRaw(packed, entry);
  }
  if (crc32(bytes) !== entry.crc) throw unreadable(`"${entry.path}" is damaged: its checksum does not match`);
  return bytes;
}

/** Inflates into exactly the declared size, stopping as soon as the stream would write past it. */
async function inflateRaw(packed: Uint8Array<ArrayBuffer>, entry: Entry): Promise<Uint8Array<ArrayBuffer>> {
  const out = new Uint8Array(entry.size);
  let written = 0;
  const reader = new Blob([packed]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (written + value.byteLength > entry.size) {
        await reader.cancel().catch(() => undefined);
        throw unreadable(`"${entry.path}" unpacks to more than its declared ${entry.size} bytes`);
      }
      out.set(value, written);
      written += value.byteLength;
    }
  } catch (error) {
    if (error instanceof HTTPError) throw error;
    throw unreadable(`"${entry.path}" does not inflate`);
  }
  if (written !== entry.size) throw unreadable(`"${entry.path}" unpacks to fewer than its declared ${entry.size} bytes`);
  return out;
}

let crcTable: Uint32Array | undefined;

function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index++) crc = crcTable[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
