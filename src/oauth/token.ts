import type { Config } from "../config";
import { sha256Base64URL, sha256Hex } from "../crypto_helpers";
import { principalEventStatement, recordsAudit } from "../events";
import { isLiveKey, type KeyScope } from "../identity";
import { DEVICE_GRANT, exchangeDeviceCode } from "./device";
import { clientIDOf, oauthError, readParams, repeatedParam, tokenJSON } from "./http";
import { issueTokens, mcpResource, revokeConnection, scopeOf, useRefreshToken } from "./tokens";

/** RFC 7636 §4.1. */
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

/** A refresh token used once more this soon after its use is a client retrying or racing itself, not a thief. */
const RETRY_GRACE_MS = 60_000;

type Connection = {
  key_id: string;
  principal_id: string;
  client_id: string | null;
  key_scope: KeyScope;
  key_expires_at: string | null;
  key_revoked_at: string | null;
  holder_kind: string;
  holder_organization_id: string | null;
  holder_disabled_at: string | null;
  sponsor_id: string | null;
  sponsor_disabled_at: string | null;
};

const CONNECTION = `k.principal_id, k.client_id, k.scope AS key_scope, k.expires_at AS key_expires_at, k.revoked_at AS key_revoked_at,
  p.kind AS holder_kind, p.organization_id AS holder_organization_id, p.disabled_at AS holder_disabled_at, s.id AS sponsor_id, s.disabled_at AS sponsor_disabled_at`;

const connectionOf = (alias: string) =>
  `JOIN api_keys k ON k.id = ${alias}.key_id JOIN principals p ON p.id = k.principal_id LEFT JOIN principals s ON s.id = p.sponsor_id`;

/** As at /mcp: a connection ends with its row, with its holder, and with an agent's sponsor. */
const liveConnection = (row: Connection, at: string) =>
  isLiveKey({ revoked_at: row.key_revoked_at, expires_at: row.key_expires_at }, at) &&
  !row.holder_disabled_at &&
  (row.holder_kind !== "agent" || (row.sponsor_id !== null && !row.sponsor_disabled_at));

const ENDED = "This connection was revoked or has expired, or its account is disabled; connect again";

async function revocationEvent(config: Config, row: Connection, reason: string, at: string) {
  const actor = { id: row.principal_id, kind: row.holder_kind, organizationID: row.holder_organization_id, sponsorID: row.sponsor_id, keyID: row.key_id };
  return principalEventStatement(actor, "oauth.revoke", { key_id: row.key_id, client_id: row.client_id, reason }, at, await recordsAudit(config.store));
}

/** RFC 8707: a request may name the resource it wants a token for, which can only be this server's /mcp. */
function wrongResource(config: Config, params: URLSearchParams): Response | null {
  const resource = params.get("resource");
  return resource === null || resource === mcpResource(config) ? null : oauthError("invalid_target", `resource must be ${mcpResource(config)}`);
}

/** RFC 6749 §4.1.2 and RFC 9700: a code or refresh token used twice may have been stolen, so its connection ends. */
async function revokeReused(config: Config, row: Connection, what: string, at: string): Promise<Response> {
  if (!row.key_revoked_at) await config.store.batch([...revokeConnection(row.key_id, at), await revocationEvent(config, row, `${what} used twice`, at)]);
  return oauthError("invalid_grant", `This ${what} was already used, so its connection is revoked; connect again`);
}

async function respondWithTokens(config: Config, row: Connection, now: Date, scope = row.key_scope): Promise<Response> {
  const { statements, response } = await issueTokens({ id: row.key_id, scope: row.key_scope, expires_at: row.key_expires_at }, now, scope);
  await config.store.batch(statements);
  return tokenJSON(response);
}

type CodeRow = Connection & { redirect_uri: string; code_challenge: string; expires_at: string; used_at: string | null };

/** Only a request that proves the code with its verifier spends it, so one without can neither burn it nor end its connection. */
async function exchangeCode(config: Config, params: URLSearchParams, clientID: string, now: Date): Promise<Response> {
  const code = params.get("code");
  const verifier = params.get("code_verifier");
  if (!code) return oauthError("invalid_request", "code is required");
  if (!verifier || !VERIFIER.test(verifier)) return oauthError("invalid_request", "code_verifier is required: the 43 to 128 characters whose S256 is the code_challenge");
  const hash = await sha256Hex(code);
  const row = await config.store.first<CodeRow>(`SELECT c.*, ${CONNECTION} FROM oauth_codes c ${connectionOf("c")} WHERE c.code_hash = ?`, [hash]);
  if (!row || row.client_id !== clientID) return oauthError("invalid_grant", "This code is unknown, or was issued to another client");
  const redirect = params.get("redirect_uri");
  if (redirect !== null && redirect !== row.redirect_uri) return oauthError("invalid_grant", "redirect_uri is not the one the code was sent to");
  if ((await sha256Base64URL(verifier)) !== row.code_challenge) return oauthError("invalid_grant", "code_verifier does not match the code_challenge");
  const refused = wrongResource(config, params);
  if (refused) return refused;
  const at = now.toISOString();
  if (row.used_at !== null) return revokeReused(config, row, "code", at);
  if (row.expires_at <= at) return oauthError("invalid_grant", "This code has expired; connect again");
  const { changes } = await config.store.run("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL", [at, hash]);
  if (changes === 0) return revokeReused(config, row, "code", at);
  if (!liveConnection(row, at)) return oauthError("invalid_grant", ENDED);
  return respondWithTokens(config, row, now);
}

type RefreshRow = Connection & { expires_at: string; used_at: string | null; retried_at: string | null };

/** Rotation: every refresh token works once and comes back as a new one with a new access token, of the scope asked for. */
async function refreshTokens(config: Config, params: URLSearchParams, clientID: string, now: Date): Promise<Response> {
  const token = params.get("refresh_token");
  if (!token) return oauthError("invalid_request", "refresh_token is required");
  const hash = await sha256Hex(token);
  const row = await config.store.first<RefreshRow>(`SELECT t.*, ${CONNECTION} FROM oauth_tokens t ${connectionOf("t")} WHERE t.token_hash = ? AND t.kind = 'refresh'`, [hash]);
  if (!row || row.client_id !== clientID) return oauthError("invalid_grant", "This refresh token is unknown, or was issued to another client");
  const at = now.toISOString();
  const graceFrom = new Date(now.getTime() - RETRY_GRACE_MS).toISOString();
  if (row.used_at !== null && (row.used_at <= graceFrom || row.retried_at !== null)) return revokeReused(config, row, "refresh token", at);
  if (row.expires_at <= at) return oauthError("invalid_grant", "This refresh token has expired; connect again");
  if (!liveConnection(row, at)) return oauthError("invalid_grant", ENDED);
  const refused = wrongResource(config, params);
  if (refused) return refused;
  const granted = scopeOf(row.key_scope).split(" ");
  const asked = params.get("scope")?.split(" ").filter(Boolean) ?? [];
  if (!asked.every((name) => granted.includes(name))) return oauthError("invalid_scope", `This connection was granted ${granted.join(" ")}`);
  const used = useRefreshToken(hash, now, graceFrom);
  if ((await config.store.run(used.sql, used.params)).changes === 0) {
    // WHY: either the connection was revoked meanwhile, or a third request raced this one to the token's one retry.
    const kept = await config.store.first<{ token_hash: string }>("SELECT token_hash FROM oauth_tokens WHERE token_hash = ?", [hash]);
    return kept ? revokeReused(config, row, "refresh token", at) : oauthError("invalid_grant", ENDED);
  }
  return respondWithTokens(config, row, now, asked.length > 0 && !asked.includes("write") ? "read" : row.key_scope);
}

/** POST /oauth/token: public clients only, so a client proves itself with PKCE and with the tokens it was given. */
export async function tokenEndpoint(config: Config, request: Request): Promise<Response> {
  const params = await readParams(request);
  if (!params) return oauthError("invalid_request", "Send the token request form-encoded");
  const repeated = repeatedParam(params);
  if (repeated) return oauthError("invalid_request", `${repeated} is given more than once`);
  const clientID = clientIDOf(request, params);
  if (!clientID) return oauthError("invalid_client", "client_id is required", 401);
  const grant = params.get("grant_type");
  if (grant === "authorization_code") return exchangeCode(config, params, clientID, new Date());
  if (grant === "refresh_token") return refreshTokens(config, params, clientID, new Date());
  if (grant === DEVICE_GRANT) return exchangeDeviceCode(config, params, clientID, new Date());
  return oauthError("unsupported_grant_type", `grant_type must be authorization_code, refresh_token or ${DEVICE_GRANT}`);
}

/** POST /oauth/revoke (RFC 7009): an access token alone, or with a refresh token its whole connection. */
export async function revokeEndpoint(config: Config, request: Request): Promise<Response> {
  const params = await readParams(request);
  const token = params?.get("token");
  if (!params || !token) return oauthError("invalid_request", "token is required");
  const hash = await sha256Hex(token);
  const row = await config.store.first<Connection & { kind: "access" | "refresh" }>(`SELECT t.kind, t.key_id, ${CONNECTION} FROM oauth_tokens t ${connectionOf("t")} WHERE t.token_hash = ?`, [hash]);
  const clientID = clientIDOf(request, params);
  if (row && clientID && clientID !== row.client_id) return oauthError("unauthorized_client", "This token was issued to another client");
  if (row?.kind === "access") await config.store.run("DELETE FROM oauth_tokens WHERE token_hash = ?", [hash]);
  if (row?.kind === "refresh") {
    const at = new Date().toISOString();
    await config.store.batch([...revokeConnection(row.key_id, at), await revocationEvent(config, row, "revoked by its client", at)]);
  }
  // WHY: RFC 7009 §2.2 answers 200 for a token that is unknown or already revoked too, so revoking reveals nothing.
  return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
}
