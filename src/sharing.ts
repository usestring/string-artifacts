import {
  accessTo,
  atLeast,
  authorize,
  deny,
  forgetGrants,
  grantKey,
  grantsEnabled,
  heldGrants,
  keyLimited,
  LIVE_GRANT,
  lower,
  NO_GRANTS,
  NOUNS,
  ownOrganization,
  readOnlyRefusal,
  refuse,
  RESOURCE_TYPES,
  ROLES,
  unseenRefusal,
  type Access,
  type Action,
  type GrantRole,
  type HeldGrants,
  type Resource,
  type ResourceType,
  type Via
} from "./access";
import { artifactResource, getLiveArtifact, getLiveArtifacts, hold, listArtifactsWithAccess } from "./artifacts";
import { actsForItself, EMAIL, isOwner, OWNER_OVERRIDE, type Caller } from "./auth";
import type { Config } from "./config";
import { randomID } from "./crypto_helpers";
import { badRequest, forbidden, notEnabled, notFound, oneOf } from "./errors";
import { eventStatement } from "./events";
import {
  AGENT_TYPES,
  assertUser,
  disableAgentStatements,
  displayName,
  getPrincipal,
  getUserByEmail,
  insertAgent,
  listSponsoredAgents,
  ORGANIZATION_ID,
  SYSTEM_PRINCIPAL_ID,
  type AgentType,
  type Principal
} from "./identity";
import { oauthEnabled } from "./oauth/tokens";
import { getLiveProject, getLiveProjects, listProjectOutline, pathOfProject, projectResource } from "./projects";
import { CONTROL } from "./provenance";
import { shareReview, type Approval, type PendingReview, type Replay } from "./reviews";
import { statement, type Statement } from "./store/store";
import { creationTime } from "./time";

const MAX_AGENT_NAME = 100;

export async function assertGrantsEnabled(config: Config): Promise<void> {
  if (!(await grantsEnabled(config))) {
    throw notEnabled("Sharing and agents are not enabled yet: this server's database is waiting for migration 0009_principals_grants.sql");
  }
}

export const parseRole = (value: unknown): GrantRole => oneOf(ROLES, value, "role");

export const parseResourceType = (value: unknown): ResourceType => oneOf(RESOURCE_TYPES, value, "resource_type");

/** A person by email, made if they have never signed in, as X-Act-As does; anyone else by id. */
export type PrincipalRef = { email: string } | { principal_id: string };

export function parsePrincipalRef(value: unknown): PrincipalRef {
  const fields = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  const email = fields?.email;
  const id = fields?.principal_id;
  if (typeof email === "string" && email && id === undefined) {
    if (!EMAIL.test(email.trim())) throw badRequest("principal.email must be an email address");
    return { email: email.trim() };
  }
  if (typeof id === "string" && id && email === undefined) return { principal_id: id };
  throw badRequest("principal must be { email } for a person, or { principal_id } for an agent, a service or a person");
}

export function parseExpiry(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  const at = typeof value === "string" ? new Date(value) : null;
  // WHY: past 9999 toISOString() starts with "+", and expiries compare as strings.
  if (!at || Number.isNaN(at.getTime()) || at.getTime() <= Date.now() || at.getUTCFullYear() > 9999) {
    throw badRequest("expires_at must be a time in the future, such as 2026-12-31T00:00:00Z");
  }
  return at.toISOString();
}

type Found = { resource: Resource; name: string };

async function loadResource(config: Config, type: ResourceType, id: string): Promise<Found | null> {
  if (type === "artifact") {
    const artifact = await getLiveArtifact(config, id);
    return artifact && { resource: artifactResource(artifact), name: artifact.title };
  }
  if (type === "project") {
    const project = await getLiveProject(config, id);
    return project && { resource: projectResource(project), name: pathOfProject(project) };
  }
  return ORGANIZATION_ID.test(id) ? { resource: { type: "org", id }, name: id } : null;
}

type Target = Found & { grants: HeldGrants; access: Access | null };

/** What `action` is about, and the caller's access to it: a not-found, recorded as that action, when it cannot see it, as everywhere. */
export async function findTarget(config: Config, caller: Caller, action: Action, type: ResourceType, id: string): Promise<Target> {
  const [found, grants] = await Promise.all([loadResource(config, type, id), heldGrants(config, caller)]);
  if (!found) throw notFound(NOUNS[type]);
  const access = accessTo(caller, found.resource, grants);
  const unseen = access ? null : unseenRefusal(caller, found.resource);
  if (unseen) await deny(config, caller, action, found.resource, unseen, null);
  return { ...found, grants, access };
}

/** What the caller can pass on to an agent of its own: its role, without what an organization or a public link gives, which reaches what others made. */
function ownRole(caller: Caller, target: Target): GrantRole | null {
  return accessTo(caller, target.resource, target.grants, true)?.role ?? null;
}

/**
 * The most the caller can give on a resource of `type` when it holds `held`. A grant on an
 * organization stops at editor, since its admin role comes from membership, which its admins set on
 * /org, and someone who cannot publish gives viewer only.
 */
export function shareCeiling(caller: Caller, type: ResourceType, held: GrantRole | null): GrantRole | null {
  if (!held) return null;
  const ceiling = type === "org" ? lower(held, "editor") : held;
  return caller.canPublish ? ceiling : lower(ceiling, "viewer");
}

export async function findPrincipal(config: Config, ref: PrincipalRef): Promise<Principal | null> {
  if ("email" in ref) return getUserByEmail(config.store, ref.email);
  const principal = await getPrincipal(config.store, ref.principal_id);
  return principal && principal.id !== SYSTEM_PRINCIPAL_ID ? principal : null;
}

export type PrincipalSummary = { id: string; kind: Principal["kind"]; name: string; email: string | null };

/** Whether `principal` is the caller, or an agent the caller sponsors: theirs to take back what it holds. */
export const ownOrSponsored = (caller: Caller, principal: Principal | null): principal is Principal =>
  principal !== null && (principal.id === caller.principal.id || (principal.kind === "agent" && principal.sponsor_id === caller.principal.id));

export const summarizePrincipal = (principal: Pick<Principal, "id" | "kind" | "name" | "email">): PrincipalSummary => ({
  id: principal.id,
  kind: principal.kind,
  name: displayName(principal.name, principal.email, principal.id),
  email: principal.email
});

export type GrantSummary = {
  id: string;
  resource_type: ResourceType;
  resource_id: string;
  principal: PrincipalSummary;
  role: GrantRole;
  expires_at: string | null;
  granted_by: string | null;
  created_at: string;
};

type GrantRow = {
  id: string;
  resource_type: ResourceType;
  resource_id: string;
  role: GrantRole;
  expires_at: string | null;
  created_at: string;
  principal_id: string;
  principal_kind: Principal["kind"];
  principal_name: string;
  principal_email: string | null;
  granted_by_name: string | null;
};

const GRANT_SELECT = `SELECT g.id, g.resource_type, g.resource_id, g.role, g.expires_at, g.created_at, g.principal_id,
  p.kind AS principal_kind, p.name AS principal_name, p.email AS principal_email, COALESCE(NULLIF(b.name, ''), b.email) AS granted_by_name
  FROM grants g JOIN principals p ON p.id = g.principal_id LEFT JOIN principals b ON b.id = g.granted_by`;

function summarizeGrant(row: GrantRow): GrantSummary {
  return {
    id: row.id,
    resource_type: row.resource_type,
    resource_id: row.resource_id,
    principal: summarizePrincipal({ id: row.principal_id, kind: row.principal_kind, name: row.principal_name, email: row.principal_email }),
    role: row.role,
    expires_at: row.expires_at,
    granted_by: row.granted_by_name,
    created_at: row.created_at
  };
}

async function liveGrant(config: Config, principalID: string, type: ResourceType, id: string): Promise<GrantRow | null> {
  return config.store.first<GrantRow>(`${GRANT_SELECT} WHERE g.principal_id = ? AND g.resource_type = ? AND g.resource_id = ? AND ${LIVE_GRANT}`, [
    principalID,
    type,
    id,
    new Date().toISOString()
  ]);
}

export type ShareInput = {
  resourceType: ResourceType;
  resourceID: string;
  principal: PrincipalRef;
  role: GrantRole;
  expiresAt: string | null;
  /** Shares a page as its organization's owner, whatever role the caller holds on it: see ownerTarget. */
  asOwner?: boolean;
};

const NOT_OWNER = "as_owner is for owners only: an admin of its team whom AUTH_OWNERS names, through their own session or key";
const OTHER_ORGANIZATION = "An owner shares only the pages of the team they administer";

/**
 * A page an owner shares as its organization's owner: any page of the organization they administer, private ones they
 * hold no role on included, which is how an owner opens one, by sharing it with themselves. It is refused and recorded
 * for anyone else and for another organization's page, as missing when the caller cannot see it. The organization's
 * manage check refuses a read-only key and one limited to projects.
 */
async function ownerTarget(config: Config, caller: Caller, input: ShareInput): Promise<Target> {
  if (input.resourceType !== "artifact") throw badRequest("as_owner shares an artifact, not a project or a team");
  const [artifact, grants] = await Promise.all([getLiveArtifact(config, input.resourceID), heldGrants(config, caller)]);
  if (!artifact) throw notFound(NOUNS.artifact);
  const resource = artifactResource(artifact);
  const access = accessTo(caller, resource, grants);
  const owner = isOwner(config, caller);
  const organizationID = owner && artifact.organization_id === caller.viewer.organizationID ? artifact.organization_id : null;
  if (organizationID === null) {
    return deny(config, caller, "share", resource, access ? forbidden(owner ? OTHER_ORGANIZATION : NOT_OWNER) : notFound(NOUNS.artifact), access);
  }
  await authorize(config, caller, "manage", { type: "org", id: organizationID }, { doing: "Sharing a page as its team's owner" });
  return { resource, name: artifact.title, grants, access };
}

/**
 * Checks a share and returns its writes. An admin of the resource shares it with anyone; anyone
 * passes their own role, no more, to an agent they made. `known` skips the reads for what the caller
 * already holds, such as an agent made in the same write.
 */
type PreparedShare = { statements: Statement[]; grant: GrantSummary; name: string; resource: Resource; grantee: Principal; ownAgent: boolean };

/** What a caller already knows of a grantee: the principal, and its live grant on the resource (null for none). */
type Known = { grantee?: Principal; live?: Pick<GrantRow, "id" | "role"> | null };

async function prepareShare(config: Config, caller: Caller, input: ShareInput, known: Known = {}): Promise<PreparedShare> {
  const target = input.asOwner ? await ownerTarget(config, caller, input) : await findTarget(config, caller, "share", input.resourceType, input.resourceID);
  const { resource } = target;
  const found = known.grantee ?? (await findPrincipal(config, input.principal));
  if (!found && "principal_id" in input.principal) throw notFound("principal");
  if (found?.id === caller.principal.id && !input.asOwner) throw badRequest("You cannot share with yourself");
  if (found?.disabled_at) throw badRequest(`${summarizePrincipal(found).name} is disabled`);
  // ownerTarget decided an owner's share, which gives any grantee up to admin like a page admin's.
  const ownAgent = !input.asOwner && found?.kind === "agent" && found.sponsor_id === caller.principal.id;
  if (ownAgent) {
    const readOnly = readOnlyRefusal(caller, "share");
    if (readOnly) await deny(config, caller, "share", resource, readOnly, target.access);
  } else if (!input.asOwner) {
    await authorize(config, caller, "share", resource);
  }
  const ceiling = shareCeiling(caller, resource.type, ownAgent ? ownRole(caller, target) : "admin");
  if (!atLeast(ceiling, input.role)) {
    const most = ceiling ? `at most ${ceiling}` : "nothing";
    await deny(config, caller, "share", resource, forbidden(`You can give ${most} on this ${NOUNS[resource.type]}, not ${input.role}`), target.access);
  }

  const now = creationTime();
  // Someone never seen before gets a row only once sharing with them is allowed.
  const grantee = found ?? ("email" in input.principal ? await assertUser(config.store, input.principal.email, "", now) : null);
  if (!grantee) throw notFound("principal");
  const previous = known.live !== undefined ? known.live : await liveGrant(config, grantee.id, resource.type, input.resourceID);
  const id = randomID("grt");
  const statements = [
    statement("UPDATE grants SET revoked_at = ? WHERE principal_id = ? AND resource_type = ? AND resource_id = ? AND revoked_at IS NULL", [now, grantee.id, resource.type, input.resourceID]),
    statement("INSERT INTO grants (id, principal_id, resource_type, resource_id, role, granted_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
      id,
      grantee.id,
      resource.type,
      input.resourceID,
      input.role,
      caller.principal.id,
      now,
      input.expiresAt
    ]),
    eventStatement(
      caller,
      "grant.create",
      resource.type === "artifact" ? input.resourceID : null,
      {
        grant_id: id,
        resource_type: resource.type,
        resource_id: input.resourceID,
        principal_id: grantee.id,
        role: input.role,
        expires_at: input.expiresAt,
        ...(previous ? { replaces: previous.id, previous_role: previous.role } : {}),
        ...(input.asOwner ? { override: OWNER_OVERRIDE } : {})
      },
      now
    )
  ];
  const grant: GrantSummary = {
    id,
    resource_type: resource.type,
    resource_id: input.resourceID,
    principal: summarizePrincipal(grantee),
    role: input.role,
    expires_at: input.expiresAt,
    granted_by: displayName(caller.principal.name, caller.principal.email, caller.principal.id),
    created_at: now
  };
  return { statements, grant, name: target.name, resource, grantee, ownAgent };
}

/** A share that waits for review: who would get which role on what, and the request. */
export type HeldShare = Pick<GrantSummary, "resource_type" | "resource_id" | "principal" | "role" | "expires_at"> & { pending_review: PendingReview };

/**
 * Gives a person, an agent or a service a role on a resource, replacing the one it held. A role for someone outside
 * the resource's organization, where a key or a folder asks for review, waits as a review request; `approval` gives it.
 */
export async function shareResource(config: Config, caller: Caller, input: ShareInput, approval?: Approval): Promise<GrantSummary | HeldShare> {
  await assertGrantsEnabled(config);
  const { statements, grant, name, resource, grantee, ownAgent } = await prepareShare(config, caller, input);
  const organizationID = resource.type === "org" ? resource.id : resource.organization_id;
  const chain = resource.type === "org" ? [] : resource.chain;
  // An agent of the caller's own reaches nothing its maker cannot: no one new sees anything.
  const reasons = approval || ownAgent ? [] : await shareReview(config, caller, { grantee, organizationID, chain, resource });
  if (reasons.length > 0) {
    const replay: Replay = { call: "share", input: { ...input, principal: { principal_id: grantee.id } } };
    const projectID = resource.type === "project" ? resource.id : resource.type === "artifact" ? (resource.chain.at(-1)?.id ?? null) : null;
    const held = { change: "share" as const, resource: { type: resource.type, id: input.resourceID }, organizationID, projectID, version: null, visibility: null, base: null, title: name };
    const pending = await hold(config, caller, { ...held, replay, upload: null, reasons, granteeName: summarizePrincipal(grantee).name }, new Date().toISOString());
    const { resource_type, resource_id, principal, role, expires_at } = grant;
    return { resource_type, resource_id, principal, role, expires_at, pending_review: pending };
  }
  await config.store.batch([...(approval?.statements ?? []), ...statements]);
  return grant;
}

export type UnshareInput = { resourceType: ResourceType; resourceID: string; principal: PrincipalRef };

/** Checks an unshare and returns its writes, none when there is no live grant. Its holder can always leave, and an agent's sponsor can always take back what it holds; anyone else needs to administer the resource. */
async function prepareUnshare(config: Config, caller: Caller, input: UnshareInput, known: Known = {}): Promise<{ grantee: Principal | null; statements: Statement[] }> {
  const grantee = known.grantee ?? (await findPrincipal(config, input.principal));
  const theirs = ownOrSponsored(caller, grantee);
  if (theirs) {
    // A key limited to projects or artifacts leaves nothing outside them, even what is its own to leave.
    if (keyLimited(caller)) await findTarget(config, caller, "share", input.resourceType, input.resourceID);
    const readOnly = readOnlyRefusal(caller, "share");
    if (readOnly) await deny(config, caller, "share", { type: input.resourceType, id: input.resourceID }, readOnly, null);
  } else {
    const target = await findTarget(config, caller, "share", input.resourceType, input.resourceID);
    await authorize(config, caller, "share", target.resource, { doing: `Removing someone from this ${NOUNS[input.resourceType]}` });
  }
  const live = known.live !== undefined ? known.live : grantee ? await liveGrant(config, grantee.id, input.resourceType, input.resourceID) : null;
  if (!live || !grantee) return { grantee, statements: [] };
  const grant = { id: live.id, resource_type: input.resourceType, resource_id: input.resourceID, principal_id: grantee.id, role: live.role };
  return { grantee, statements: revokeGrantStatements(caller, grant, new Date().toISOString()) };
}

export type LiveGrant = { id: string; resource_type: ResourceType; resource_id: string; principal_id: string; role: GrantRole };

/** The writes that revoke a live grant and record it, the event only if this write revoked it. */
export function revokeGrantStatements(caller: Caller, grant: LiveGrant, now: string, detail: Record<string, unknown> = {}): Statement[] {
  return [
    statement("UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [now, grant.id]),
    eventStatement(
      caller,
      "grant.revoke",
      grant.resource_type === "artifact" ? grant.resource_id : null,
      { grant_id: grant.id, resource_type: grant.resource_type, resource_id: grant.resource_id, principal_id: grant.principal_id, role: grant.role, ...detail },
      now,
      { sql: "EXISTS (SELECT 1 FROM grants WHERE id = ? AND revoked_at = ?)", values: [grant.id, now] }
    )
  ];
}

export async function unshareResource(
  config: Config,
  caller: Caller,
  input: UnshareInput
): Promise<{ resource_type: ResourceType; resource_id: string; principal: PrincipalSummary | null; revoked: boolean }> {
  await assertGrantsEnabled(config);
  const { grantee, statements } = await prepareUnshare(config, caller, input);
  const result = { resource_type: input.resourceType, resource_id: input.resourceID, principal: grantee ? summarizePrincipal(grantee) : null };
  if (statements.length === 0) return { ...result, revoked: false };
  const [revoked] = await config.store.batch(statements);
  if (grantee?.id === caller.principal.id) forgetGrants(caller);
  return { ...result, revoked: revoked.changes > 0 };
}

/** Everyone a resource is shared with, for its admins; a read-only key may look too. */
export async function listGrants(
  config: Config,
  caller: Caller,
  type: ResourceType,
  id: string
): Promise<{ resource_type: ResourceType; resource_id: string; name: string; grants: GrantSummary[] }> {
  await assertGrantsEnabled(config);
  const target = await findTarget(config, caller, "grants", type, id);
  await authorize(config, caller, "grants", target.resource, { doing: `Seeing who this ${NOUNS[type]} is shared with` });
  const now = new Date().toISOString();
  const results = await config.store.query<GrantRow>(`${GRANT_SELECT} WHERE g.resource_type = ? AND g.resource_id = ? AND ${LIVE_GRANT} ORDER BY g.created_at, g.id`, [type, id, now]);
  return { resource_type: type, resource_id: id, name: target.name, grants: results.map(summarizeGrant) };
}

export type HeldGrant = { resource_type: ResourceType; resource_id: string; name: string; role: GrantRole; via: Via; expires_at: string | null };

/** Each live grant of `principalIDs`, with the name of what it is on; grants on what was deleted are left out. */
async function grantsOf(config: Config, principalIDs: string, values: string[]): Promise<(HeldGrant & { id: string; principal_id: string })[]> {
  const results = await config.store.query<HeldGrant & { id: string; principal_id: string; name: string | null }>(
    `SELECT g.id, g.principal_id, g.resource_type, g.resource_id, g.role, g.expires_at,
       CASE g.resource_type WHEN 'artifact' THEN a.title WHEN 'project' THEN p.name ELSE g.resource_id END AS name
     FROM grants g
     LEFT JOIN artifacts a ON g.resource_type = 'artifact' AND a.id = g.resource_id AND a.deleted_at IS NULL
     LEFT JOIN projects p ON g.resource_type = 'project' AND p.id = g.resource_id AND p.deleted_at IS NULL
     WHERE g.principal_id IN (${principalIDs}) AND ${LIVE_GRANT}
     ORDER BY CASE g.resource_type WHEN 'org' THEN 0 WHEN 'project' THEN 1 ELSE 2 END, name, g.id`,
    [...values, new Date().toISOString()]
  );
  return results.filter((row) => row.name !== null).map((row) => ({ ...row, via: "direct" as const }));
}

/**
 * What whoami reports: the role an organization's members get, then every grant the caller holds.
 * An agent's grants are what it can use now: each at most its sponsor's role on the same resource,
 * and none where its sponsor has none. A key limited to projects reports none outside them, and a
 * service acting for a person none on an organization, which it does not hold for them.
 */
export async function whoamiGrants(config: Config, caller: Caller): Promise<HeldGrant[]> {
  const own = ownOrganization(caller);
  const role = own === null ? null : accessTo(caller, { type: "org", id: own }, NO_GRANTS)?.role;
  const membership: HeldGrant[] = own === null || !role ? [] : [{ resource_type: "org", resource_id: own, name: own, role, via: "org", expires_at: null }];
  if (!(await grantsEnabled(config))) return membership;
  const direct = await grantsHeldBy(config, caller.principal.id);
  const held: HeldGrant[] = direct.filter((grant) => grant.resource_type !== "org" || actsForItself(caller)).map(({ id, ...grant }) => grant);
  if (!caller.sponsor && !keyLimited(caller)) return [...membership, ...held];
  const ids = (type: ResourceType) => held.filter((grant) => grant.resource_type === type).map((grant) => grant.resource_id);
  const [grants, artifacts, projects] = await Promise.all([heldGrants(config, caller), getLiveArtifacts(config, ids("artifact")), getLiveProjects(config, ids("project"))]);
  const resources = new Map<string, Resource>([
    ...artifacts.map((row): [string, Resource] => [grantKey("artifact", row.id), artifactResource(row)]),
    ...projects.map((project): [string, Resource] => [grantKey("project", project.id), projectResource(project)])
  ]);
  const usable: HeldGrant[] = [];
  for (const grant of held) {
    const resource: Resource | undefined = grant.resource_type === "org" ? { type: "org", id: grant.resource_id } : resources.get(grantKey(grant.resource_type, grant.resource_id));
    const access = resource && accessTo(caller, resource, grants);
    if (access) usable.push({ ...grant, role: lower(grant.role, access.role) });
  }
  return [...membership, ...usable];
}

export type AgentKey = {
  id: string;
  name: string;
  prefix: string;
  scope: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  /** Absent before migration 0020; oauth for an OAuth connection. */
  kind?: "key" | "oauth";
};

export type AgentSummary = {
  id: string;
  name: string;
  agent_type: string | null;
  organization_id: string | null;
  sponsor_id: string | null;
  created_at: string;
  disabled_at: string | null;
  keys: AgentKey[];
  grants: (HeldGrant & { id: string })[];
};

/** `holders` is SQL for the agents' ids, with its values. */
async function summarizeAgents(config: Config, agents: Principal[], holders: string, values: string[]): Promise<AgentSummary[]> {
  if (agents.length === 0) return [];
  const kind = (await oauthEnabled(config)) ? ", kind" : "";
  const [keys, grants] = await Promise.all([
    config.store.query<AgentKey & { principal_id: string }>(
      `SELECT principal_id, id, name, prefix, scope, created_at, last_used_at, expires_at, revoked_at${kind} FROM api_keys
       WHERE principal_id IN (${holders}) ORDER BY revoked_at IS NOT NULL, created_at DESC`,
      values
    ),
    grantsOf(config, holders, values)
  ]);
  return agents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    agent_type: agent.agent_type ?? null,
    organization_id: agent.organization_id,
    sponsor_id: agent.sponsor_id ?? null,
    created_at: agent.created_at,
    disabled_at: agent.disabled_at,
    keys: keys.filter((key) => key.principal_id === agent.id).map(({ principal_id, ...key }) => key),
    grants: grants.filter((grant) => grant.principal_id === agent.id).map(({ principal_id, ...grant }) => grant)
  }));
}

/** A person's agents sit outside every project, so a key limited to projects neither lists nor makes them. */
async function assertOutsideProjectsAllowed(config: Config, caller: Caller, action: string): Promise<void> {
  const outside = unseenRefusal(caller, { type: "org", id: caller.viewer.organizationID });
  if (outside) await refuse(config, caller, action, outside);
}

/** The agents the caller made, each with its keys and grants. */
export async function listAgents(config: Config, caller: Caller): Promise<{ agents: AgentSummary[] }> {
  await assertGrantsEnabled(config);
  await assertOutsideProjectsAllowed(config, caller, "agent.read");
  const agents = await listSponsoredAgents(config.store, caller.principal.id);
  return { agents: await summarizeAgents(config, agents, "SELECT id FROM principals WHERE sponsor_id = ?", [caller.principal.id]) };
}

/**
 * One of the caller's agents; an admin in the browser may also look at anyone's, but with `manage`
 * only the sponsor gets it, for giving it keys and roles. Anything else is a recorded not-found.
 */
export async function findAgent(config: Config, caller: Caller, id: string, manage = false): Promise<Principal> {
  await assertGrantsEnabled(config);
  const agent = await getPrincipal(config.store, id);
  const sponsor = agent?.kind === "agent" && agent.sponsor_id === caller.principal.id;
  if (!agent || agent.kind !== "agent" || !(sponsor || (caller.isAdmin && !manage))) {
    return refuse(config, caller, manage ? "agent.manage" : "agent.read", notFound("agent"), { agent_id: id });
  }
  return agent;
}

/** Every live grant a principal holds, with the name of what it is on. */
export async function grantsHeldBy(config: Config, principalID: string): Promise<(HeldGrant & { id: string })[]> {
  return (await grantsOf(config, "?", [principalID])).map(({ principal_id, ...grant }) => grant);
}

/** Who gave each live grant the caller holds on an artifact or a project, by grantKey. */
export async function sharersOf(config: Config, caller: Caller): Promise<Map<string, string>> {
  if (!(await grantsEnabled(config))) return new Map();
  const results = await config.store.query<{ resource_type: ResourceType; resource_id: string; granted_by: string; name: string | null; email: string | null }>(
    `SELECT g.resource_type, g.resource_id, g.granted_by, b.name, b.email FROM grants g JOIN principals b ON b.id = g.granted_by
     WHERE g.principal_id = ? AND g.resource_type IN ('artifact', 'project') AND ${LIVE_GRANT}`,
    [caller.principal.id, new Date().toISOString()]
  );
  return new Map(results.map((row) => [grantKey(row.resource_type, row.resource_id), displayName(row.name, row.email, row.granted_by)]));
}

export const parseAgentType = (value: unknown): AgentType => (value === undefined || value === null || value === "" ? "custom" : oneOf(AGENT_TYPES, value, "agent_type"));

/** A role to give an agent on a resource; null takes away the one it holds. */
export type AgentPick = { resourceType: ResourceType; resourceID: string; role: GrantRole | null };

/**
 * Checks an agent that the caller would sponsor, with `picks` as its first roles, and returns its writes, for a
 * caller that commits them in one batch once every pick is checked, so a refused one leaves nothing behind. It acts
 * in the caller's organization and is disabled with the caller. Only a person sponsors an agent, and only for
 * themselves, never through a service acting for them.
 */
export async function prepareAgent(
  config: Config,
  caller: Caller,
  input: { name: string; agentType: AgentType },
  picks: AgentPick[] = []
): Promise<{ agent: AgentSummary; statements: Statement[] }> {
  await assertGrantsEnabled(config);
  const why =
    readOnlyRefusal(caller, "manage")?.message ??
    (caller.principal.kind !== "user"
      ? "Only a person can make an agent"
      : !actsForItself(caller)
        ? "A service acting for someone cannot make agents for them"
        : null);
  if (why) await refuse(config, caller, "agent.create", forbidden(why));
  await assertOutsideProjectsAllowed(config, caller, "agent.create");
  const name = input.name.trim();
  if (!name || name.length > MAX_AGENT_NAME || CONTROL.test(name)) throw badRequest(`An agent's name is 1 to ${MAX_AGENT_NAME} characters, with no control characters`);
  const now = new Date().toISOString();
  const agent: Principal = {
    id: randomID("agt"),
    kind: "agent",
    email: null,
    name,
    organization_id: caller.viewer.organizationID,
    created_at: now,
    disabled_at: null,
    sponsor_id: caller.principal.id,
    agent_type: input.agentType
  };
  const granting: PreparedShare[] = [];
  for (const pick of picks) {
    if (pick.role) granting.push(await prepareShare(config, caller, { ...pick, role: pick.role, principal: { principal_id: agent.id }, expiresAt: null }, { grantee: agent, live: null }));
  }
  const statements = [
    insertAgent({ id: agent.id, name, agentType: input.agentType, sponsorID: caller.principal.id, organizationID: agent.organization_id, createdAt: now }),
    eventStatement(caller, "agent.create", null, { agent_id: agent.id, name, agent_type: input.agentType }, now),
    ...granting.flatMap((share) => share.statements)
  ];
  const summary: AgentSummary = {
    id: agent.id,
    name,
    agent_type: input.agentType,
    organization_id: agent.organization_id,
    sponsor_id: caller.principal.id,
    created_at: now,
    disabled_at: null,
    keys: [],
    grants: granting.map(({ grant, name }) => ({ id: grant.id, resource_type: grant.resource_type, resource_id: grant.resource_id, name, role: grant.role, via: "direct", expires_at: null }))
  };
  return { agent: summary, statements };
}

/** Makes the agent prepareAgent checks, in one write. */
export async function createAgent(config: Config, caller: Caller, input: { name: string; agentType: AgentType }, picks: AgentPick[] = []): Promise<AgentSummary> {
  const { agent, statements } = await prepareAgent(config, caller, input, picks);
  await config.store.batch(statements);
  return agent;
}

/**
 * Changes the roles of an agent the caller sponsors, `agent` from findAgent with `manage`, in one
 * write once every pick is checked. With `removing`, a pick of no role takes away what it held.
 */
export async function setAgentGrants(config: Config, caller: Caller, agent: Principal, picks: AgentPick[], removing: boolean): Promise<void> {
  const current = new Map((await grantsHeldBy(config, agent.id)).map((grant) => [grantKey(grant.resource_type, grant.resource_id), grant]));
  const statements: Statement[] = [];
  for (const pick of picks) {
    const live = current.get(grantKey(pick.resourceType, pick.resourceID)) ?? null;
    const target = { resourceType: pick.resourceType, resourceID: pick.resourceID, principal: { principal_id: agent.id } };
    const known = { grantee: agent, live };
    if (pick.role && pick.role !== live?.role) statements.push(...(await prepareShare(config, caller, { ...target, role: pick.role, expiresAt: null }, known)).statements);
    else if (!pick.role && live && removing) statements.push(...(await prepareUnshare(config, caller, target, known)).statements);
  }
  if (statements.length > 0) await config.store.batch(statements);
}

/** Disables agents and revokes their keys, recording each. */
export function disableAgents(caller: Caller, agents: Pick<Principal, "id" | "name">[], reason: string, now: string): Statement[] {
  return [
    ...disableAgentStatements(
      agents.map((agent) => agent.id),
      now
    ),
    ...agents.map((agent) => eventStatement(caller, "agent.disable", null, { agent_id: agent.id, name: agent.name, reason }, now))
  ];
}

/** `agent` from findAgent, or an admin's lookup. */
export async function disableAgent(config: Config, caller: Caller, agent: Principal): Promise<void> {
  if (agent.disabled_at) return;
  const reason = agent.sponsor_id === caller.principal.id ? "disabled by its sponsor" : "disabled by an admin";
  await config.store.batch(disableAgents(caller, [agent], reason, new Date().toISOString()));
}

/** One resource the caller could give an agent of its own a role on, and the most it could give. */
export type GrantOption = { resource_type: ResourceType; resource_id: string; label: string; max: GrantRole };

const MAX_OPTIONS = 100;

/**
 * What the agents page offers in its picker: the caller's organization, the projects and artifacts it
 * holds a role on that it can pass on, each with the most it can give. `folders` is the caller's
 * project outline, when the page reads it anyway.
 */
export async function grantOptions(config: Config, caller: Caller, folders = listProjectOutline(config, caller)): Promise<GrantOption[]> {
  const own = ownOrganization(caller);
  const [grants, outline, { items: mine }, { items: shared }] = await Promise.all([
    heldGrants(config, caller),
    folders,
    listArtifactsWithAccess(config, caller, { scope: "mine", limit: MAX_OPTIONS }, true),
    listArtifactsWithAccess(config, caller, { scope: "shared", limit: MAX_OPTIONS }, true)
  ]);
  const options: GrantOption[] = [];
  const offer = (resource_type: ResourceType, resource_id: string, label: string, held: GrantRole | null | undefined) => {
    const max = shareCeiling(caller, resource_type, held ?? null);
    if (max) options.push({ resource_type, resource_id, label, max });
  };
  if (own !== null) offer("org", own, "Your team: what its members can see", accessTo(caller, { type: "org", id: own }, grants)?.role);
  for (const project of outline.projects) {
    if (options.length >= MAX_OPTIONS) break;
    offer("project", project.id, pathOfProject(project), accessTo(caller, projectResource(project), grants, true)?.role);
  }
  for (const { artifact, access } of [...mine, ...shared]) offer("artifact", artifact.id, artifact.title, access?.role);
  return options;
}
