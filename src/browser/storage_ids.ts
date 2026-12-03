// How a page's localStorage sits in its saved state, which the content host reads and the page's storage script writes:
// one document per key in the collection localStorage, holding { key, value }.

export const STORAGE_COLLECTION = "localStorage";
/** The longest key, in UTF-8, whose document id spells it: base64url in up to 127 characters, after the k. */
const MAX_SPELLED_BYTES = 95;

/** cyrb53, a 53-bit hash, in base 36: long keys are rare, and the document holds the key itself. */
function hash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** A key's document id: k and the key in base64url, or h, a hash and the key's length for one too long to spell. */
export function storageDocumentID(key: string): string {
  const bytes = new TextEncoder().encode(key);
  if (bytes.length > MAX_SPELLED_BYTES) return `h${hash(key)}.${key.length.toString(36)}`;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `k${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/** The item a saved document holds, or null for one that is not a localStorage item under its own id. */
export function storageItem(id: string, data: unknown): [string, string] | null {
  if (typeof data !== "object" || data === null) return null;
  const { key, value } = data as Record<string, unknown>;
  if (typeof key !== "string" || typeof value !== "string" || storageDocumentID(key) !== id) return null;
  return [key, value];
}
