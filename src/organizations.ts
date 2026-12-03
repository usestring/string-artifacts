import { authorize, refuse, type Action } from "./access";
import type { Visibility } from "./artifacts";
import { buildCaller, EMAIL, forRequest, roleOf, viewerOf, type Caller } from "./auth";
import { TEAM, type Config } from "./config";
import { decodeCursor, pageOf } from "./cursor";
import { badRequest, conflict, HTTPError, notEnabled, notFound, oneOf } from "./errors";
import { artifactIn, eventStatement } from "./events";
import {
  assertUser,
  deleteSessionsOf,
  displayName,
  getUserByEmail,
  listKeysWhere,
  listPrincipals,
  listSponsoredAgents,
  ORGANIZATION_ID,
  recordsMembers,
  SYSTEM_PRINCIPAL_ID,
  type ApiKeyListing,
  type Principal
} from "./identity";
import { revokeKey, revokeKeyStatements } from "./keys";
import { projectChainSQL, projectRef, type ChainColumns, type ProjectRef } from "./projects";
import { disableAgents, revokeGrantStatements, summarizePrincipal, type LiveGrant, type PrincipalRef, type PrincipalSummary } from "./sharing";
import { statement, type Statement, type Value } from "./store/store";

export const MEMBER_ROLES = ["member", "admin"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export const parseMemberRole = (value: unknown): MemberRole => oneOf(MEMBER_ROLES, value, "role");

export async function assertOrganizationsEnabled(config: Config): Promise<void> {
  if (!(await recordsMembers(config.store))) {
    throw notEnabled("Teams are not enabled yet: this server's database is waiting for migration 0011_organizations_audit.sql");
  }
}

export type MembershipRow = { organization_id: string; role: MemberRole; invited_by: string | null; removed_at: string | null };

/** Every membership the person with `email` holds or held, which a sign-in reads once; null before migration 0011. */
export async function membershipsAtSignIn(config: Config, email: string): Promise<MembershipRow[] | null> {
  if (!(await recordsMembers(config.store))) return null;
  return config.store.query<MembershipRow>(
    `SELECT m.organization_id, m.role, m.invited_by, m.removed_at FROM organization_members m JOIN principals p ON p.id = m.principal_id
     WHERE p.kind = 'user' AND p.email = ?`,
    [email.toLowerCase()]
  );
}

/**
 * The organization a sign-in records on the person: `team`, unless an admin removed them from it; else the one a live
 * invite put them in, if any.
 */
export function organizationAtSignIn(team: string, memberships: MembershipRow[] | null): string | null {
  if (memberships === null || !memberships.some((row) => row.organization_id === team && row.removed_at !== null)) return team;
  return memberships.find((row) => row.removed_at === null && row.invited_by !== null)?.organization_id ?? null;
}

/**
 * After a sign-in recorded `user`: makes them a member of the team, its admin when the admin rule's email terms name
 * them, and records it. A role an admin set stays, since a sign-in only ever raises it to admin. An admin role a claim
 * gave is not stored: claims are read at each sign-in, and their session carries it.
 */
export async function recordMembership(config: Config, request: Request, user: Principal, adminByClaim: boolean, memberships: MembershipRow[] | null, now: string): Promise<void> {
  if (memberships === null) return;
  const viewer = viewerOf(config, user, user.organization_id, adminByClaim);
  const organizationID = viewer.organizationID;
  const role: MemberRole = roleOf(config, user) === "staff" ? "admin" : "member";
  const current = memberships.find((row) => row.organization_id === organizationID);
  const joining = organizationID !== null && !current;
  const name = organizationID === TEAM.id ? TEAM.name : undefined;
  const statements: Statement[] = [];
  if (joining) {
    statements.push(
      statement(`INSERT INTO organizations (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO ${name ? "UPDATE SET name = excluded.name" : "NOTHING"}`, [
        organizationID,
        name ?? organizationID,
        now
      ]),
      statement("INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (organization_id, principal_id) DO NOTHING", [
        organizationID,
        user.id,
        role,
        now
      ])
    );
  } else if (organizationID !== null && current?.removed_at === null) {
    if (role === "admin" && current.role !== "admin") {
      statements.push(statement("UPDATE organization_members SET role = 'admin' WHERE organization_id = ? AND principal_id = ? AND removed_at IS NULL", [organizationID, user.id]));
    }
    if (name) statements.push(statement("UPDATE organizations SET name = ? WHERE id = ? AND name <> ?", [name, organizationID, name]));
  }
  if (joining) {
    const caller = await forRequest(config, buildCaller(config, user, user, "write", "browser", user.organization_id, null, adminByClaim), request);
    statements.push(eventStatement(caller, "member.join", null, { organization_id: organizationID, principal_id: user.id, role }, now));
  }
  if (statements.length > 0) await config.store.batch(statements);
}

/** An organization a caller was authorized on, which the functions that take one read without checking again. */
export type OrganizationSummary = { id: string; name: string };

/** The organization's row, unless it has one, keeping the one it has. */
export function organizationRowStatement(organization: OrganizationSummary, now: string): Statement {
  return statement("INSERT INTO organizations (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING", [organization.id, organization.name, now]);
}

/** The organization a tool or page acts on, the one named or else the caller's own, once the caller may do `action` there. */
export async function authorizeOrganization(config: Config, caller: Caller, action: Action, requested?: string, doing?: string): Promise<OrganizationSummary> {
  await assertOrganizationsEnabled(config);
  if (requested !== undefined && requested !== TEAM.id) throw badRequest(`organization_id is ${TEAM.id} here, or left out`);
  const id = requested ?? caller.viewer.organizationID;
  if (id === null) throw badRequest("You belong to no team");
  if (!ORGANIZATION_ID.test(id)) throw badRequest("organization_id must be a team id");
  await authorize(config, caller, action, { type: "org", id }, doing ? { doing } : {});
  const row = await config.store.first<{ name: string }>("SELECT name FROM organizations WHERE id = ?", [id]);
  return { id, name: row?.name ?? id };
}

/**
 * Whom the admin rule makes an admin of the team. Their role and their membership are the rule's, not the team's to
 * change: those it names by email act in the team whatever is recorded.
 */
function adminByRule(config: Config, principal: Principal, organizationID: string): boolean {
  const viewer = viewerOf(config, principal, principal.organization_id);
  return viewer.role === "staff" && viewer.organizationID === organizationID;
}

export type Member = {
  principal: PrincipalSummary;
  role: MemberRole;
  /** The admin rule makes them an admin here, whatever role is set. */
  admin_by_rule: boolean;
  invited_by: string | null;
  joined_at: string;
  disabled: boolean;
};

type MemberRow = Principal & { member_role: MemberRole; joined_at: string; inviter: string | null };

const MEMBER_SELECT = `SELECT p.*, m.role AS member_role, m.created_at AS joined_at, COALESCE(NULLIF(i.name, ''), i.email) AS inviter
  FROM organization_members m JOIN principals p ON p.id = m.principal_id LEFT JOIN principals i ON i.id = m.invited_by
  WHERE m.organization_id = ? AND m.removed_at IS NULL`;

function summarizeMember(config: Config, row: MemberRow, organizationID: string): Member {
  return {
    principal: summarizePrincipal(row),
    role: row.member_role,
    admin_by_rule: adminByRule(config, row, organizationID),
    invited_by: row.inviter,
    joined_at: row.joined_at,
    disabled: row.disabled_at !== null
  };
}

/** Everyone in an authorized organization, by name. */
export async function membersOf(config: Config, organization: OrganizationSummary): Promise<Member[]> {
  const rows = await config.store.query<MemberRow>(`${MEMBER_SELECT} ORDER BY LOWER(COALESCE(NULLIF(p.name, ''), p.email)), p.id`, [organization.id]);
  return rows.map((row) => summarizeMember(config, row, organization.id));
}

/** Everyone in the organization, for its admins. */
export async function listMembers(config: Config, caller: Caller, requested?: string): Promise<{ organization: OrganizationSummary; members: Member[] }> {
  const organization = await authorizeOrganization(config, caller, "members", requested);
  return { organization, members: await membersOf(config, organization) };
}

/** A live member of the organization, by email or id; anyone else is a 404 that names the organization. */
async function findMember(config: Config, organization: OrganizationSummary, ref: PrincipalRef): Promise<MemberRow> {
  const row = await config.store.first<MemberRow>(`${MEMBER_SELECT} AND p.kind = 'user' AND ${"email" in ref ? "p.email = ?" : "p.id = ?"}`, [
    organization.id,
    "email" in ref ? ref.email.toLowerCase() : ref.principal_id
  ]);
  if (!row) throw new HTTPError(404, `${"email" in ref ? ref.email : ref.principal_id} is not a member of ${organization.name}`);
  return row;
}

export type Invitation = { organizationID?: string; email: string; role: MemberRole };

/**
 * Makes a person, by email, a member of the organization, with a row of their own if they have never signed
 * in. A disabled account is refused.
 */
export async function inviteMember(config: Config, caller: Caller, input: Invitation): Promise<Member> {
  const organization = await authorizeOrganization(config, caller, "manage", input.organizationID, "Inviting people to this team");
  const email = input.email.trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 254) throw badRequest("email must be an email address");
  const where = { organization_id: organization.id, email };
  const existing = await getUserByEmail(config.store, email);
  if (existing) {
    const live = await config.store.first<{ organization_id: string }>("SELECT organization_id FROM organization_members WHERE principal_id = ? AND removed_at IS NULL", [
      existing.id
    ]);
    if (live?.organization_id === organization.id) throw conflict(`${email} is already a member of ${organization.name}`);
    if (existing.disabled_at) return refuse(config, caller, "member.invite", conflict(`${email} cannot be invited: their account is disabled`), where);
  }
  const now = new Date().toISOString();
  const person = existing ?? (await assertUser(config.store, email, "", now));
  await config.store.batch([
    // An admin by the rule may manage an organization no sign-in has given a row yet.
    organizationRowStatement(organization, now),
    statement(
      `INSERT INTO organization_members (organization_id, principal_id, role, invited_by, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (organization_id, principal_id) DO UPDATE SET role = excluded.role, invited_by = excluded.invited_by, created_at = excluded.created_at, removed_at = NULL`,
      [organization.id, person.id, input.role, caller.principal.id, now]
    ),
    statement("UPDATE principals SET organization_id = ? WHERE id = ? AND organization_id IS NULL", [organization.id, person.id]),
    eventStatement(caller, "member.invite", null, { organization_id: organization.id, principal_id: person.id, email, role: input.role }, now)
  ]);
  const joined = { ...person, organization_id: person.organization_id ?? organization.id };
  return summarizeMember(config, { ...joined, member_role: input.role, joined_at: now, inviter: displayName(caller.principal.name, caller.principal.email, caller.principal.id) }, organization.id);
}

export type RoleChange = { organizationID?: string; principal: PrincipalRef; role: MemberRole };

/** Makes a member an admin of the organization, or a member again. Nobody changes their own role, so an organization keeps an admin. */
export async function setMemberRole(config: Config, caller: Caller, input: RoleChange): Promise<Member> {
  const organization = await authorizeOrganization(config, caller, "manage", input.organizationID, "Changing roles in this team");
  const person = await findMember(config, organization, input.principal);
  if (person.id === caller.principal.id) throw badRequest("You cannot change your own role; another admin of the team can");
  if (adminByRule(config, person, organization.id)) throw badRequest(`${summarizePrincipal(person).name} is an admin by the instance's admin rule (AUTH_ADMIN_RULE), whatever role is set here`);
  if (person.member_role !== input.role) {
    const now = new Date().toISOString();
    await config.store.batch([
      statement("UPDATE organization_members SET role = ? WHERE organization_id = ? AND principal_id = ? AND removed_at IS NULL", [input.role, organization.id, person.id]),
      eventStatement(caller, "member.role", null, { organization_id: organization.id, principal_id: person.id, role: input.role, previous_role: person.member_role }, now)
    ]);
  }
  return summarizeMember(config, { ...person, member_role: input.role }, organization.id);
}

export type Removal = {
  organization_id: string;
  principal: PrincipalSummary;
  removed: true;
  grants_revoked: number;
  keys_revoked: number;
  agents_disabled: number;
  sessions_ended: number;
};

/**
 * Takes a member out of the organization and leaves them nothing there: every role they and their agents
 * hold on it and on its projects and artifacts, their keys, the agents they made in it and their sessions.
 * What they own stays theirs until an admin transfers it. Nobody removes themselves, nor an admin by rule.
 */
export async function removeMember(config: Config, caller: Caller, input: { organizationID?: string; principal: PrincipalRef }): Promise<Removal> {
  const organization = await authorizeOrganization(config, caller, "manage", input.organizationID, "Removing people from this team");
  const person = await findMember(config, organization, input.principal);
  if (person.id === caller.principal.id) throw badRequest("You cannot remove yourself; another admin of the team can");
  if (adminByRule(config, person, organization.id)) {
    throw badRequest(`${summarizePrincipal(person).name} is an admin here by the instance's admin rule (AUTH_ADMIN_RULE); change the rule first, or disable them on /admin`);
  }
  const id = organization.id;
  const [agents, grants, keys] = await Promise.all([
    listSponsoredAgents(config.store, person.id),
    config.store.query<LiveGrant>(
      `SELECT id, principal_id, resource_type, resource_id, role FROM grants
       WHERE (principal_id = ? OR principal_id IN (SELECT id FROM principals WHERE kind = 'agent' AND sponsor_id = ?)) AND revoked_at IS NULL AND (
         (resource_type = 'org' AND resource_id = ?)
         OR (resource_type = 'project' AND resource_id IN (SELECT id FROM projects WHERE organization_id = ?))
         OR (resource_type = 'artifact' AND resource_id IN (SELECT id FROM artifacts WHERE organization_id = ?)))`,
      [person.id, person.id, id, id, id]
    ),
    config.store.query<{ id: string; name: string }>("SELECT id, name FROM api_keys WHERE principal_id = ? AND revoked_at IS NULL", [person.id])
  ]);
  const agentsHere = agents.filter((agent) => agent.organization_id === id && !agent.disabled_at);
  const now = new Date().toISOString();
  const reason = { reason: "member removed" };
  const statements: Statement[] = [
    statement("UPDATE organization_members SET removed_at = ? WHERE organization_id = ? AND principal_id = ? AND removed_at IS NULL", [now, id, person.id]),
    statement("UPDATE principals SET organization_id = NULL WHERE id = ? AND organization_id = ?", [person.id, id]),
    ...grants.flatMap((grant) => revokeGrantStatements(caller, grant, now, reason)),
    ...keys.flatMap((key) => revokeKeyStatements(config, caller, key, person, now, reason)),
    ...disableAgents(caller, agentsHere, "sponsor removed from the team", now)
  ];
  const sessions = statements.push(deleteSessionsOf(person.id)) - 1;
  statements.push(
    eventStatement(caller, "member.remove", null, { organization_id: id, principal_id: person.id, email: person.email }, now, {
      sql: "EXISTS (SELECT 1 FROM organization_members WHERE organization_id = ? AND principal_id = ? AND removed_at = ?)",
      values: [id, person.id, now]
    })
  );
  const results = await config.store.batch(statements);
  return {
    organization_id: id,
    principal: summarizePrincipal(person),
    removed: true,
    grants_revoked: grants.length,
    keys_revoked: keys.length,
    agents_disabled: agentsHere.length,
    sessions_ended: results[sessions].changes
  };
}

/** The keys that act in the organization, over k (api_keys) and p (principals): its members' own, its agents' and its services'. */
function keysIn(organizationID: string): { sql: string; values: Value[] } {
  return {
    sql: `((p.kind = 'user' AND EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id = ? AND m.principal_id = p.id AND m.removed_at IS NULL))
      OR (p.kind = 'agent' AND p.organization_id = ?) OR (p.kind = 'service' AND p.id <> ?))`,
    values: [organizationID, organizationID, SYSTEM_PRINCIPAL_ID]
  };
}

/** Every key that acts in an authorized organization. */
export function keysOf(config: Config, organization: OrganizationSummary): Promise<ApiKeyListing[]> {
  const keys = keysIn(organization.id);
  return listKeysWhere(config.store, keys.sql, keys.values);
}

/** The service accounts, which act in the team. */
export function servicesOf(config: Config): Promise<Principal[]> {
  return listPrincipals(config.store, "service");
}

/** Revokes one of the keys that act in the caller's organization. */
export async function revokeOrganizationKey(config: Config, caller: Caller, keyID: string): Promise<void> {
  const organization = await authorizeOrganization(config, caller, "manage", undefined, "Revoking keys in this team");
  const keys = keysIn(organization.id);
  const key = await config.store.first<{ principal_id: string }>(
    `SELECT k.principal_id FROM api_keys k JOIN principals p ON p.id = k.principal_id WHERE k.id = ? AND ${keys.sql}`,
    [keyID, ...keys.values]
  );
  if (!key) throw new HTTPError(404, `No key ${keyID} acts in ${organization.name}`);
  await revokeKey(config, caller, keyID, key.principal_id);
}

export type OrganizationProject = { id: string; path: string; made_by: string | null; created_at: string };

/** Every live project of an authorized organization, by path, with who made it. */
export async function projectsOf(config: Config, organization: OrganizationSummary): Promise<OrganizationProject[]> {
  const chain = projectChainSQL("p.id");
  const rows = await config.store.query<ChainColumns & { id: string; created_at: string; maker: string | null }>(
    `SELECT p.id, p.created_at, COALESCE(NULLIF(c.name, ''), c.email) AS maker, ${chain.columns}
     FROM projects p LEFT JOIN principals c ON c.id = p.created_by ${chain.joins}
     WHERE p.organization_id = ? AND p.deleted_at IS NULL LIMIT 1000`,
    [organization.id]
  );
  return rows
    .map((row) => ({ id: row.id, path: projectRef(row)?.path ?? row.id, made_by: row.maker, created_at: row.created_at }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

export type OrganizationArtifact = {
  id: string;
  title: string;
  visibility: Visibility;
  owner: PrincipalSummary;
  project: ProjectRef | null;
  updated_at: string;
};

/**
 * Every live artifact of an authorized organization, newest first, as metadata: its admins see what it
 * holds and who owns it, which opens none of it.
 */
export async function artifactsOf(
  config: Config,
  organization: OrganizationSummary,
  options: { ownerEmail?: string; limit: number; cursor?: string }
): Promise<{ artifacts: OrganizationArtifact[]; next_cursor: string | null }> {
  const chain = projectChainSQL("a.project_id");
  const clauses = ["a.organization_id = ?", "a.deleted_at IS NULL"];
  const values: Value[] = [organization.id];
  if (options.ownerEmail) {
    clauses.push("o.email = ?");
    values.push(options.ownerEmail.trim().toLowerCase());
  }
  if (options.cursor) {
    const [updatedAt, id] = decodeCursor(options.cursor);
    clauses.push("(a.updated_at < ? OR (a.updated_at = ? AND a.id < ?))");
    values.push(updatedAt, updatedAt, id);
  }
  const rows = await config.store.query<ChainColumns & { id: string; title: string; visibility: Visibility; updated_at: string; owner_id: string } & Pick<Principal, "kind" | "name" | "email">>(
    `SELECT a.id, a.title, a.visibility, a.updated_at, a.owner_id, o.kind, o.name, o.email, ${chain.columns}
     FROM artifacts a JOIN principals o ON o.id = a.owner_id ${chain.joins}
     WHERE ${clauses.join(" AND ")} ORDER BY a.updated_at DESC, a.id DESC LIMIT ?`,
    [...values, options.limit + 1]
  );
  const { page, next_cursor } = pageOf(rows, options.limit, (row) => [row.updated_at, row.id]);
  return {
    artifacts: page.map((row) => ({
      id: row.id,
      title: row.title,
      visibility: row.visibility,
      owner: summarizePrincipal({ id: row.owner_id, kind: row.kind, name: row.name, email: row.email }),
      project: projectRef(row),
      updated_at: row.updated_at
    })),
    next_cursor
  };
}

/**
 * Gives an artifact of the caller's organization whose owner left it, removed, disabled or gone to another,
 * to one of its members. Its link, versions, visibility and folder stay. Someone still in the organization
 * shares or gives their own pages themselves, and an admin never takes one, so an organization's admin
 * still opens no one's private page.
 */
export async function transferArtifact(config: Config, caller: Caller, artifactID: string, to: PrincipalRef): Promise<void> {
  const organization = await authorizeOrganization(config, caller, "manage", undefined, "Transferring this team's artifacts");
  const [found, member] = await Promise.allSettled([
    config.store.first<Principal & { artifact_organization: string | null }>(
      "SELECT o.*, a.organization_id AS artifact_organization FROM artifacts a JOIN principals o ON o.id = a.owner_id WHERE a.id = ? AND a.deleted_at IS NULL",
      [artifactID]
    ),
    findMember(config, organization, to)
  ]);
  if (found.status === "rejected") throw found.reason;
  const current = found.value;
  if (!current || current.artifact_organization !== organization.id) throw notFound();
  if (member.status === "rejected") throw member.reason;
  const owner = member.value;
  if (owner.id === current.id) return;
  if (owner.disabled_at) throw badRequest(`${summarizePrincipal(owner).name} is disabled`);
  if (owner.id === caller.principal.id) {
    throw badRequest("An admin cannot take someone else's page; give it to another member, who can share it with you");
  }
  const acting = current.kind === "agent" ? current.organization_id : viewerOf(config, current, current.organization_id).organizationID;
  if (!current.disabled_at && acting === organization.id) {
    throw conflict(`${summarizePrincipal(current).name} is still in ${organization.name}: only the pages of someone who left are transferred, and they can share their own`);
  }
  const now = new Date().toISOString();
  const [moved] = await config.store.batch([
    statement("UPDATE artifacts SET owner_id = ?, updated_by = ?, updated_at = ? WHERE id = ? AND owner_id = ? AND deleted_at IS NULL", [
      owner.id,
      caller.actor.id,
      now,
      artifactID,
      current.id
    ]),
    eventStatement(caller, "artifact.transfer", artifactID, { from: current.id, to: owner.id, principal_id: owner.id }, now, artifactIn(artifactID, { where: "owner_id = ? AND updated_at = ?", values: [owner.id, now] }))
  ]);
  if (moved.changes === 0) throw conflict("The page changed while it was being transferred; try again");
}
