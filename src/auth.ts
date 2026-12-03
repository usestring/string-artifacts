import type { ExecutionContext } from "./cloudflare.types";
import { TEAM, type Config } from "./config";
import { randomID } from "./crypto_helpers";
import { forbidden, HTTPError, unauthorized } from "./errors";
import { recordsAudit, type CallOrigin } from "./events";
import type { Surface } from "./provenance";
import {
  ACCESS_TOKEN_PREFIX,
  API_KEY_PREFIX,
  assertUser,
  getHolder,
  getKey,
  getKeyBySecret,
  getPrincipal,
  getSessionHolder,
  claimAdminVersion,
  isLiveKey,
  touchKey,
  type ApiKeyRow,
  type KeyScope,
  type Membership,
  type Principal
} from "./identity";
import { claimTermsVersion, isAdminByEmail } from "./login/admin_rule";
import { getKeyByAccessToken, mcpResource } from "./oauth/tokens";
import { keyRestrictions, type KeyRestrictions } from "./restrictions";

/**
 * staff are the people the admin rule names, customer anyone else who signs in, service the accounts of
 * systems such as a helpdesk bot, agent an agent instance a person made.
 */
export type Role = "staff" | "customer" | "service" | "agent";

/** Who is looking, and the organization whose org and public artifacts they see: the team for staff and services. */
export type Viewer = { id: string; role: Role; organizationID: string | null };

/**
 * Who a request speaks for. `principal` owns what it creates and decides what it can see; `actor`
 * made the call. They differ only when a service key with delegation sends X-Act-As.
 */
export type Caller = {
  principal: Principal;
  actor: Principal;
  scope: KeyScope;
  surface: Surface;
  /** The principal's role for this request. */
  role: Role;
  viewer: Viewer;
  isAdmin: boolean;
  canPublish: boolean;
  /** The API key the call came with; null for a browser session. */
  key: CallerKey | null;
  /** An agent's sponsor, as the caller they would be: the agent never exceeds them. Null for anyone else. */
  sponsor: Caller | null;
  /** Where the call came from, for its events; null until migration 0011 adds the columns that hold it. */
  origin: CallOrigin | null;
  /**
   * Admin of the team: as the admin rule makes it in a browser session, or as a person acting for themselves whom
   * their membership makes one.
   */
  organizationAdmin: boolean;
};

/** quotaPublishesPerDay is the key's own daily publish quota; null takes the configured default. restrictions are read once per request. */
export type CallerKey = { id: string; name: string; quotaPublishesPerDay: number | null; restrictions: KeyRestrictions };

/**
 * Whether the caller acts for itself, as every caller does but a service acting for a person through X-Act-As,
 * which gets neither the admin role their membership gives nor any role a grant on an organization gives them.
 */
export function actsForItself(caller: Caller): boolean {
  return caller.actor.id === caller.principal.id;
}

/** What a share made as an owner records in its event's `override`, and its notification to the page's owner too. */
export const OWNER_OVERRIDE = "owner";

/**
 * Whether the caller is an owner: an admin of the team whom AUTH_OWNERS names, as a person through
 * their own session or key. An agent, a service acting for them with X-Act-As, and someone named who is not an admin
 * there are not.
 */
export function isOwner(config: Config, caller: Caller): boolean {
  const email = caller.principal.email?.toLowerCase();
  return caller.principal.kind === "user" && actsForItself(caller) && caller.organizationAdmin && !!email && config.auth.owners.includes(email);
}

export const SESSION_COOKIE = "__Host-artifacts_session";
export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** adminByClaim is a browser session whose sign-in the rule's current claim: terms made an admin. */
export function roleOf(config: Config, principal: Principal, adminByClaim = false): Role {
  if (principal.kind === "service" || principal.kind === "agent") return principal.kind;
  return adminByClaim || isAdminByEmail(config.auth, principal.email) ? "staff" : "customer";
}

/**
 * Services and admins named by email see as members of the team; everyone else as a member of the organization
 * they act in, the team or none. A claim-made admin keeps their own, so the content host, which has no session,
 * decides alike.
 */
export function viewerOf(config: Config, principal: Principal, organizationID: string | null, adminByClaim = false): Viewer {
  const role = roleOf(config, principal, adminByClaim);
  // An agent acts in the organization it was made in; it holds only its grants there, which access.ts decides.
  if (role === "agent") return { id: principal.id, role, organizationID: principal.organization_id };
  const atHome = principal.kind === "service" || isAdminByEmail(config.auth, principal.email);
  return { id: principal.id, role, organizationID: atHome ? TEAM.id : organizationID };
}

export function buildCaller(
  config: Config,
  principal: Principal,
  actor: Principal,
  scope: KeyScope,
  surface: Surface,
  organizationID: string | null,
  key: CallerKey | null = null,
  adminByClaim = false,
  sponsor: Principal | null = null
): Caller {
  const viewer = viewerOf(config, principal, organizationID, adminByClaim);
  const { role } = viewer;
  const sponsorCaller = role === "agent" && sponsor ? buildCaller(config, sponsor, sponsor, scope, surface, sponsor.organization_id) : null;
  // WHY: admin powers stay with a browser session, so no API key, leaked or delegated, carries them.
  const isAdmin = surface === "browser" && role === "staff";
  return {
    principal,
    actor,
    scope,
    surface,
    role,
    viewer,
    isAdmin,
    // WHY: with MEMBERS_PUBLISH off, signing up does not let anyone host pages on the instance's domain.
    // A claim-made admin is left out: their keys cannot carry the claim, so a key they made could not publish.
    // An agent publishes only if the person who made it could.
    canPublish:
      actor.kind === "service" ||
      (role === "agent" ? sponsorCaller?.canPublish === true : config.membersPublish || isAdminByEmail(config.auth, principal.email)),
    key,
    sponsor: sponsorCaller,
    origin: null,
    organizationAdmin: isAdmin
  };
}

const headerValue = (request: Request, name: string, max: number) =>
  request.headers.get(name)?.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) || null;

/** cf-connecting-ip is the client's address as Cloudflare, or server.ts behind TRUST_PROXY, saw it. */
export async function callOrigin(config: Config, request: Request): Promise<CallOrigin | null> {
  if (!(await recordsAudit(config.store))) return null;
  const ip = headerValue(request, "cf-connecting-ip", 64);
  return {
    requestID: headerValue(request, "cf-ray", 64) ?? randomID("req"),
    ip: ip === "unknown" ? null : ip,
    userAgent: headerValue(request, "user-agent", 512),
    clientName: headerValue(request, "x-client-name", 100)
  };
}

/**
 * `caller` with what its request adds: where it came from, and the admin role that `memberships`, read with
 * the principal, give a person acting for themselves in the organization they act in.
 */
export async function forRequest(config: Config, caller: Caller, request: Request, memberships: readonly Membership[] = []): Promise<Caller> {
  return { ...withMembership(caller, memberships), origin: await callOrigin(config, request) };
}

/** `caller` with the admin role a person acting for themselves holds, among `memberships`, in the team. */
export function withMembership(caller: Caller, memberships: readonly Membership[]): Caller {
  const self = caller.principal.kind === "user" && actsForItself(caller);
  const admin = self && memberships.some((membership) => membership.role === "admin" && membership.organization_id === caller.viewer.organizationID);
  return { ...caller, organizationAdmin: caller.organizationAdmin || admin };
}

/**
 * A person as they act for themselves, with the admin role their membership gives them: whom a notification is
 * checked as, and who decides a review request. Null for anyone but a live person.
 */
export async function personCaller(config: Config, principalID: string): Promise<Caller | null> {
  const holder = await getHolder(config.store, principalID);
  const principal = holder?.principal;
  if (!holder || !principal || principal.kind !== "user" || principal.disabled_at) return null;
  return withMembership(buildCaller(config, principal, principal, "write", "rest", principal.organization_id), holder.memberships);
}

/** What a call knows of the key it came with; its restrictions are read once, here. */
export function callerKeyOf(key: ApiKeyRow): CallerKey {
  return { id: key.id, name: key.name, quotaPublishesPerDay: key.quota_publishes_per_day ?? null, restrictions: keyRestrictions(key.scope, key.restrictions) };
}

export function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return null;
}

export async function getSessionCaller(config: Config, request: Request): Promise<Caller | null> {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const holder = await getSessionHolder(config.store, token, new Date().toISOString());
  if (!holder) return null;
  const { principal } = holder;
  const version = claimAdminVersion(token);
  const adminByClaim = version !== null && version === claimTermsVersion(config.auth.adminRule);
  return forRequest(config, buildCaller(config, principal, principal, "write", "browser", principal.organization_id, null, adminByClaim), request, holder.memberships);
}

/**
 * The live key a bearer secret is: an API key, or at /mcp an OAuth access token, which is its connection's key. A
 * token's audience is the MCP endpoint it was issued for (RFC 8707), never the REST API beside it.
 */
async function assertBearerKey(config: Config, secret: string | undefined, surface: "rest" | "mcp", now: string): Promise<{ key: ApiKeyRow; viaOAuth: boolean }> {
  if (secret?.startsWith(ACCESS_TOKEN_PREFIX)) {
    if (surface !== "mcp") throw unauthorized(`An OAuth access token works only at ${mcpResource(config)}; the REST API takes an API key`);
    const key = await getKeyByAccessToken(config, secret, now);
    if (!key || !isLiveKey(key, now)) throw unauthorized("This access token is unknown, expired or revoked; refresh it or connect again");
    return { key, viaOAuth: true };
  }
  if (!secret?.startsWith(API_KEY_PREFIX)) {
    throw unauthorized(`Send an API key as "Authorization: Bearer ${API_KEY_PREFIX}…"; create one at ${config.appOrigin}/agents`);
  }
  const key = await getKeyBySecret(config.store, secret);
  // WHY: a connection's row holds a key hash only because every key row does; its client holds tokens instead.
  if (!key || key.kind === "oauth" || !isLiveKey(key, now)) throw unauthorized("This API key is unknown, revoked or expired");
  return { key, viaOAuth: false };
}

/** A live key's holder as its calls act: with an agent's sponsor, and the key with its restrictions. */
type KeyHolding = { holder: Principal; memberships: Membership[]; sponsor: Principal | null; scope: KeyScope; key: CallerKey };

/** Whom a live key acts as; null when its holder, or an agent's sponsor, is disabled. */
async function keyHolding(config: Config, key: ApiKeyRow): Promise<KeyHolding | null> {
  const held = await getHolder(config.store, key.principal_id);
  const holder = held?.principal;
  if (!held || !holder || holder.disabled_at) return null;
  // WHY: an agent stops with its sponsor, even one disabled before agents were disabled with them.
  const sponsor = holder.kind === "agent" && holder.sponsor_id ? await getPrincipal(config.store, holder.sponsor_id) : null;
  if (holder.kind === "agent" && (!sponsor || sponsor.disabled_at)) return null;
  const callerKey = callerKeyOf(key);
  return {
    holder,
    memberships: held.memberships,
    sponsor,
    scope: callerKey.restrictions.read_only ? "read" : "write",
    key: callerKey
  };
}

/** The caller a key is when it names no one else to act for. */
function holderCaller(config: Config, holding: KeyHolding, surface: Surface, request: Request): Promise<Caller> {
  const { holder, scope, key, sponsor, memberships } = holding;
  return forRequest(config, buildCaller(config, holder, holder, scope, surface, holder.organization_id, key, false, sponsor), request, memberships);
}

/**
 * Whom a view token minted for a key reads as on the content origin: the key's holder, as an MCP call with the key
 * that names no one else is, checked again on every request; null once the key is revoked or expired, or once its
 * holder, or an agent's sponsor, is disabled.
 */
export async function viewTokenCaller(config: Config, keyID: string, principalID: string, request: Request): Promise<Caller | null> {
  const key = await getKey(config.store, keyID);
  if (!key || key.principal_id !== principalID || !isLiveKey(key, new Date().toISOString())) return null;
  // WHY: a key whose stored restrictions cannot be read is refused, which a reader sees as any refusal.
  const holding = await keyHolding(config, key).catch((error: unknown) => {
    if (error instanceof HTTPError) return null;
    throw error;
  });
  return holding && holderCaller(config, holding, "mcp", request);
}

/** Bearer API keys and OAuth access tokens only: never a cookie or query string, so neither is sent ambiently. */
export async function assertKeyCaller(config: Config, request: Request, ctx: ExecutionContext, surface: "rest" | "mcp"): Promise<Caller> {
  const secret = (request.headers.get("authorization") ?? "").match(/^Bearer\s+(\S+)$/i)?.[1];
  const now = new Date();
  const { key, viaOAuth } = await assertBearerKey(config, secret, surface, now.toISOString());
  // WHY: a connection acts only as whom its person chose at consent, so a client may not name anyone else, whatever its key allows.
  if (viaOAuth && request.headers.has("x-act-as")) throw forbidden("X-Act-As is refused on an OAuth connection");
  const holding = await keyHolding(config, key);
  if (!holding) throw unauthorized("This API key belongs to a disabled account");
  ctx.waitUntil(touchKey(config.store, key.id, now));

  const actAs = request.headers.get("x-act-as")?.trim();
  if (!actAs) return holderCaller(config, holding, surface, request);
  if (!key.can_act_as) throw forbidden("This API key may not act for other people (X-Act-As)");
  // WHY: a service publishes for whoever asked it, customers included.
  if (!EMAIL.test(actAs)) throw forbidden("X-Act-As must be an email address");
  const person = await assertUser(config.store, actAs, "", now.toISOString());
  if (person.disabled_at) throw forbidden(`${person.email} is disabled`);
  // WHY: X-Act-As lends only the person's own place: the team once they signed in or were invited, none once an admin removed them.
  return forRequest(config, buildCaller(config, person, holding.holder, holding.scope, surface, person.organization_id, holding.key), request);
}
