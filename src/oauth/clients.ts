import { addressHash } from "../abuse";
import { jsonResponse } from "../api";
import type { Config } from "../config";
import { randomID } from "../crypto_helpers";
import { badRequest, tooManyRequests } from "../errors";
import type { AgentType } from "../identity";
import { checkEndpoint, fetchChecked, type Network } from "../network";

/** Who a code and its tokens are for: known by its Client ID Metadata Document, or registered at /oauth/register. */
export type OAuthClient = { client_id: string; source: "cimd" | "dcr"; client_name: string; client_uri: string | null; redirect_uris: string[] };

type ClientRow = Omit<OAuthClient, "redirect_uris"> & { redirect_uris: string; cached_until: string | null };

const MAX_NAME = 100;
const MAX_REDIRECT_URIS = 10;
const MAX_URI = 2000;
/** draft-ietf-oauth-client-id-metadata-document §8.7 recommends reading at most 5 KB of a document. */
const MAX_DOCUMENT_BYTES = 5 * 1024;
const FETCH_TIMEOUT_MS = 5000;
const NOT_FETCHABLE = "The app's client_id is not an address this server can fetch its details from.";
const CACHE_MS = { least: 5 * 60_000, usual: 60 * 60_000, most: 24 * 60 * 60_000 };

// WHY: no [::1], since a CSP source cannot name an IPv6 address and the consent page's form-action has to name the redirect.
const LOOPBACK = new Set(["localhost", "127.0.0.1"]);
/** A host a CSP source can name, which the redirect's has to be. */
const PLAIN_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const REFUSED_SCHEMES = new Set(["javascript:", "data:", "file:", "blob:", "vbscript:", "about:", "ws:", "wss:", "ftp:"]);
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

function parsed(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** https anywhere, http only back to this machine, or an app's own scheme; never a fragment or a password. */
export function isAllowedRedirect(value: string): boolean {
  const url = parsed(value);
  if (!url || value.length > MAX_URI || value.includes("#") || url.username || url.password) return false;
  if (url.protocol === "https:") return PLAIN_HOST.test(url.hostname);
  if (url.protocol === "http:") return LOOPBACK.has(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !REFUSED_SCHEMES.has(url.protocol);
}

/** Exact, except that a loopback address may name any port, which a native client picks as it runs (RFC 8252 §7.3). */
export function redirectMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  const [a, b] = [parsed(registered), parsed(requested)];
  if (!a || !b || requested.includes("#") || b.username || b.password) return false;
  return a.protocol === "http:" && b.protocol === "http:" && LOOPBACK.has(a.hostname) && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
}

/** The CSP source a form's redirect to `uri` needs: its origin, or an app's own scheme. */
export function formTargetOf(uri: string): string {
  const url = new URL(uri);
  return url.protocol === "https:" || url.protocol === "http:" ? url.origin : url.protocol;
}

export function hostOf(uri: string): string {
  const url = parsed(uri);
  return url?.host || url?.protocol || uri;
}

const AGENT_HOSTS: [RegExp, AgentType][] = [
  [/(^|\.)(claude\.ai|anthropic\.com)$/, "claude"],
  [/(^|\.)(chatgpt\.com|openai\.com)$/, "chatgpt"],
  [/(^|\.)cursor\.(com|sh)$/, "cursor"]
];

/** The agent type a connection's agent gets, from where its codes go: a client's name is only what it claims. */
export function agentTypeOf(redirectURI: string): AgentType {
  const url = parsed(redirectURI);
  if (url?.protocol === "cursor:") return "cursor";
  return AGENT_HOSTS.find(([pattern]) => pattern.test(url?.hostname ?? ""))?.[1] ?? "custom";
}

function cleanName(value: unknown, fallback: string): string {
  const name = typeof value === "string" ? value.replace(CONTROLS, "").trim().slice(0, MAX_NAME).trim() : "";
  return name || fallback.slice(0, MAX_NAME);
}

function cleanURI(value: unknown): string | null {
  return typeof value === "string" && value.length <= MAX_URI && parsed(value)?.protocol === "https:" ? value : null;
}

/**
 * The client_id of a Client ID Metadata Document, as draft-ietf-oauth-client-id-metadata-document §3 has it: https, a
 * path, no userinfo, no fragment and no dot segments, all of which the URL as parsed must keep. An address this server
 * could not fetch from the public internet, a bare IP or a name with no dot such as localhost, is refused too, and so
 * is a name ending in a dot, which would slip localhost. or x.internal. past the rest.
 */
function metadataURL(clientID: string): URL | null {
  const url = parsed(clientID);
  if (!url || url.protocol !== "https:" || url.href !== clientID || url.username || url.password || url.hash || clientID.length > MAX_URI) return null;
  const host = url.hostname;
  if (!PLAIN_HOST.test(host) || !host.includes(".") || /^[\d.]+$/.test(host) || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return null;
  return url;
}

export const isMetadataClientID = (clientID: string) => metadataURL(clientID) !== null;

function cacheLifetime(header: string | null): number {
  const maxAge = header?.match(/(?:^|,)\s*max-age=(\d+)/i)?.[1];
  const ms = /no-store|no-cache/i.test(header ?? "") ? 0 : maxAge === undefined ? CACHE_MS.usual : Number(maxAge) * 1000;
  return Math.min(CACHE_MS.most, Math.max(CACHE_MS.least, ms));
}

/** The body as text, read no further than MAX_DOCUMENT_BYTES. */
async function readLimited(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.length;
    if (size > MAX_DOCUMENT_BYTES) {
      await reader.cancel();
      throw new Error(`it is larger than ${MAX_DOCUMENT_BYTES / 1024} KB`);
    }
    text += decoder.decode(value, { stream: true });
  }
}

type MetadataProblem = { field: "redirect_uris" | "grant_types" | "response_types"; reason: string };

/** What in a client's metadata, a document's or a registration's, this server cannot use; null for nothing. */
function metadataProblem(fields: Record<string, unknown>): MetadataProblem | null {
  const redirects = fields.redirect_uris;
  if (!Array.isArray(redirects) || redirects.length === 0 || redirects.length > MAX_REDIRECT_URIS || !redirects.every((uri) => typeof uri === "string" && isAllowedRedirect(uri))) {
    return { field: "redirect_uris", reason: `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} https, loopback or app addresses, without fragments` };
  }
  if (fields.grant_types !== undefined && !(Array.isArray(fields.grant_types) && fields.grant_types.includes("authorization_code"))) {
    return { field: "grant_types", reason: "grant_types must include authorization_code" };
  }
  if (fields.response_types !== undefined && !(Array.isArray(fields.response_types) && fields.response_types.includes("code"))) {
    return { field: "response_types", reason: "response_types must include code" };
  }
  return null;
}

/** The client a metadata document describes; anything this server cannot use is refused with why. */
function readDocument(clientID: string, document: unknown): Omit<OAuthClient, "source"> {
  if (typeof document !== "object" || document === null || Array.isArray(document)) throw new Error("it is not a JSON object");
  const fields = document as Record<string, unknown>;
  if (fields.client_id !== clientID) throw new Error("its client_id is not the address it was fetched from");
  const method = fields.token_endpoint_auth_method ?? "none";
  if (method !== "none") throw new Error(`token_endpoint_auth_method is ${String(method)}, and this server takes public clients only`);
  const problem = metadataProblem(fields);
  if (problem) throw new Error(problem.reason);
  return { client_id: clientID, client_name: cleanName(fields.client_name, hostOf(clientID)), client_uri: cleanURI(fields.client_uri), redirect_uris: fields.redirect_uris as string[] };
}

/** The document at `clientID`, fetched from one of the `addresses` its name was checked to resolve to. */
async function fetchMetadata(network: Network, clientID: string, addresses: string[]): Promise<{ client: Omit<OAuthClient, "source">; cacheMs: number }> {
  // WHY: no redirects, so the address the document came from is the client_id it has to match (§5).
  const response = await fetchChecked(network, clientID, addresses, { headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error(`it answered ${response.status}`);
  }
  const text = await readLimited(response);
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw new Error("it is not JSON");
  }
  return { client: readDocument(clientID, document), cacheMs: cacheLifetime(response.headers.get("cache-control")) };
}

function clientOf(row: ClientRow): OAuthClient {
  return { client_id: row.client_id, source: row.source, client_name: row.client_name, client_uri: row.client_uri, redirect_uris: JSON.parse(row.redirect_uris) as string[] };
}

/**
 * The client a request names. A metadata document is fetched when no copy is cached or the cached one has expired,
 * within the registrations' rate limit, counted for `asker`, and a document that cannot be fetched or used is never
 * cached. Refusals are for the person, shown and never sent back to a redirect URI that nothing has vouched for yet
 * (RFC 6749 §4.1.2.1).
 */
export async function findClient(config: Config, clientID: string, asker: string, now: Date): Promise<OAuthClient> {
  const row = await config.store.first<ClientRow>("SELECT * FROM oauth_clients WHERE client_id = ?", [clientID]);
  if (!clientID.startsWith("https://")) {
    if (row?.source !== "dcr") throw badRequest("The app asked to connect as a client this server does not know. Connect it again from the app.");
    return clientOf(row);
  }
  if (!isMetadataClientID(clientID)) throw badRequest(NOT_FETCHABLE);
  if (row?.source === "cimd" && row.cached_until && row.cached_until > now.toISOString()) return clientOf(row);
  if (!(await config.rateLimits.oauth_registrations.limit(asker))) throw tooManyRequests("Too many apps were looked up for you in the last minute; wait a minute and try again.");
  // WHY: the app picks this address and anyone who can sign in may ask for it, so it is held to a webhook endpoint's
  // rule. A name resolving inside a self-hosted server's network would otherwise be fetched, its status shown back.
  const target = await checkEndpoint(config.network, clientID);
  if (target.refusal !== null) throw badRequest(NOT_FETCHABLE);
  let fetched: Awaited<ReturnType<typeof fetchMetadata>>;
  try {
    fetched = await fetchMetadata(config.network, clientID, target.addresses);
  } catch (error) {
    const reason = error instanceof Error && error.name !== "TimeoutError" ? error.message : `it did not answer within ${FETCH_TIMEOUT_MS / 1000} seconds`;
    throw badRequest(`${hostOf(clientID)}'s client details at ${clientID} cannot be used: ${reason}.`);
  }
  const at = now.toISOString();
  const { client } = fetched;
  await config.store.run(
    `INSERT INTO oauth_clients (client_id, source, client_name, client_uri, redirect_uris, created_at, fetched_at, cached_until) VALUES (?, 'cimd', ?, ?, ?, ?, ?, ?)
     ON CONFLICT (client_id) DO UPDATE SET client_name = excluded.client_name, client_uri = excluded.client_uri, redirect_uris = excluded.redirect_uris,
       fetched_at = excluded.fetched_at, cached_until = excluded.cached_until`,
    [clientID, client.client_name, client.client_uri, JSON.stringify(client.redirect_uris), at, at, new Date(now.getTime() + fetched.cacheMs).toISOString()]
  );
  return { ...client, source: "cimd" };
}

const registrationError = (error: string, description: string, status = 400) => jsonResponse({ error, error_description: description }, status);

/** Records a client that registered with this server, which no metadata document describes. */
export async function saveRegisteredClient(config: Config, client: Omit<OAuthClient, "source">, now: Date): Promise<void> {
  await config.store.run(
    "INSERT INTO oauth_clients (client_id, source, client_name, client_uri, redirect_uris, created_at, fetched_at) VALUES (?, 'dcr', ?, ?, ?, ?, ?)",
    [client.client_id, client.client_name, client.client_uri, JSON.stringify(client.redirect_uris), now.toISOString(), now.toISOString()]
  );
}

/**
 * Dynamic client registration (RFC 7591), deprecated by MCP 2026-07-28 in favour of metadata documents and kept for
 * clients that still need it. Every client is public: a request for any other token_endpoint_auth_method is answered
 * with none, which RFC 7591 §3.2.1 lets a server substitute.
 */
export async function registerClient(config: Config, request: Request): Promise<Response> {
  if (!(await config.rateLimits.oauth_registrations.limit(await addressHash(config, request)))) {
    return registrationError("temporarily_unavailable", "Too many registrations from your network; wait a minute and try again", 429);
  }
  const body: unknown = await request.json().catch(() => null);
  if (typeof body !== "object" || body === null || Array.isArray(body)) return registrationError("invalid_client_metadata", "Send the client's metadata as a JSON object");
  const fields = body as Record<string, unknown>;
  const problem = metadataProblem(fields);
  if (problem) return registrationError(problem.field === "redirect_uris" ? "invalid_redirect_uri" : "invalid_client_metadata", problem.reason);
  const redirects = fields.redirect_uris as string[];
  const now = new Date();
  const client: OAuthClient = {
    client_id: randomID("cli"),
    source: "dcr",
    client_name: cleanName(fields.client_name, hostOf(redirects[0])),
    client_uri: cleanURI(fields.client_uri),
    redirect_uris: redirects
  };
  await saveRegisteredClient(config, client, now);
  return jsonResponse(
    {
      client_id: client.client_id,
      client_id_issued_at: Math.floor(now.getTime() / 1000),
      client_name: client.client_name,
      ...(client.client_uri ? { client_uri: client.client_uri } : {}),
      redirect_uris: client.redirect_uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none"
    },
    201
  );
}
