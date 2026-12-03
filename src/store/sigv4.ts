// AWS Signature Version 4, which S3 and every S3-compatible store (MinIO, R2, GCS's XML API, Ceph,
// Backblaze B2) accept. WebCrypto only, so it runs on Workers as well as Bun.

export type Credentials = { accessKeyID: string; secretAccessKey: string; sessionToken?: string };

export type SignedRequest = { method: string; url: URL; headers?: Record<string, string>; body?: Uint8Array<ArrayBuffer> };

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256(data: Uint8Array<ArrayBuffer> | string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", typeof data === "string" ? encoder.encode(data) : data);
}

async function hmac(key: ArrayBuffer | Uint8Array<ArrayBuffer>, data: string): Promise<ArrayBuffer> {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", imported, encoder.encode(data));
}

/** RFC 3986 percent-encoding of everything but unreserved characters, as SigV4 requires; `/` kept in a path. */
export function uriEncode(value: string, path = false): string {
  return Array.from(encoder.encode(value), (byte) => {
    const char = String.fromCharCode(byte);
    return /[A-Za-z0-9\-._~]/.test(char) || (path && char === "/") ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }).join("");
}

/** A query string encoded exactly as SigV4 signs it, so the URL sent and the string signed agree. */
export function canonicalQuery(params: Record<string, string>): string {
  return Object.entries(params)
    .map(([name, value]) => [uriEncode(name), uriEncode(value)])
    .sort(([a, aValue], [b, bValue]) => (a === b ? (aValue < bValue ? -1 : 1) : a < b ? -1 : 1))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
}

/**
 * The headers to send with `request` so it is signed for `service` in `region`: its own, the x-amz ones and
 * `authorization`. Host is signed but left out, since fetch sets it. `url` must already carry its path and
 * query encoded with `uriEncode` and `canonicalQuery`, since they are signed as they are.
 */
export async function sign(request: SignedRequest, credentials: Credentials, region: string, now = new Date(), service = "s3"): Promise<Record<string, string>> {
  const time = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = time.slice(0, 8);
  const payload = hex(await sha256(request.body ?? new Uint8Array()));
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(request.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value])),
    host: request.url.host,
    "x-amz-content-sha256": payload,
    "x-amz-date": time,
    ...(credentials.sessionToken ? { "x-amz-security-token": credentials.sessionToken } : {})
  };
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    request.method,
    request.url.pathname,
    request.url.search.slice(1),
    names.map((name) => `${name}:${headers[name].trim().replace(/\s+/g, " ")}\n`).join(""),
    signedHeaders,
    payload
  ].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", time, scope, hex(await sha256(canonicalRequest))].join("\n");
  let key: ArrayBuffer = await hmac(encoder.encode(`AWS4${credentials.secretAccessKey}`), day);
  for (const part of [region, service, "aws4_request"]) key = await hmac(key, part);
  const signature = hex(await hmac(key, stringToSign));
  const { host: _, ...sent } = headers;
  return {
    ...sent,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyID}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  };
}
