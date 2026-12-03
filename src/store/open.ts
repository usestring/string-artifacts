import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { FSBlobs } from "./fs";
import { PostgresStore } from "./postgres";
import { S3Blobs } from "./s3";
import type { Credentials } from "./sigv4";
import { SQLiteStore } from "./sqlite";

/** A URL without its password, for messages and logs. */
export function redacted(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url.replace(/\/\/([^:@/]*):[^@]*@/, "//$1@");
  }
}

/** The path after `sqlite:` or `file:`: `sqlite:///data/artifacts.db` is absolute, `sqlite:artifacts.db` relative. */
function pathAfter(scheme: string, url: string): string {
  return url.slice(scheme.length).replace(/^\/\//, "");
}

/** A database Supabase hosts: db.<ref>.supabase.co directly, or <region>.pooler.supabase.com through its pooler. */
const SUPABASE_HOST = /\.supabase\.(?:co|com)$/i;

/** Why a Supabase database cannot hold the tables as STORE_URL names them, or null when it can. */
function supabaseProblem(url: URL, schema: string | undefined): string | null {
  if (!SUPABASE_HOST.test(url.hostname)) return null;
  // WHY: Supabase's Data API serves the public schema to anyone with the project's publishable key, and these tables
  // have no row-level security.
  if (!schema || schema === "public") {
    return "STORE_URL is a Supabase database, whose Data API serves the public schema to anyone with the project's publishable key; add ?schema=artifacts, after moving any tables this server made in public there (docs/deploy/supabase.md)";
  }
  // WHY: the schema is a setting of each connection, which a transaction pooler does not promise to keep; through
  // Supavisor 2.9's, connections that asked for one hung (docs/deploy/supabase.md).
  if (url.port === "6543") {
    return "STORE_URL is Supabase's transaction pooler (port 6543), which does not keep a connection's schema for this server; use the session pooler on port 5432 (docs/deploy/supabase.md)";
  }
  return null;
}

/**
 * STORE_URL: `sqlite:<path>`, a file on this machine, or `postgres://user:password@host:5432/database`, with
 * `?schema=<name>` to keep the tables in a schema other than the database's default.
 */
export function openStore(url: string): SQLiteStore | PostgresStore {
  if (url.startsWith("sqlite:")) {
    const path = pathAfter("sqlite:", url);
    if (path !== ":memory:") mkdirSync(dirname(resolve(path)), { recursive: true });
    return SQLiteStore.open(path);
  }
  if (/^postgres(ql)?:\/\//.test(url)) {
    const parsed = new URL(url);
    const schema = parsed.searchParams.get("schema") ?? undefined;
    if (schema !== undefined && !/^\w+$/.test(schema)) throw new Error(`STORE_URL's schema must be letters, digits and _; it is "${schema}"`);
    const problem = supabaseProblem(parsed, schema);
    if (problem) throw new Error(problem);
    parsed.searchParams.delete("schema");
    return PostgresStore.open(parsed.toString(), { schema });
  }
  throw new Error(`STORE_URL must start with sqlite: or postgres://; it is "${redacted(url)}"`);
}

/** Two keys that differ only in case would be one file on a case-insensitive filesystem, and one would be lost. */
function assertCaseSensitive(directory: string): void {
  const probe = join(directory, `.case-probe-${crypto.randomUUID()}`);
  writeFileSync(probe, "");
  try {
    if (existsSync(join(directory, basename(probe).toUpperCase()))) {
      throw new Error(`BLOBS_URL's directory ${directory} is on a case-insensitive filesystem, where a.png and A.png are one file; use a case-sensitive volume`);
    }
  } finally {
    rmSync(probe, { force: true });
  }
}

/**
 * BLOBS_URL: `file:<directory>` on this machine, or `s3://<bucket>[/<prefix>]?endpoint=<url>&region=<region>&path_style=true`
 * for any S3-compatible bucket. Without `endpoint` it is AWS's in `region` (default us-east-1), addressed by bucket host;
 * any other endpoint is addressed by path unless `path_style=false`. The keys come from `credentials`, never the URL,
 * its endpoint included, since the server logs the URL.
 */
export function openBlobs(url: string, credentials: Credentials | null): FSBlobs | S3Blobs {
  if (url.startsWith("file:")) {
    const directory = resolve(pathAfter("file:", url));
    mkdirSync(directory, { recursive: true });
    assertCaseSensitive(directory);
    return new FSBlobs(directory);
  }
  if (url.startsWith("s3://")) {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) throw new Error("Put the S3 keys in S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, not in BLOBS_URL");
    if (!credentials) throw new Error("BLOBS_URL is an S3 bucket, but S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are not set");
    const region = parsed.searchParams.get("region") ?? "us-east-1";
    const endpoint = parsed.searchParams.get("endpoint") ?? `https://s3.${region}.amazonaws.com`;
    const endpointURL = URL.canParse(endpoint) ? new URL(endpoint) : null;
    if (!endpointURL || !["http:", "https:"].includes(endpointURL.protocol) || endpointURL.username || endpointURL.password) {
      throw new Error("BLOBS_URL's endpoint must be an http:// or https:// URL without keys; they go in S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY");
    }
    const pathStyle = parsed.searchParams.get("path_style");
    const prefix = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
    return new S3Blobs({
      endpoint,
      region,
      bucket: parsed.hostname,
      prefix: prefix && !prefix.endsWith("/") ? `${prefix}/` : prefix,
      pathStyle: pathStyle === null ? !endpointURL.hostname.endsWith(".amazonaws.com") : pathStyle === "true",
      credentials
    });
  }
  throw new Error("BLOBS_URL must start with file: or s3://");
}
