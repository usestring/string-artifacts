import { keysPage, refuse, unseenRefusal } from "./access";
import type { Visibility } from "./artifacts";
import { actsForItself, type Caller } from "./auth";
import type { Config } from "./config";
import { badRequest, forbidden, notFound } from "./errors";
import { getKey, getPrincipal, isLiveKey, listKeys, listKeysWhere, type ApiKeyListing, type ApiKeyRow, type KeyScope, type Principal } from "./identity";
import { keyLimitsFor, keyName, mintKeyForAgent, mintRecordedKey, revokeKeyStatements } from "./keys";
import { keyRestrictions, OPENNESS, type KeyLimits, type KeyRestrictions } from "./restrictions";
import { findAgent, ownOrSponsored, summarizePrincipal, type PrincipalSummary } from "./sharing";

/** An API key or OAuth connection as list_keys shows it: never its secret. */
export type KeySummary = {
  id: string;
  name: string;
  prefix: string;
  /** oauth for an OAuth connection, whose client holds tokens instead of a key. */
  kind: "key" | "oauth";
  scope: KeyScope;
  /** Null for a key its scope alone limits. */
  restrictions: KeyRestrictions | null;
  holder: PrincipalSummary;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  /** The key the call came with. */
  current: boolean;
};

/** What create_key asks for. A limit left undefined takes the calling key's. */
export type KeyRequest = {
  name: string;
  scope: KeyScope;
  expiresAt: string | null;
  tools?: string[] | null;
  maxVisibility?: Visibility;
  projects?: string[] | null;
  artifacts?: string[] | null;
  /** An agent the caller sponsors, which the key acts as; undefined for a key that acts as the caller. */
  agentID?: string;
};

function summarize(row: ApiKeyListing, caller: Caller): KeySummary {
  let restrictions: KeyRestrictions | null = null;
  try {
    restrictions = row.restrictions ? keyRestrictions(row.scope, row.restrictions) : null;
  } catch {
    // An unreadable row is refused whenever it is used; listing it says nothing more about it.
  }
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    kind: row.kind ?? "key",
    scope: row.scope,
    restrictions,
    holder: summarizePrincipal({ id: row.principal_id, kind: row.principal_kind as Principal["kind"], name: row.principal_name, email: row.principal_email }),
    created_at: row.created_at,
    expires_at: row.expires_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
    current: row.id === caller.key?.id
  };
}

async function keySummary(config: Config, caller: Caller, id: string): Promise<KeySummary> {
  const [row] = await listKeysWhere(config.store, "k.id = ?", [id]);
  return summarize(row, caller);
}

/**
 * Keys are a person's, made for themselves or their agents, and sit outside every project: an agent, a service, a
 * service acting for someone and a key limited to projects or artifacts manage none through a key. The Agents page
 * and /admin still do.
 */
async function assertManagesKeys(config: Config, caller: Caller, action: string): Promise<void> {
  const refusal =
    caller.principal.kind !== "user"
      ? forbidden(`Only a person manages API keys; ${caller.principal.kind === "agent" ? "the person who made this agent manages its keys" : "a service's are managed"} at ${keysPage(config, caller)}`)
      : !actsForItself(caller)
        ? forbidden("A service acting for someone cannot manage their API keys")
        : unseenRefusal(caller, { type: "org", id: caller.viewer.organizationID });
  if (refusal) await refuse(config, caller, action, refusal);
}

/**
 * The scope, limits and expiry a new key gets: what was asked, each limit left out taken from the key making it, and
 * a refusal for anything wider than that key, so a key, leaked or not, never makes one that does more than it does.
 * The changes the making key holds for a person's review, the new one holds too.
 */
async function narrowed(config: Config, caller: Caller, maker: ApiKeyRow | null, request: KeyRequest): Promise<{ scope: KeyScope; expiresAt: string | null; limits: KeyLimits }> {
  const held = caller.key?.restrictions;
  const wider: string[] = [];
  if (request.scope === "write" && caller.scope !== "write") wider.push("write access");
  // Every key may call whoami, so naming it adds nothing.
  const asked = request.tools?.filter((tool) => tool !== "whoami");
  let tools = asked ?? null;
  if (held?.tools) {
    if (asked === undefined || asked === null) tools = held.tools;
    else wider.push(...asked.filter((tool) => !held.tools?.includes(tool)).map((tool) => `the tool ${tool}`));
  }
  let cap: Visibility | null = request.maxVisibility ?? null;
  if (held?.max_visibility) {
    if (cap === null) cap = held.max_visibility;
    else if (OPENNESS[cap] > OPENNESS[held.max_visibility]) wider.push(`${cap} pages`);
  }
  let expiresAt = request.expiresAt;
  if (maker?.expires_at) {
    if (expiresAt === null) expiresAt = maker.expires_at;
    else if (expiresAt > maker.expires_at) wider.push(`a life past ${maker.expires_at}, when this key expires`);
  }
  if (wider.length > 0) await refuse(config, caller, "key.create", forbidden(`A key cannot make one that does more than it does; this one would add ${wider.join(", ")}`));
  // Public is the widest a page gets, so a cap there is no cap.
  const limits: KeyLimits = {
    tools,
    max_visibility: cap === "public" ? null : cap,
    projects: request.projects ?? null,
    ...(request.artifacts ? { artifacts: request.artifacts } : {}),
    ...(held?.review ? { review: held.review } : {})
  };
  return { scope: request.scope, expiresAt, limits };
}

/**
 * Makes a key that acts as the caller, or as an agent the caller sponsors, as the Agents page does, never wider than
 * the key the call came with. The secret is returned once.
 */
export async function createKey(config: Config, caller: Caller, request: KeyRequest): Promise<{ key: KeySummary; secret: string }> {
  await assertManagesKeys(config, caller, "key.create");
  if (caller.key?.quotaPublishesPerDay != null) {
    await refuse(config, caller, "key.create", forbidden(`This API key's publishes have a daily quota, which a key it made would not have; make keys at ${keysPage(config, caller)}`));
  }
  const name = keyName(request.name);
  if (request.agentID === undefined && !caller.canPublish) {
    await refuse(config, caller, "key.create", forbidden("Only someone who may publish makes a key that acts as them; make one for an agent of yours instead"));
  }
  if (request.agentID !== undefined && request.projects) throw badRequest("projects limits only a key that acts as you; an agent's roles are its limit");
  if (request.agentID !== undefined && request.artifacts) throw badRequest("artifacts limits only a key that acts as you; an agent's roles are its limit");
  const maker = caller.key ? await getKey(config.store, caller.key.id) : null;
  const { scope, expiresAt, limits } = await narrowed(config, caller, maker, request);
  const limited = limits.tools !== null || limits.max_visibility !== null || limits.projects !== null || limits.artifacts || limits.review ? limits : undefined;
  const checked = await keyLimitsFor(config, caller, limited, request.agentID === undefined);
  const now = new Date().toISOString();
  const key = { name, scope, canActAs: false, createdBy: caller.principal.id, expiresAt, limits: checked };
  if (request.agentID === undefined) {
    const { id, secret } = await mintRecordedKey(config, caller, caller.principal, { ...key, principalID: caller.principal.id }, now);
    return { key: await keySummary(config, caller, id), secret };
  }
  const agent = await findAgent(config, caller, request.agentID, true);
  const minted = await mintKeyForAgent(config, caller, agent, key, now);
  return { key: await keySummary(config, caller, minted.id), secret: minted.secret };
}

/** The keys and OAuth connections that act as the caller, or as an agent the caller sponsors, live ones first. */
export async function listOwnKeys(config: Config, caller: Caller, options: { agentID?: string; includeRevoked: boolean }): Promise<{ keys: KeySummary[] }> {
  await assertManagesKeys(config, caller, "key.read");
  const holder = options.agentID === undefined ? caller.principal.id : (await findAgent(config, caller, options.agentID)).id;
  const now = new Date().toISOString();
  const rows = await listKeys(config.store, holder);
  return { keys: rows.filter((row) => options.includeRevoked || isLiveKey(row, now)).map((row) => summarize(row, caller)) };
}

/** Revokes a key or OAuth connection that acts as the caller or as an agent they sponsor, the calling key included. */
export async function revokeOwnKey(config: Config, caller: Caller, keyID: string): Promise<{ key: KeySummary }> {
  await assertManagesKeys(config, caller, "key.revoke");
  const row = await getKey(config.store, keyID);
  const holder = row && (await getPrincipal(config.store, row.principal_id));
  if (!row || row.revoked_at !== null || !ownOrSponsored(caller, holder)) {
    return refuse(config, caller, "key.revoke", notFound("key"), { api_key_id: keyID });
  }
  await config.store.batch(revokeKeyStatements(config, caller, row, holder, new Date().toISOString()));
  return { key: await keySummary(config, caller, row.id) };
}
