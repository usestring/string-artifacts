import type { Config } from "../config";
import { randomSecret, sha256Hex } from "../crypto_helpers";
import { ACCESS_TOKEN_PREFIX, type ApiKeyRow, type KeyScope } from "../identity";
import type { Job } from "../jobs";
import { statement, type Statement } from "../store/store";

const REFRESH_TOKEN_PREFIX = "ort_";
const CODE_PREFIX = "oac_";

export const ACCESS_TOKEN_SECONDS = 3600;
const REFRESH_TOKEN_DAYS = 90;
const CODE_SECONDS = 300;
/** How long a refresh token is kept after its one use, so that using it again is caught as reuse. */
const REUSE_WINDOW_DAYS = 7;
/** A client known this long with no connection is removed; a metadata document is fetched again when next needed. */
const UNUSED_CLIENT_DAYS = 30;
const DAY_MS = 86_400_000;

export const SCOPES = ["read", "write"] as const;

/** Migration 0020 adds every table and column OAuth needs. */
export function oauthEnabled(config: Config): Promise<boolean> {
  return config.store.hasTable("oauth_tokens");
}

/** What every token is issued for and only works at: this server's MCP endpoint (RFC 8707). */
export function mcpResource(config: Config): string {
  return `${config.appOrigin}/mcp`;
}

export const scopeOf = (scope: KeyScope) => (scope === "write" ? "read write" : "read");

export type NewCode = { keyID: string; redirectURI: string; challenge: string };

export async function codeStatement(code: NewCode, now: Date): Promise<{ code: string; statement: Statement }> {
  const secret = `${CODE_PREFIX}${randomSecret()}`;
  return {
    code: secret,
    statement: statement(
      "INSERT INTO oauth_codes (code_hash, key_id, redirect_uri, code_challenge, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      [await sha256Hex(secret), code.keyID, code.redirectURI, code.challenge, now.toISOString(), new Date(now.getTime() + CODE_SECONDS * 1000).toISOString()]
    )
  };
}

export type TokenResponse = { access_token: string; token_type: "Bearer"; expires_in: number; refresh_token: string; scope: string };

const until = (now: Date, ms: number, cap: string | null) => {
  const at = new Date(now.getTime() + ms).toISOString();
  return cap !== null && cap < at ? cap : at;
};

/**
 * An access token of `scope`, at most the connection's, and a refresh token for all the connection was granted,
 * neither outliving it.
 */
export async function issueTokens(
  key: Pick<ApiKeyRow, "id" | "scope" | "expires_at">,
  now: Date,
  scope: KeyScope = key.scope
): Promise<{ statements: Statement[]; response: TokenResponse }> {
  const access = `${ACCESS_TOKEN_PREFIX}${randomSecret()}`;
  const refresh = `${REFRESH_TOKEN_PREFIX}${randomSecret()}`;
  const accessUntil = until(now, ACCESS_TOKEN_SECONDS * 1000, key.expires_at);
  const insert = "INSERT INTO oauth_tokens (token_hash, kind, key_id, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)";
  const at = now.toISOString();
  return {
    statements: [
      statement(insert, [await sha256Hex(access), "access", key.id, scope, at, accessUntil]),
      statement(insert, [await sha256Hex(refresh), "refresh", key.id, key.scope, at, until(now, REFRESH_TOKEN_DAYS * DAY_MS, key.expires_at)])
    ],
    response: {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.max(0, Math.floor((Date.parse(accessUntil) - now.getTime()) / 1000)),
      refresh_token: refresh,
      scope: scopeOf(scope)
    }
  };
}

/**
 * Marks a refresh token used, keeping it only as long as reuse is watched for, or, once, retried: used since
 * `graceFrom` and not retried yet. Changes nothing for any other use, nor for a token revoked meanwhile.
 */
export function useRefreshToken(tokenHash: string, now: Date, graceFrom: string): Statement {
  const at = now.toISOString();
  const keep = new Date(now.getTime() + REUSE_WINDOW_DAYS * DAY_MS).toISOString();
  return statement(
    `UPDATE oauth_tokens SET used_at = COALESCE(used_at, ?), retried_at = CASE WHEN used_at IS NULL THEN NULL ELSE ? END,
       expires_at = CASE WHEN expires_at < ? THEN expires_at ELSE ? END
     WHERE token_hash = ? AND (used_at IS NULL OR (used_at > ? AND retried_at IS NULL))`,
    [at, at, keep, keep, tokenHash, graceFrom]
  );
}

/** The connection an unexpired access token belongs to, read only if the token is; none before migration 0020. */
export async function getKeyByAccessToken(config: Config, token: string, now: string): Promise<ApiKeyRow | null> {
  if (!(await oauthEnabled(config))) return null;
  const row = await config.store.first<ApiKeyRow & { token_scope: KeyScope }>(
    `SELECT k.*, t.scope AS token_scope FROM oauth_tokens t JOIN api_keys k ON k.id = t.key_id
     WHERE t.token_hash = ? AND t.kind = 'access' AND t.expires_at > ?`,
    [await sha256Hex(token), now]
  );
  if (!row) return null;
  const { token_scope, ...key } = row;
  return token_scope === "read" ? { ...key, scope: "read" } : key;
}

/** Ends a connection: its row is revoked as a key is, and its tokens are deleted. */
export function revokeConnection(keyID: string, now: string): Statement[] {
  return [
    statement("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [now, keyID]),
    statement("DELETE FROM oauth_tokens WHERE key_id = ?", [keyID])
  ];
}

/**
 * Deletes expired codes and tokens and clients that made no connection in a while, and revokes connections that can
 * no longer be used: no token left and no code still to exchange.
 */
export async function pruneOAuth(config: Config, now: Date): Promise<Record<string, unknown>> {
  if (!(await oauthEnabled(config))) return { skipped: "migration 0020_oauth.sql is not applied" };
  const at = now.toISOString();
  const [tokens, codes, connections, clients] = await config.store.batch([
    statement("DELETE FROM oauth_tokens WHERE expires_at <= ?", [at]),
    statement("DELETE FROM oauth_codes WHERE expires_at <= ?", [at]),
    statement(
      `UPDATE api_keys SET revoked_at = ? WHERE kind = 'oauth' AND revoked_at IS NULL AND created_at < ?
       AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.key_id = api_keys.id) AND NOT EXISTS (SELECT 1 FROM oauth_codes c WHERE c.key_id = api_keys.id)`,
      [at, new Date(now.getTime() - CODE_SECONDS * 1000).toISOString()]
    ),
    statement("DELETE FROM oauth_clients WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM api_keys k WHERE k.client_id = oauth_clients.client_id)", [
      new Date(now.getTime() - UNUSED_CLIENT_DAYS * DAY_MS).toISOString()
    ])
  ]);
  return { tokens: tokens.changes, codes: codes.changes, connections: connections.changes, clients: clients.changes };
}

export const PRUNE_OAUTH: Job = { name: "prune-oauth", budgetMs: 10_000, run: pruneOAuth };
