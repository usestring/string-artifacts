import { BadRequestError, TooLargeError } from "./errors.js";
import type { FileContent, UploadFile } from "./types.gen.js";

/** The file an artifact's link opens. Every version has one. */
export const ENTRY_FILE = "index.html";

/** How much one version may hold. These are the server's defaults; an instance may set others. */
export type Limits = { files: number; bytes: number };

export const DEFAULT_LIMITS: Limits = { files: 500, bytes: 25 * 1024 * 1024 };

const MAX_PATH = 300;
const PATH_SEGMENT = /^[A-Za-z0-9_.@+~-]+$/;
const TEXT_EXTENSIONS = new Set(["html", "htm", "css", "js", "mjs", "json", "map", "md", "markdown", "txt", "csv", "svg", "xml"]);

/** Throws unless `path` is one the server stores: relative, of letters, digits and . _ @ + ~ -, without . or .. segments. */
export function checkPath(path: string): void {
  const valid = path.length > 0 && path.length <= MAX_PATH && path.split("/").every((segment) => PATH_SEGMENT.test(segment) && segment !== "." && segment !== "..");
  if (!valid) throw new BadRequestError(`Bad file path "${path}": use relative paths like "index.html" or "assets/app.js" (letters, digits, . _ - @ + ~)`, 0);
}

/** Base64 as the server reads it: whitespace left out, and the URL alphabet taken for the standard one. */
const normalizeBase64 = (content: string) => content.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");

const isBase64Digit = (code: number) =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 43 || code === 47 || code === 45 || code === 95;

/** The bytes base64 text decodes to, counted as the server reads it without decoding it; null when it is not base64. */
function base64Length(content: string): number | null {
  let digits = 0;
  let padding = 0;
  for (let at = 0; at < content.length; at++) {
    const code = content.charCodeAt(at);
    if (code === 32 || (code >= 9 && code <= 13)) continue;
    if (code === 61) padding++;
    else if (padding > 0 || !isBase64Digit(code)) return null;
    else digits++;
  }
  // Padding counts only where it completes the last group of four, as the server's atob reads it.
  const whole = padding === 0 ? digits % 4 !== 1 : padding <= 2 && (digits + padding) % 4 === 0;
  return whole ? Math.floor((digits * 3) / 4) : null;
}

/** The bytes text takes as UTF-8, counted without encoding it; a lone surrogate takes three, as TextEncoder writes it. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && (text.charCodeAt(at + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      at++;
    } else bytes += 3;
  }
  return bytes;
}

/** Applies the server's rules for one version before anything is sent: paths, index.html, file count and size. */
export function checkFiles(files: UploadFile[], limits: Limits = DEFAULT_LIMITS): void {
  if (files.length === 0) throw new BadRequestError(`An artifact needs at least ${ENTRY_FILE}`, 0);
  if (files.length > limits.files) throw new TooLargeError(`At most ${limits.files} files per artifact; this has ${files.length}`, 0);
  const seen = new Set<string>();
  let total = 0;
  for (const file of files) {
    checkPath(file.path);
    if (seen.has(file.path)) throw new BadRequestError(`"${file.path}" appears twice`, 0);
    seen.add(file.path);
    const encoding = file.encoding ?? "utf8";
    const bytes = encoding === "base64" ? base64Length(file.content) : encoding === "utf8" ? utf8Length(file.content) : null;
    if (bytes === null) throw new BadRequestError(`"${file.path}" is not valid ${encoding === "base64" ? "base64" : "utf8 or base64"}`, 0);
    total += bytes;
  }
  if (!seen.has(ENTRY_FILE)) throw new BadRequestError(`Every artifact needs an ${ENTRY_FILE}; it is the page people open`, 0);
  if (total > limits.bytes) throw new TooLargeError(`An artifact can hold at most ${limits.bytes} bytes; this has ${total}`, 0);
}

export function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

function base64Decode(content: string): Uint8Array {
  const binary = atob(normalizeBase64(content));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** One file to publish: text files that are valid UTF-8 as they are, everything else as base64. */
export function uploadFile(path: string, bytes: Uint8Array): UploadFile {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  if (TEXT_EXTENSIONS.has(extension)) {
    try {
      return { path, content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
    } catch {
      // Not UTF-8 after all, so it travels as base64 below.
    }
  }
  return { path, content: base64Encode(bytes), encoding: "base64" };
}

/** A read file's bytes, or null when it was too large to come back inline. */
export function fileBytes(file: FileContent): Uint8Array | null {
  if (file.content === null) return null;
  return file.encoding === "base64" ? base64Decode(file.content) : new TextEncoder().encode(file.content);
}
