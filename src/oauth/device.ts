import { addressHash } from "../abuse";
import { callOrigin } from "../auth";
import type { Config } from "../config";
import { hmacHex, randomID, randomSecret, sha256Hex } from "../crypto_helpers";
import { principalEventStatement, recordsAudit, systemEventStatement } from "../events";
import { disableAgentStatements, keyStatement, type KeyScope } from "../identity";
import type { Job } from "../jobs";
import { CONTROL } from "../provenance";
import type { KeyLimits } from "../restrictions";
import { statement } from "../store/store";
import { clientIDOf, oauthError, readParams, repeatedParam, tokenJSON } from "./http";
import { scopeOf } from "./tokens";

export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const DEVICE_PAGE = "/device";

const DEVICE_CODE_PREFIX = "odc_";
/** RFC 8628 §6.1: consonants only, so no code spells a word and none reads as a digit. */
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const USER_CODE_LENGTH = 8;
const INTERVAL_SECONDS = 5;
/** RFC 8628 §3.5: a slow_down adds this to the interval, for this poll and every one after. */
const SLOW_DOWN_SECONDS = 5;
const MAX_CLIENT = 100;
/** How long an expired request is kept, so a late poll is told it expired rather than that its code is unknown. */
const KEEP_MS = 86_400_000;

export const NOT_AVAILABLE = "Device login is not available on this server yet: its database is waiting for migration 0031_device_login.sql";

/** Migration 0031 adds the one table device login needs. */
export function deviceEnabled(config: Config): Promise<boolean> {
  return config.store.hasTable("device_codes");
}

export type DeviceStatus = "pending" | "approved" | "denied" | "issued";

export type DeviceRequest = {
  id: string;
  client_id: string;
  client_name: string;
  /** The most it asked for. */
  scope: KeyScope;
  created_at: string;
  expires_at: string;
  interval_seconds: number;
  polled_at: string | null;
  status: DeviceStatus;
  decided_by: string | null;
  decided_at: string | null;
  agent_id: string | null;
  key_scope: KeyScope | null;
  /** The key's KeyLimits as JSON, null for none. */
  key_limits: string | null;
  key_expires_at: string | null;
};

function randomUserCode(): string {
  let code = "";
  while (code.length < USER_CODE_LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(USER_CODE_LENGTH))) {
      // WHY: 240 is the largest multiple of 20 under 256, so every letter is as likely as the next.
      if (byte < 240 && code.length < USER_CODE_LENGTH) code += USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length];
    }
  }
  return code;
}

export const formatUserCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

/** The approval page for a code, as verification_uri_complete names it. */
export const devicePageFor = (code: string) => `${DEVICE_PAGE}?${new URLSearchParams({ user_code: code })}`;

/** A code as a person typed it, in any case and with anything but letters and digits left out; null for one no code could be. */
export function normalizeUserCode(typed: string): string | null {
  const code = typed.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return code.length === USER_CODE_LENGTH && [...code].every((character) => USER_CODE_ALPHABET.includes(character)) ? code : null;
}

const userCodeHash = (config: Config, code: string) => hmacHex(config.signingKey, `device-user-code:${code}`);

/** The unexpired request a user code belongs to. */
export async function findByUserCode(config: Config, code: string, now: string): Promise<DeviceRequest | null> {
  return config.store.first<DeviceRequest>("SELECT * FROM device_codes WHERE user_code_hash = ? AND expires_at > ?", [await userCodeHash(config, code), now]);
}

/** What a client calls itself, as it sent it: printable, not blank, at most MAX_CLIENT characters. */
const clientText = (value: string | null): value is string => value !== null && value.trim() !== "" && value.length <= MAX_CLIENT && !CONTROL.test(value);

/**
 * POST /oauth/device_authorization (RFC 8628 §3.1): any public client, by the client_id it gives, which nothing
 * verifies and which its polls must give exactly. scope is read, or read and write, the default.
 */
export async function deviceAuthorizationEndpoint(config: Config, request: Request): Promise<Response> {
  if (!(await deviceEnabled(config))) return oauthError("not_enabled", NOT_AVAILABLE, 503);
  if (!(await config.rateLimits.device_logins.limit(`request:${await addressHash(config, request)}`))) {
    return oauthError("temporarily_unavailable", "Too many device logins from your network; wait a minute and try again", 429);
  }
  const params = await readParams(request);
  if (!params) return oauthError("invalid_request", "Send the request form-encoded");
  const repeated = repeatedParam(params);
  if (repeated) return oauthError("invalid_request", `${repeated} is given more than once`);
  const clientID = clientIDOf(request, params);
  if (!clientText(clientID)) return oauthError("invalid_request", `client_id is required: 1 to ${MAX_CLIENT} printable characters`);
  const named = params.get("client_name");
  if (named !== null && !clientText(named)) return oauthError("invalid_request", `client_name is 1 to ${MAX_CLIENT} printable characters`);
  const clientName = named?.trim() ?? clientID.trim();
  const asked = params.get("scope")?.split(" ").filter(Boolean) ?? ["read", "write"];
  if (asked.length === 0 || !asked.every((name) => name === "read" || name === "write")) return oauthError("invalid_scope", "scope is read, or read write");
  const scope: KeyScope = asked.includes("write") ? "write" : "read";

  const now = new Date();
  const at = now.toISOString();
  const id = randomID("dvc");
  const deviceCode = `${DEVICE_CODE_PREFIX}${randomSecret()}`;
  const seconds = config.deviceCodeMinutes * 60;
  const [deviceHash, origin, audited] = await Promise.all([sha256Hex(deviceCode), callOrigin(config, request), recordsAudit(config.store)]);
  const event = systemEventStatement("device.request", null, { device_request_id: id, client_id: clientID, client_name: clientName, scope }, at, undefined, audited, origin);
  let userCode = randomUserCode();
  for (let attempt = 1; ; attempt++) {
    try {
      await config.store.batch([
        statement(
          "INSERT INTO device_codes (id, device_code_hash, user_code_hash, client_id, client_name, scope, created_at, expires_at, interval_seconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [id, deviceHash, await userCodeHash(config, userCode), clientID, clientName, scope, at, new Date(now.getTime() + seconds * 1000).toISOString(), INTERVAL_SECONDS]
        ),
        event
      ]);
      break;
    } catch (error) {
      // WHY: a code another request holds, which a few in 2^34 make unlikely but not impossible, is drawn again.
      if (attempt === 3 || !config.store.isUniqueViolation(error, "device_codes")) throw error;
      userCode = randomUserCode();
    }
  }
  return tokenJSON({
    device_code: deviceCode,
    user_code: formatUserCode(userCode),
    verification_uri: `${config.appOrigin}${DEVICE_PAGE}`,
    verification_uri_complete: `${config.appOrigin}${devicePageFor(formatUserCode(userCode))}`,
    expires_in: seconds,
    interval: INTERVAL_SECONDS
  });
}

/** A request read for a poll, with the name and organization of its agent once an approval made one. */
type PolledRequest = DeviceRequest & { agent_name: string | null; agent_organization_id: string | null };

/** An approval whose second write, which makes the agent and keeps its key's terms, has landed. */
type ApprovedRequest = PolledRequest & { agent_id: string; agent_name: string; key_scope: KeyScope; decided_by: string };

const isApproved = (row: PolledRequest): row is ApprovedRequest =>
  row.status === "approved" && row.agent_id !== null && row.agent_name !== null && row.key_scope !== null && row.decided_by !== null;

/**
 * The approved request's key, made for its agent in the write that marks the request issued, so its secret is in
 * this one response and nowhere else. A request already issued, or whose agent or its sponsor was disabled since,
 * gets none.
 */
async function issueKey(config: Config, row: ApprovedRequest, now: Date): Promise<Response> {
  const at = now.toISOString();
  const limits: KeyLimits | undefined = row.key_limits === null ? undefined : JSON.parse(row.key_limits);
  const key = await keyStatement(
    config.store,
    { principalID: row.agent_id, name: row.agent_name, scope: row.key_scope, canActAs: false, createdBy: row.decided_by, expiresAt: row.key_expires_at, limits },
    at,
    (id) => ({ sql: "EXISTS (SELECT 1 FROM device_codes WHERE id = ? AND key_id = ?)", values: [row.id, id] })
  );
  const actor = { id: row.agent_id, kind: "agent", organizationID: row.agent_organization_id, sponsorID: row.decided_by, keyID: key.id };
  const detail = { device_request_id: row.id, agent_id: row.agent_id, api_key_id: key.id, scope: row.key_scope, ...(limits ? { restrictions: limits } : {}) };
  const audited = await recordsAudit(config.store);
  const made = { sql: "EXISTS (SELECT 1 FROM api_keys WHERE id = ?)", values: [key.id] };
  const [{ changes }] = await config.store.batch([
    statement(
      `UPDATE device_codes SET status = 'issued', key_id = ?, issued_at = ? WHERE id = ? AND status = 'approved'
       AND EXISTS (SELECT 1 FROM principals a JOIN principals s ON s.id = a.sponsor_id WHERE a.id = device_codes.agent_id AND a.disabled_at IS NULL AND s.disabled_at IS NULL)`,
      [key.id, at, row.id]
    ),
    key.statement,
    principalEventStatement(actor, "device.issue", { ...detail, client_id: row.client_id }, at, audited, made),
    // The record every key gets when it is made, by the agent here, whose sponsor approved it.
    principalEventStatement(actor, "key.create", { ...detail, name: row.agent_name }, at, audited, made)
  ]);
  if (changes === 0) {
    const current = await config.store.first<{ status: DeviceStatus }>("SELECT status FROM device_codes WHERE id = ?", [row.id]);
    return current?.status === "issued" ? oauthError("invalid_grant", "This device code was already used") : oauthError("access_denied", "The agent was disabled before it got its key");
  }
  const expiresIn = row.key_expires_at === null ? {} : { expires_in: Math.max(0, Math.floor((Date.parse(row.key_expires_at) - now.getTime()) / 1000)) };
  return tokenJSON({ access_token: key.secret, token_type: "Bearer", scope: scopeOf(row.key_scope), ...expiresIn, key_id: key.id, agent_id: row.agent_id });
}

/** The device code grant at /oauth/token (RFC 8628 §3.4 and §3.5), for the client the code was issued to. */
export async function exchangeDeviceCode(config: Config, params: URLSearchParams, clientID: string, now: Date): Promise<Response> {
  if (!(await deviceEnabled(config))) return oauthError("not_enabled", NOT_AVAILABLE, 503);
  const code = params.get("device_code");
  if (!code) return oauthError("invalid_request", "device_code is required");
  const row = await config.store.first<PolledRequest>(
    "SELECT d.*, a.name AS agent_name, a.organization_id AS agent_organization_id FROM device_codes d LEFT JOIN principals a ON a.id = d.agent_id WHERE d.device_code_hash = ?",
    [await sha256Hex(code)]
  );
  if (!row || row.client_id !== clientID) return oauthError("invalid_grant", "This device code is unknown, or was issued to another client");
  const at = now.toISOString();
  if (row.status === "issued") return oauthError("invalid_grant", "This device code was already used");
  if (row.status === "denied") return oauthError("access_denied", "The person declined");
  if (row.expires_at <= at) return oauthError("expired_token", "This device code has expired; start again");
  const due = new Date(now.getTime() - row.interval_seconds * 1000).toISOString();
  const polled = await config.store.run("UPDATE device_codes SET polled_at = ? WHERE id = ? AND (polled_at IS NULL OR polled_at <= ?)", [at, row.id, due]);
  if (polled.changes === 0) {
    await config.store.run("UPDATE device_codes SET interval_seconds = interval_seconds + ?, polled_at = ? WHERE id = ?", [SLOW_DOWN_SECONDS, at, row.id]);
    const interval = row.interval_seconds + SLOW_DOWN_SECONDS;
    return tokenJSON({ error: "slow_down", error_description: `Poll at most every ${interval} seconds`, interval }, 400);
  }
  // WHY: an approval records its agent in a second write, and until that lands there is nothing to issue.
  return isApproved(row) ? issueKey(config, row, now) : oauthError("authorization_pending", "The person has not answered yet");
}

/**
 * Disables the agent of each approval that expired before its device came for the key, which would otherwise hold
 * its roles with no key and nothing to give it one, and deletes requests a day after they expire.
 */
export async function pruneDeviceCodes(config: Config, now: Date): Promise<Record<string, unknown>> {
  if (!(await deviceEnabled(config))) return { skipped: "migration 0031_device_login.sql is not applied" };
  const at = now.toISOString();
  const stranded = await config.store.query<{ id: string; agent_id: string; name: string }>(
    "SELECT d.id, d.agent_id, a.name FROM device_codes d JOIN principals a ON a.id = d.agent_id WHERE d.status = 'approved' AND d.expires_at <= ? AND a.disabled_at IS NULL",
    [at]
  );
  const audited = await recordsAudit(config.store);
  const disabled = stranded.flatMap((row) => [
    ...disableAgentStatements([row.agent_id], at),
    systemEventStatement(
      "agent.disable",
      null,
      { agent_id: row.agent_id, name: row.name, reason: "its device login expired before the device came for its key", device_request_id: row.id },
      at,
      { sql: "EXISTS (SELECT 1 FROM principals WHERE id = ? AND disabled_at = ?)", values: [row.agent_id, at] },
      audited
    )
  ]);
  const results = await config.store.batch([...disabled, statement("DELETE FROM device_codes WHERE expires_at <= ?", [new Date(now.getTime() - KEEP_MS).toISOString()])]);
  return { stranded: stranded.length, requests: results.at(-1)?.changes ?? 0 };
}

export const PRUNE_DEVICE_CODES: Job = { name: "prune-device-codes", budgetMs: 5_000, run: pruneDeviceCodes };
