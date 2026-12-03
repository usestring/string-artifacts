const encoder = new TextEncoder();

export function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  // WHY: spreading a whole multi-megabyte file into fromCharCode overflows the call stack.
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export function base64URLEncode(bytes: Uint8Array): string {
  return base64Encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Returns null for input that is not base64, so callers can report which field was bad. */
export function getBase64Decoded(value: string): Uint8Array<ArrayBuffer> | null {
  const normalized = value.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) return null;
  let binary: string;
  try {
    binary = atob(normalized);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** 128 random bits, URL-safe; ids double as unguessable link components. */
export function randomID(prefix: string): string {
  return `${prefix}_${base64URLEncode(crypto.getRandomValues(new Uint8Array(16)))}`;
}

export function randomSecret(): string {
  return base64URLEncode(crypto.getRandomValues(new Uint8Array(32)));
}

// Crockford's base32 in lower case, which leaves out i, l, o and u so nothing reads as another character.
const CROCKFORD_BASE32 = "0123456789abcdefghjkmnpqrstvwxyz";

/** 80 random bits as four groups of four, such as 7k2m-qx9h-3pc4-v8nt, for a person to type from another message. */
export function randomPassword(): string {
  const characters = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => CROCKFORD_BASE32[byte & 31]);
  return [0, 4, 8, 12].map((start) => characters.slice(start, start + 4).join("")).join("-");
}

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(value: string | Uint8Array<ArrayBuffer>): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", typeof value === "string" ? encoder.encode(value) : value));
}

export async function sha256Base64URL(value: string): Promise<string> {
  return base64URLEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify"
  ]);
}

export async function hmacSign(secret: string, message: string): Promise<string> {
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(message));
  return base64URLEncode(new Uint8Array(signature));
}

export async function hmacHex(secret: string, message: string): Promise<string> {
  return hex(await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(message)));
}

export async function hmacVerify(secret: string, message: string, signature: string): Promise<boolean> {
  const bytes = getBase64Decoded(signature);
  if (!bytes) return false;
  return crypto.subtle.verify("HMAC", await hmacKey(secret), bytes, encoder.encode(message));
}

/** hmacVerify for a signature in lowercase hex, as hmacHex writes one. */
export async function hmacVerifyHex(secret: string, message: string, signature: string): Promise<boolean> {
  if (!/^(?:[0-9a-f]{2})+$/.test(signature)) return false;
  const bytes = Uint8Array.from(signature.match(/../g) ?? [], (pair) => parseInt(pair, 16));
  return crypto.subtle.verify("HMAC", await hmacKey(secret), bytes, encoder.encode(message));
}

/** `fields`, then the second it expires, joined with dots and signed for `purpose`; no field may hold a dot. */
export async function signToken(secret: string, purpose: string, fields: string[], seconds: number, now = Date.now()): Promise<string> {
  const payload = [...fields, String(Math.floor(now / 1000) + seconds)].join(".");
  return `${payload}.${await hmacSign(secret, `${purpose}:${payload}`)}`;
}

/** The `count` fields of a token signToken made for `purpose`, or null when it is malformed, forged or expired. */
export async function readToken(secret: string, purpose: string, token: string, count: number): Promise<string[] | null> {
  const parts = token.split(".");
  if (parts.length !== count + 2) return null;
  if (!(await hmacVerify(secret, `${purpose}:${parts.slice(0, count + 1).join(".")}`, parts[count + 1]))) return null;
  if (Number(parts[count]) * 1000 < Date.now()) return null;
  return parts.slice(0, count);
}

// WHY: Cloudflare's WebCrypto refuses PBKDF2 with more iterations than this.
const PBKDF2_ITERATIONS = 100_000;

async function pbkdf2(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
}

/** A password as `pbkdf2-sha256$<iterations>$<salt>$<hash>`, with a new salt each time. */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${base64URLEncode(salt)}$${base64URLEncode(await pbkdf2(password, salt, PBKDF2_ITERATIONS))}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, iterations = "", salt = "", hash = ""] = stored.split("$");
  const saltBytes = getBase64Decoded(salt);
  const expected = getBase64Decoded(hash);
  if (scheme !== "pbkdf2-sha256" || !/^\d+$/.test(iterations) || !saltBytes || !expected) return false;
  const actual = await pbkdf2(password, saltBytes, Number(iterations));
  // WHY: every byte is compared whatever the first difference, so the time a wrong answer takes says nothing.
  let difference = actual.length ^ expected.length;
  for (let index = 0; index < Math.min(actual.length, expected.length); index++) difference |= actual[index] ^ expected[index];
  return difference === 0;
}

async function aesKey(secret: string, purpose: string): Promise<CryptoKey> {
  const material = await crypto.subtle.digest("SHA-256", encoder.encode(`${purpose}\u0000${secret}`));
  return crypto.subtle.importKey("raw", material, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Encrypts and authenticates `message` under a key for `purpose` only, as one URL-safe value. */
export async function seal(secret: string, purpose: string, message: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(secret, purpose), encoder.encode(message)));
  const bytes = new Uint8Array(iv.length + sealed.length);
  bytes.set(iv);
  bytes.set(sealed, iv.length);
  return base64URLEncode(bytes);
}

/** The message `seal` made for `purpose`; null for anything else, tampered with or not ours. */
export async function unseal(secret: string, purpose: string, value: string): Promise<string | null> {
  const bytes = getBase64Decoded(value);
  if (!bytes || bytes.length < 13) return null;
  try {
    const message = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) }, await aesKey(secret, purpose), bytes.subarray(12));
    return new TextDecoder().decode(message);
  } catch {
    return null;
  }
}
