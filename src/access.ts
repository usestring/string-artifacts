import type { PublicMode, Visibility } from "./artifacts";
import { actsForItself, type Caller } from "./auth";
import type { Principal } from "./identity";
import type { Config } from "./config";
import { forbidden, HTTPError, notFound } from "./errors";
import { eventStatement } from "./events";
import { OPENNESS } from "./restrictions";
import type { Value } from "./store/store";

export const ROLES = ["viewer", "commenter", "editor", "admin"] as const;
export type GrantRole = (typeof ROLES)[number];

const RANK: Record<GrantRole, number> = { viewer: 1, commenter: 2, editor: 3, admin: 4 };

/** The role each action needs. Each role can do everything the roles below it can. */
const NEEDS = {
  read: "viewer",
  favorite: "viewer",
  subscribe: "viewer",
  comment: "commenter",
  retract: "viewer",
  release: "viewer",
  resolve: "editor",
  publish: "editor",
  edit: "editor",
  claim: "editor",
  verify: "editor",
  restore: "editor",
  fork: "editor",
  file: "editor",
  share: "admin",
  grants: "admin",
  visibility: "admin",
  links: "admin",
  list_links: "admin",
  embed: "admin",
  delete: "admin",
  restore_from_trash: "admin",
  purge: "admin",
  move: "admin",
  manage: "admin",
  moderate: "admin",
  template: "admin",
  members: "admin",
  audit: "admin",
  analytics: "admin",
  share_analytics: "admin",
  export: "admin",
  import: "admin",
  state_read: "viewer",
  state_write: "viewer",
  state_export: "editor",
  state_import: "editor",
  page_errors: "editor",
  state_rules: "admin",
  data_write: "editor",
  review: "admin",
  webhooks: "admin",
  list_webhooks: "admin"
} as const satisfies Record<string, GrantRole>;
export type Action = keyof typeof NEEDS;

/** Actions that change what a page serves, or a knowledge entry's claim and verification, which MEMBERS_PUBLISH can take from people who are not admins. */
const PUBLISHING = new Set<Action>(["publish", "edit", "claim", "verify", "restore", "fork", "import", "data_write"]);

/** What a read-only key may still do: nothing here changes anything. */
const READS = new Set<Action>(["read", "grants", "list_links", "members", "audit", "state_read", "state_export", "page_errors", "analytics", "list_webhooks"]);

const DOING: Record<Action, string> = {
  read: "Opening this {}",
  favorite: "Starring this {}",
  subscribe: "Subscribing to this {}",
  comment: "Commenting on this {}",
  retract: "Changing your comment on this {}",
  release: "Releasing your claim on this {}",
  resolve: "Resolving someone else's comments on this {}",
  publish: "Publishing to this {}",
  edit: "Editing this {}",
  claim: "Claiming this {}",
  verify: "Verifying this {}",
  restore: "Restoring a version of this {}",
  fork: "Forking this {}",
  file: "Adding to this {}",
  share: "Sharing this {}",
  grants: "Seeing who has access to this {}",
  visibility: "Changing the visibility of this {}",
  links: "Managing the links of this {}",
  list_links: "Managing the links of this {}",
  embed: "Changing where this {} is embedded",
  delete: "Deleting this {}",
  restore_from_trash: "Restoring this {} from the trash",
  purge: "Deleting this {} for good",
  move: "Moving this {}",
  manage: "Changing this {}",
  moderate: "Managing the comments on this {}",
  template: "Changing whether this {} is a template",
  members: "Seeing the members of this {}",
  audit: "Reading the audit log of this {}",
  analytics: "Reading the analytics of this {}",
  share_analytics: "Choosing who sees the analytics of this {}",
  export: "Exporting this {}",
  import: "Importing into this {}",
  state_read: "Reading the saved data of this {}",
  state_write: "Saving data to this {}",
  state_export: "Exporting the saved data of this {}",
  state_import: "Importing saved data into this {}",
  page_errors: "Reading the errors of this {}",
  state_rules: "Changing who reads and saves data on this {}",
  data_write: "Changing the data files of this {}",
  review: "Reviewing changes to this {}",
  webhooks: "Managing the webhooks of this {}",
  list_webhooks: "Seeing the webhooks of this {}"
};

export const RESOURCE_TYPES = ["org", "project", "artifact"] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];

export const NOUNS = { org: "team", project: "project", artifact: "artifact" } as const satisfies Record<ResourceType, string>;

/** How a role was come by: owning the resource, a grant on it, a project above it, its organization, or a public link. */
export type Via = "owner" | "direct" | "project" | "org" | "public";
/** `grant` is the grantKey of the grant that gave the role, when one did. */
export type Access = { role: GrantRole; via: Via; grant?: string };

/** One project of a chain, from the top level down, and who created it. */
export type ChainLink = { id: string; owner: string | null };

export const COMMENTS_MODES = ["off", "org", "shared", "link"] as const;
export type CommentsMode = (typeof COMMENTS_MODES)[number];
export const COMMENTS_NOT_ENABLED = "Comments are not enabled yet: this server's database is waiting for migration 0014_comments.sql";

/** Who besides an artifact's editors reads, or writes, its shared saved state. */
export const STATE_RULES = ["editors", "org", "viewers"] as const;
export type StateRule = (typeof STATE_RULES)[number];
/** A shared collection, or the caller's own area. */
export const STATE_SCOPES = ["shared", "private"] as const;
export type StateScope = (typeof STATE_SCOPES)[number];
/** `local_storage` is where the page's localStorage is saved: each viewer's own area, or the shared collections. */
export type StateRules = { read: StateRule; write: StateRule; local_storage: StateScope };
export const STATE_NOT_ENABLED = "Saved state is not enabled yet: this server's database is waiting for migration 0025_artifact_state.sql";
export const LOCAL_STORAGE_NOT_ENABLED = "Saving localStorage to the shared collections is not enabled yet: this server's database is waiting for migration 0036_local_storage.sql";
const STATE_OFF = "Saved state is off on this artifact";

export type ArtifactResource = {
  type: "artifact";
  id: string;
  owner_id: string;
  /** An admin removed the owner from the artifact's organization, so owning it gives them nothing until it is transferred. */
  owner_removed?: boolean;
  visibility: Visibility;
  organization_id: string | null;
  /** The projects the artifact is filed under, from the top level down to its own. */
  chain: ChainLink[];
  /** Whether a public artifact opens for everyone by its id, or only through its live share link. */
  public_mode: PublicMode;
  /** The request came through a live share link of the artifact. */
  linked?: boolean;
  /** Who may comment besides those with the commenter role, once read: see commentRefusal. */
  comments?: CommentsMode;
  /** The saved state a state action reaches, and who besides its editors may: see stateRefusal. */
  state?: { rules: StateRules | null; scope: StateScope };
};

export type ProjectResource = {
  type: "project";
  id: string;
  organization_id: string;
  /** From the top level down to the project itself. */
  chain: ChainLink[];
  /** The organization's General project, where its members publish by default. */
  general: boolean;
};

/** An organization; a null id is a caller's own space when they have no organization. */
export type OrgResource = { type: "org"; id: string | null };

export type Resource = ArtifactResource | ProjectResource | OrgResource;

/**
 * The caller's live grants by `grantKey`, and an agent's sponsor's; `enabled` is false until
 * migration 0009 makes the grants table. `analytics` holds the `grantKey` of each artifact and project whose
 * owner let the caller read its analytics, after migration 0033.
 */
export type HeldGrants = { enabled: boolean; roles: Map<string, GrantRole>; analytics?: Set<string>; sponsor?: HeldGrants };

export const NO_GRANTS: HeldGrants = { enabled: false, roles: new Map() };

export const LIVE_GRANT = "g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > ?)";

export const grantKey = (type: ResourceType, id: string) => `${type}:${id}`;

export function grantsEnabled(config: Config): Promise<boolean> {
  return config.store.hasTable("grants");
}

const held = new WeakMap<Caller, Promise<HeldGrants>>();

/** Read at a request's first check and kept for the rest of it, so a grant revoked or expired a moment ago no longer counts from the next request. */
export function heldGrants(config: Config, caller: Caller | null): Promise<HeldGrants> {
  if (!caller) return Promise.resolve(NO_GRANTS);
  let grants = held.get(caller);
  if (!grants) {
    grants = readGrants(config, caller);
    held.set(caller, grants);
  }
  return grants;
}

/** After a call changes the caller's own grants, so the rest of the request reads them again. */
export function forgetGrants(caller: Caller): void {
  held.delete(caller);
}

async function readGrants(config: Config, caller: Caller): Promise<HeldGrants> {
  if (!(await grantsEnabled(config))) return NO_GRANTS;
  const sponsor = caller.sponsor?.principal ?? null;
  const holders = sponsor ? [caller.principal.id, sponsor.id] : [caller.principal.id];
  const now = new Date().toISOString();
  const [results, analytics] = await Promise.all([
    config.store.query<{ principal_id: string; resource_type: ResourceType; resource_id: string; role: GrantRole }>(
      `SELECT principal_id, resource_type, resource_id, role FROM grants g WHERE g.principal_id IN (${marks(holders)}) AND ${LIVE_GRANT}`,
      [...holders, now]
    ),
    analyticsReadOf(config, caller.principal.id)
  ]);
  const rolesOf = (holder: string): HeldGrants => heldFrom(results.filter((grant) => grant.principal_id === holder));
  const own = { ...rolesOf(caller.principal.id), analytics };
  return sponsor ? { ...own, sponsor: rolesOf(sponsor.id) } : own;
}

/** The resources whose owner let `principalID` read their analytics. */
async function analyticsReadOf(config: Config, principalID: string): Promise<Set<string>> {
  if (!(await config.store.hasTable("analytics_readers"))) return new Set();
  const rows = await config.store.query<{ resource_type: ResourceType; resource_id: string }>(
    "SELECT resource_type, resource_id FROM analytics_readers WHERE principal_id = ?",
    [principalID]
  );
  return new Set(rows.map((row) => grantKey(row.resource_type, row.resource_id)));
}

/** Whether `access` reads the analytics of the artifact or project `type` `id`: its owner, or someone the owner let in. */
export function readsAnalytics(access: Access | null, grants: HeldGrants, type: ResourceType, id: string): boolean {
  return access !== null && (access.via === "owner" || (type !== "org" && grants.analytics?.has(grantKey(type, id)) === true));
}

type GrantRow = { resource_type: ResourceType; resource_id: string; role: GrantRole };

function heldFrom(grants: GrantRow[]): HeldGrants {
  return { enabled: true, roles: new Map(grants.map((grant) => [grantKey(grant.resource_type, grant.resource_id), grant.role])) };
}

/** The columns artifactGrantsSQL reads, null on the row of an artifact the principal holds no grant for. */
export type ArtifactGrantColumns = { grant_type: ResourceType | null; grant_resource: string | null; grant_role: GrantRole | null };

/**
 * Reads, beside an artifact `a` whose chain is joined as pc0 up to pc{depth - 1}, the principal's live grants that can
 * give a role on it, as artifactRole weighs them: on the artifact, on its organization, and on each project of its
 * chain. A row for each grant, or one with none, so the check can read them in the artifact's query.
 */
export function artifactGrantsSQL(principalID: string, depth: number, now: string): { columns: string; join: string; values: Value[] } {
  const ancestors = [...Array(depth).keys()].map((level) => `pc${level}.id`).join(", ");
  const chain = depth > 0 ? ` OR (g.resource_type = 'project' AND g.resource_id IN (${ancestors}))` : "";
  const join = `LEFT JOIN grants g ON g.principal_id = ? AND ${LIVE_GRANT} AND ((g.resource_type = 'artifact' AND g.resource_id = a.id) OR (g.resource_type = 'org' AND g.resource_id = a.organization_id)${chain})`;
  const columns = "g.resource_type AS grant_type, g.resource_id AS grant_resource, g.role AS grant_role";
  return { columns, join, values: [principalID, now] };
}

/** The grants artifactGrantsSQL read, from every row of its query about one artifact. */
export function artifactGrantsRead(rows: ArtifactGrantColumns[]): HeldGrants {
  return heldFrom(rows.flatMap((row) => (row.grant_type && row.grant_resource && row.grant_role ? [{ resource_type: row.grant_type, resource_id: row.grant_resource, role: row.grant_role }] : [])));
}

export function lower(a: GrantRole, b: GrantRole): GrantRole {
  return RANK[a] <= RANK[b] ? a : b;
}

export function atLeast(role: GrantRole | null | undefined, needed: GrantRole): boolean {
  return !!role && RANK[role] >= RANK[needed];
}

/** On a tie, the more specific reason wins, so `via` says why as plainly as it can. */
const PREFERENCE: Via[] = ["owner", "direct", "project", "org", "public"];

function best(found: (Access | null | undefined)[]): Access | null {
  let top: Access | null = null;
  for (const access of found) {
    if (!access) continue;
    const better = !top || RANK[access.role] > RANK[top.role] || (RANK[access.role] === RANK[top.role] && PREFERENCE.indexOf(access.via) < PREFERENCE.indexOf(top.via));
    if (better) top = access;
  }
  return top;
}

function granted(grants: HeldGrants, type: ResourceType, id: string, via: Via): Access | null {
  const grant = grantKey(type, id);
  const role = grants.roles.get(grant);
  return role ? { role, via, grant } : null;
}

/** An agent is never a member: it holds exactly its grants. */
export function ownOrganization(caller: Caller): string | null {
  return caller.principal.kind === "agent" ? null : caller.viewer.organizationID;
}

/** Whose access a rule decides: the ids whose ownership counts, the organization it belongs to, and whether it acts for itself. */
type Who = { owners: string[]; agent: boolean; organizationID: string | null; organizationAdmin: boolean; forItself: boolean };

const whoIs = (caller: Caller): Who => ({
  owners: [caller.principal.id],
  agent: caller.principal.kind === "agent",
  organizationID: caller.viewer.organizationID,
  organizationAdmin: caller.organizationAdmin,
  forItself: actsForItself(caller)
});

const owns = (who: Who, owner: string | null) => owner !== null && who.owners.includes(owner);

/**
 * A member of the organization the caller acts in, which is the one from its sign-in or a service's
 * instance organization, is editor of it. It is admin when its membership says so and it acts for
 * itself, through its session or its own key, or when the admin rule names it in a browser session,
 * since the rule's powers stay there. A grant on the organization gives its role, also only to a
 * caller acting for itself: X-Act-As lends a service a person's membership, never what was granted them.
 */
function organizationRole(who: Who, organizationID: string | null, grants: HeldGrants): Access | null {
  if (organizationID === null) {
    // Someone with no organization publishes into a space of their own; an agent publishes only where it was granted.
    return !who.agent && who.organizationID === null ? { role: "editor", via: "org" } : null;
  }
  const member = !who.agent && who.organizationID === organizationID;
  return best([member ? { role: who.organizationAdmin ? "admin" : "editor", via: "org" } : null, who.forItself ? granted(grants, "org", organizationID, "direct") : null]);
}

/**
 * Owning a project in the chain, or a grant on one, reaches everything inside it. A project made
 * inside someone else's stays its maker's only while they hold editor or more on a project above it,
 * so taking that role away takes the folders they made there too. A top-level project, and one made
 * directly in General, which nobody owns, stay their maker's, and so does everything they made below
 * it, while the maker may still add to the organization's top level: leaving it leaves them too.
 */
function chainRoles(who: Who, chain: ChainLink[], organizationID: string, grants: HeldGrants, selfID: string | null): (Access | null)[] {
  const anchor = chain[0]?.owner === null ? chain[1] : chain[0];
  let ownershipCounts = owns(who, anchor?.owner ?? null) && atLeast(organizationRole(who, organizationID, grants)?.role, "editor");
  const found: (Access | null)[] = [];
  for (const link of chain) {
    const self = link.id === selfID;
    if (ownershipCounts && owns(who, link.owner)) found.push({ role: "admin", via: self ? "owner" : "project" });
    const grant = grantKey("project", link.id);
    const role = grants.roles.get(grant);
    if (role) found.push({ role, via: self ? "direct" : "project", grant });
    if (atLeast(role, "editor")) ownershipCounts = true;
  }
  return found;
}

/**
 * A project's chain, ownership and grants as chainRoles says. Its organization gives every member
 * viewer, and editor of General; before migration 0009 it gives editor of every project and only a
 * project's own creator is its admin, as before roles.
 */
function projectRole(who: Who, project: ProjectResource, grants: HeldGrants, passable: boolean): Access | null {
  const found: (Access | null)[] = [];
  const organization = passable ? null : organizationRole(who, project.organization_id, grants);
  if (organization) {
    const reach = !grants.enabled || (project.general && atLeast(organization.role, "editor")) ? "editor" : "viewer";
    found.push({ role: lower(organization.role, reach), via: "org" });
  }
  if (grants.enabled) found.push(...chainRoles(who, project.chain, project.organization_id, grants, project.id));
  else if (owns(who, project.chain.at(-1)?.owner ?? null)) found.push({ role: "admin", via: "owner" });
  return best(found);
}

/**
 * The owner is admin. A grant on the artifact, or the projects it is filed under as chainRoles says,
 * give their role. org and public give viewer to the organization's members, public to everyone too: by its id, or once a link was revoked only through
 * its live share link. An organization's admin gets no more than a member: private stays private.
 */
function artifactRole(who: Who | null, artifact: ArtifactResource, grants: HeldGrants, passable: boolean): Access | null {
  const opensToAll = artifact.visibility === "public" && (artifact.public_mode === "id" || artifact.linked === true);
  const found: (Access | null)[] = [!passable && opensToAll ? { role: "viewer", via: "public" } : null];
  if (who) {
    if (owns(who, artifact.owner_id) && !artifact.owner_removed) found.push({ role: "admin", via: "owner" });
    if (!passable && artifact.visibility !== "private" && artifact.organization_id !== null && organizationRole(who, artifact.organization_id, grants)) {
      found.push({ role: "viewer", via: "org" });
    }
    if (grants.enabled && artifact.organization_id !== null) found.push(...chainRoles(who, artifact.chain, artifact.organization_id, grants, null));
    if (grants.enabled) found.push(granted(grants, "artifact", artifact.id, "direct"));
  }
  return best(found);
}

function accessOf(who: Who | null, resource: Resource, grants: HeldGrants, passable: boolean): Access | null {
  if (resource.type === "artifact") return artifactRole(who, resource, grants, passable);
  if (!who) return null;
  if (resource.type === "project") return projectRole(who, resource, grants, passable);
  return organizationRole(who, resource.id, grants);
}

/** Whether the caller's key is limited to some projects or artifacts, and so reaches only part of what its holder can. */
export const keyLimited = (caller: Caller | null): boolean => Boolean(caller?.key?.restrictions.projects || caller?.key?.restrictions.artifacts);

/**
 * Whether a key limited to projects reaches `resource`: one of those projects, or something inside one. A key limited
 * to artifacts reaches those artifacts alone, inside its projects too when it has both. An organization is outside them
 * all. Any other caller reaches everything.
 */
export function keyReaches(caller: Caller, resource: Resource): boolean {
  const artifacts = caller.key?.restrictions.artifacts;
  if (artifacts && !(resource.type === "artifact" && artifacts.includes(resource.id))) return false;
  const projects = caller.key?.restrictions.projects;
  return !projects || (resource.type !== "org" && resource.chain.some((link) => projects.includes(link.id)));
}

/**
 * The caller's role on a resource and how it came by it. An agent never gets more than its sponsor
 * holds on the same resource, whoever granted it, and what the agent made counts as its sponsor's.
 * `passable` leaves out what an organization and a public link give, which reach what others made
 * and so cannot be passed on to an agent. A key limited to projects or artifacts has none outside them.
 */
export function accessTo(caller: Caller | null, resource: Resource, grants: HeldGrants, passable = false): Access | null {
  if (caller && !keyReaches(caller, resource)) return null;
  const access = accessOf(caller && whoIs(caller), resource, grants, passable);
  const sponsor = caller?.sponsor;
  if (!access || !caller || !sponsor) return access;
  const cap = accessOf({ ...whoIs(sponsor), owners: [sponsor.principal.id, caller.principal.id] }, resource, grants.sponsor ?? { enabled: grants.enabled, roles: new Map() }, false);
  return cap ? { ...access, role: lower(access.role, cap.role) } : null;
}

/**
 * The caller's access as the sponsor of `agent`, counting what the agent made as their own, as the agent's cap does;
 * plain accessTo for anyone else's. Only deciding a review asks it: a person approves what their agent asked for.
 */
export function sponsorAccessTo(caller: Caller, agent: Pick<Principal, "id" | "kind" | "sponsor_id">, resource: Resource, grants: HeldGrants): Access | null {
  if (agent.kind !== "agent" || agent.sponsor_id !== caller.principal.id) return accessTo(caller, resource, grants);
  if (!keyReaches(caller, resource)) return null;
  return accessOf({ ...whoIs(caller), owners: [caller.principal.id, agent.id] }, resource, grants, false);
}

/**
 * Whether the caller belongs to the organization: a member, or holding a role on it, an agent only as far
 * as its sponsor does. A key limited to projects narrows what it reaches, not whom it speaks for, so it
 * belongs where its holder does.
 */
export function belongsTo(caller: Caller | null, organizationID: string | null, grants: HeldGrants): boolean {
  return caller !== null && organizationID !== null && accessTo({ ...caller, key: null }, { type: "org", id: organizationID }, grants) !== null;
}

/**
 * The commenter role comments anywhere comments are on; the artifact's comments mode lets others in too:
 * org the members of its organization, shared also everyone it is shared with, link everyone signed in
 * who can open it. off lets nobody in.
 */
function commentRefusal(caller: Caller | null, access: Access | null, resource: ArtifactResource, grants: HeldGrants, doing: string): string | null {
  const mode = resource.comments;
  if (mode === "off") return "Comments are off on this artifact";
  if (atLeast(access?.role, "commenter")) return null;
  const admitted =
    caller !== null &&
    access !== null &&
    mode !== undefined &&
    (mode === "link" || belongsTo(caller, resource.organization_id, grants) || (mode === "shared" && (access.via === "direct" || access.via === "project")));
  return admitted ? null : `${doing} needs the commenter role, and you have ${access?.role ?? "no role on it"}`;
}

/**
 * An artifact's editors always read and write its saved state, on or off. While it is on, every signed-in viewer
 * has an area of their own, and its rules let others into its shared collections: org the members of its
 * organization, viewers everyone signed in who can open it.
 */
function stateRefusal(caller: Caller | null, access: Access | null, action: "state_read" | "state_write", resource: ArtifactResource, grants: HeldGrants, doing: string): string | null {
  if (atLeast(access?.role, "editor")) return null;
  const rules = resource.state?.rules;
  if (!rules) return STATE_OFF;
  if (caller === null) return `${doing} needs you to sign in`;
  if (resource.state?.scope === "private") return null;
  const rule = rules[action === "state_read" ? "read" : "write"];
  if (rule === "viewers" || (rule === "org" && belongsTo(caller, resource.organization_id, grants))) return null;
  return `${doing} needs the editor role${rule === "org" ? " or membership of its team" : ""}, and you have ${access?.role ?? "no role on it"}`;
}

export const READ_ONLY = "This API key is read-only";

/** A key narrows what its holder may do and never widens it: a read-only one only reads. */
const readOnly = (caller: Caller | null, action: Action) => caller?.scope === "read" && !READS.has(action);

/** Why `caller` may not do `action`, and whether a higher role would let it; null when it may. */
function refusal(caller: Caller | null, access: Access | null, action: Action, doing: string, resource?: Resource, grants: HeldGrants = NO_GRANTS): { reason: string; role: boolean } | null {
  if (readOnly(caller, action)) return { reason: READ_ONLY, role: false };
  if (PUBLISHING.has(action) && !caller?.canPublish) return { reason: "Only the instance's admins and services publish or edit artifacts", role: false };
  if (action === "comment" && resource?.type === "artifact") {
    const reason = commentRefusal(caller, access, resource, grants, doing);
    return reason ? { reason, role: resource.comments !== "off" } : null;
  }
  if (action === "analytics" && access !== null) {
    const reads = resource ? readsAnalytics(access, grants, resource.type, resource.id ?? "") : access.via === "owner";
    return reads ? null : { reason: `${doing} is for its owner and whoever they share it with`, role: false };
  }
  if (action === "share_analytics" && access !== null && access.via !== "owner") return { reason: `${doing} is for its owner only`, role: false };
  if ((action === "state_read" || action === "state_write") && resource?.type === "artifact") {
    const reason = stateRefusal(caller, access, action, resource, grants, doing);
    return reason ? { reason, role: true } : null;
  }
  const needs = NEEDS[action];
  return atLeast(access?.role, needs) ? null : { reason: `${doing} needs the ${needs} role, and you have ${access?.role ?? "no role on it"}`, role: true };
}

/**
 * What an agent is told after a refusal on a project or an artifact: where the person who made it can give it a role
 * there. A missing one gets it too, so the two read alike. A key limited to projects or artifacts gets it on no
 * not-found, missing or hidden, inside its limits or out, since a role cannot widen the key. Empty for anyone else.
 */
function stepUpHint(config: Config, caller: Caller | null, resource: { type: ResourceType; id: string | null }, notFound: boolean): string {
  if (caller?.principal.kind !== "agent" || resource.type === "org" || (notFound && keyLimited(caller))) return "";
  return `. The person who made this agent can give it a role on ${NOUNS[resource.type]} ${resource.id} at ${config.appOrigin}/agents/${caller.principal.id}`;
}

const withHint = (error: HTTPError, hint: string) => (hint ? new HTTPError(error.status, `${error.message}${hint}`) : error);

/** The 404 for an artifact or project that does not exist, as `caller` would get it for one it cannot see. */
export function missing(config: Config, caller: Caller | null, type: "artifact" | "project", id: string): HTTPError {
  return withHint(notFound(type), stepUpHint(config, caller, { type, id }, true));
}

/** The actions a change needs: each field it sets asks for its own, once, and one that sets none asks for `fallback`. */
export function actionsFor<Patch extends object>(patch: Patch, actions: Record<keyof Patch, Action>, fallback: Action): Action[] {
  const needed = new Set<Action>();
  for (const field of Object.keys(actions) as (keyof Patch)[]) if (patch[field] !== undefined) needed.add(actions[field]);
  return needed.size > 0 ? [...needed] : [fallback];
}

/**
 * Whether `caller`, holding `access`, may do `action`: what a page asks before it offers a control.
 * Commenting also needs the artifact, with its comments mode, and the grants `access` was read with.
 */
export function allows(caller: Caller | null, access: Access | null, action: Action, resource?: Resource, grants?: HeldGrants): boolean {
  return refusal(caller, access, action, "", resource, grants) === null;
}

/** Whether `caller` may do `action` on `resource` now, as authorize decides it, but asking only and recording nothing. */
export async function permits(config: Config, caller: Caller, resource: Resource, action: Action): Promise<boolean> {
  const grants = await heldGrants(config, caller);
  return allows(caller, accessTo(caller, resource, grants), action, resource, grants);
}

/** The read-only refusal alone, for a path that decides the role itself, such as passing a role to one's own agent. */
export function readOnlyRefusal(caller: Caller, action: Action): HTTPError | null {
  return readOnly(caller, action) ? forbidden(READ_ONLY) : null;
}

export type AuthorizeOptions = {
  /** Says what was refused, when the action's own words would not, e.g. "Publishing into this project". */
  doing?: string;
  /** Thrown once the caller is known to see the resource, before the role is checked: 410 for a deleted artifact, or a refusal, which is recorded. */
  then?: HTTPError | null;
  /** Recorded and thrown when the caller has no role at all, instead of a not-found: for a resource the server picked rather than the caller. */
  unseen?: HTTPError;
  /**
   * The caller's live grants on what decides its role here, when the request read them with the resource, in place
   * of all of them. Grants only ever add a role, so a set that leaves one out can only refuse.
   */
  grants?: HeldGrants;
  /** The agent whose review request the caller decides, whose work counts as its sponsor's own: see sponsorAccessTo. */
  sponsoring?: Pick<Principal, "id" | "kind" | "sponsor_id">;
};

export type Authorized = Access & { grants: HeldGrants };

/**
 * The one check every surface makes. A caller who cannot see an artifact or project gets the same
 * 404 as for a missing one; an organization is no secret, and any other refusal is a 403 with the
 * reason. Every refusal is an event.
 */
export async function authorize(config: Config, caller: Caller | null, action: Action, resource: Resource, options: AuthorizeOptions = {}): Promise<Authorized> {
  const grants = options.grants ?? (await heldGrants(config, caller));
  const access = caller && options.sponsoring ? sponsorAccessTo(caller, options.sponsoring, resource, grants) : accessTo(caller, resource, grants);
  if (!access && options.unseen) return deny(config, caller, action, resource, options.unseen, null);
  const unseen = access ? null : unseenRefusal(caller, resource);
  if (unseen) return deny(config, caller, action, resource, unseen, null, unseen.status === 404 ? stepUpHint(config, caller, resource, true) : "");
  if (access && options.then) {
    if (options.then.status === 410) throw options.then;
    return deny(config, caller, action, resource, options.then, access);
  }
  const refused = refusal(caller, access, action, options.doing ?? DOING[action].replace("{}", NOUNS[resource.type]), resource, grants);
  if (refused || !access) {
    const hint = !refused || refused.role ? stepUpHint(config, caller, resource, !refused) : "";
    return deny(config, caller, action, resource, refused ? forbidden(refused.reason) : notFound(NOUNS[resource.type]), access, hint);
  }
  return { ...access, grants };
}

/**
 * Why a caller with no role on `resource` is refused before its role is weighed: as missing for an
 * artifact or a project, and for an organization outside its key's projects or artifacts with that reason.
 * Null for any other organization, which is no secret, so the role check says what is missing.
 */
export function unseenRefusal(caller: Caller | null, resource: Resource): HTTPError | null {
  if (resource.type !== "org") return notFound(NOUNS[resource.type]);
  if (!caller || keyReaches(caller, resource)) return null;
  return forbidden(
    caller.key?.restrictions.artifacts
      ? "This API key reaches only the artifacts it is limited to (whoami lists them)"
      : "This API key reaches only the projects it is limited to and what is inside them (whoami lists them)"
  );
}

/** Where the caller's key was made, so a refusal can say where to get one that may: /admin for a service's. */
export function keysPage(config: Config, caller: Caller): string {
  return `${config.appOrigin}/${caller.actor.kind === "service" ? "admin" : "agents"}`;
}

/**
 * A key capped below `visibility` may not make a page that visible, nor publish to, change or bring back
 * one that already is, since everyone it reaches would see what the key wrote.
 */
export async function assertVisibilityCap(config: Config, caller: Caller, visibility: Visibility, artifactID: string | null): Promise<void> {
  const cap = caller.key?.restrictions.max_visibility;
  if (!cap || OPENNESS[visibility] <= OPENNESS[cap]) return;
  const refusal = forbidden(
    `This API key is capped at ${cap} visibility, so it may not make or change a ${visibility} page; ask its owner for a key with a higher cap at ${keysPage(config, caller)}`
  );
  await refuse(config, caller, "artifact.visibility", refusal, { visibility, max_visibility: cap }, artifactID);
}

/** What a refusal is about: enough to name it in the event log. */
export type ResourceRef = { type: ResourceType; id: string | null };

/**
 * Records a refusal and throws it. The action carries a `.denied` suffix so nothing that reads the
 * log for what happened, such as the key that published a version, mistakes it for the action.
 * A signed-out visitor is no one to record.
 */
/** `hint` follows the refusal the caller is shown, never the one recorded. */
export async function refuse(
  config: Config,
  caller: Caller | null,
  action: string,
  refusal: HTTPError,
  detail: Record<string, unknown> = {},
  artifactID: string | null = null,
  hint = ""
): Promise<never> {
  if (caller) {
    const recorded = { result: "denied", deny_reason: refusal.message, status: refusal.status, ...detail };
    const event = eventStatement(caller, `${action}.denied`, artifactID, recorded, new Date().toISOString());
    await config.store.run(event.sql, event.params);
  }
  throw withHint(refusal, hint);
}

export function deny(config: Config, caller: Caller | null, action: Action, resource: ResourceRef, refusal: HTTPError, access: Access | null, hint = ""): Promise<never> {
  const where = resource.type === "artifact" ? {} : resource.type === "project" ? { project_id: resource.id } : { organization_id: resource.id };
  const artifactID = resource.type === "artifact" ? resource.id : null;
  return refuse(config, caller, `${resource.type}.${action}`, refusal, { ...where, needs: NEEDS[action], role: access?.role ?? null }, artifactID, hint);
}

type Clause = { sql: string; values: (string | null)[] };

const NEVER = "1 = 0";

export const marks = (values: unknown[]) => values.map(() => "?").join(", ");

/** Whose rows a listing reads: the ids whose ownership counts, the principal whose grants count, its organization, and whether it acts for itself. */
type Lister = { owners: string[]; grantee: string; organization: string | null; forItself: boolean };

const listerOf = (caller: Caller): Lister => ({
  owners: [caller.principal.id],
  grantee: caller.principal.id,
  organization: ownOrganization(caller),
  forItself: actsForItself(caller)
});

/** An agent's sponsor as its listings are bounded by, owning what the agent made; null for anyone else. */
function sponsorLister(caller: Caller): Lister | null {
  const sponsor = caller.sponsor;
  return sponsor && { ...listerOf(sponsor), owners: [sponsor.principal.id, caller.principal.id] };
}

/** `clause` for the caller and, for an agent, for its sponsor too: an agent sees only what its sponsor could. */
function bothSee(caller: Caller, clause: (who: Lister) => Clause): Clause {
  const own = clause(listerOf(caller));
  const sponsor = sponsorLister(caller);
  if (!sponsor) return own;
  const theirs = clause(sponsor);
  return { sql: `(${own.sql} AND ${theirs.sql})`, values: [...own.values, ...theirs.values] };
}

/** memberSQL for `who`, organizationRole's twin; with `least` editor, a grant counts only from editor up. */
function memberClause(who: Lister, enabled: boolean, column: string, now: string, least: "viewer" | "editor" = "viewer"): Clause {
  const member: Clause = who.organization === null ? { sql: NEVER, values: [] } : { sql: `${column} = ?`, values: [who.organization] };
  if (!enabled || !who.forItself) return member;
  const role = least === "editor" ? " AND g.role IN ('editor', 'admin')" : "";
  return {
    sql: `(${member.sql} OR EXISTS (SELECT 1 FROM grants g WHERE g.principal_id = ? AND g.resource_type = 'org' AND g.resource_id = ${column}${role} AND ${LIVE_GRANT}))`,
    values: [...member.values, who.grantee, now]
  };
}

/** The organization in `column` is one the caller belongs to: its own, never an agent's, or one it holds a live grant on while it acts for itself. */
export function memberSQL(caller: Caller, grants: HeldGrants, column: string, now: string): Clause {
  return memberClause(listerOf(caller), grants.enabled, column, now);
}

/** Whether `who` may add to the top level of the organization in `column`: a member, or holding editor or more on it while it acts for itself. */
const organizationEditorClause = (who: Lister, column: string, now: string): Clause => memberClause(who, true, column, now, "editor");

/**
 * chainRoles' anchor over the chain joined as pc0 up to pc{depth - 1}: the top-level project's creator, or in
 * General's tree the creator of the project made directly in General; NULL for General itself and for an artifact
 * filed nowhere.
 */
function anchorSQL(depth: number): string {
  const above = [...Array(depth).keys()].slice(1).reverse();
  const top = depth === 1 ? "pc0.created_by" : `CASE ${above.map((level) => `WHEN pc${level}.id IS NOT NULL THEN pc${level}.created_by`).join(" ")} ELSE pc0.created_by END`;
  const underTop = depth === 1 ? "NULL" : `CASE ${above.map((level) => `WHEN pc${level}.id IS NOT NULL THEN pc${level - 1}.created_by`).join(" ")} ELSE NULL END`;
  return `COALESCE(${top}, ${underTop})`;
}

/**
 * Whether `who` sees through a project at one of `levels` of the chain joined as pc0 (the nearest) up
 * to pc{depth - 1}: a live grant on one, or chainRoles' ownership
 * of the top-level project or the one made directly in General. Ownership that counts only through a grant
 * above needs no clause of its own, since that grant already shows the chain. Never NULL, so it can be negated.
 */
function chainClause(who: Lister, levels: number[], depth: number, now: string): Clause {
  if (levels.length === 0) return { sql: NEVER, values: [] };
  const ids = levels.map((level) => `pc${level}.id`).join(", ");
  const owners = marks(who.owners);
  const organizationEditor = organizationEditorClause(who, "pc0.organization_id", now);
  const anchor = anchorSQL(depth);
  return {
    sql: `(EXISTS (SELECT 1 FROM grants g WHERE g.principal_id = ? AND g.resource_type = 'project' AND g.resource_id IN (${ids}) AND ${LIVE_GRANT})
      OR (${anchor} IS NOT NULL AND ${anchor} IN (${owners}) AND ${organizationEditor.sql}
        AND EXISTS (SELECT 1 FROM projects q WHERE q.id IN (${ids}) AND q.created_by IN (${owners}))))`,
    values: [who.grantee, now, ...who.owners, ...organizationEditor.values, ...who.owners]
  };
}

function sharedClause(who: Lister, depth: number, now: string): Clause {
  const chain = chainClause(who, [...Array(depth).keys()], depth, now);
  return {
    sql: `(EXISTS (SELECT 1 FROM grants g WHERE g.principal_id = ? AND g.resource_type = 'artifact' AND g.resource_id = a.id AND ${LIVE_GRANT}) OR ${chain.sql})`,
    values: [who.grantee, now, ...chain.values]
  };
}

/**
 * Artifacts `a` shared with the caller: a live grant on the artifact, or ownership of or a grant on a project in its chain, joined as pc0 (its own) to pc{depth - 1}. Nothing
 * before migration 0009.
 */
export function sharedSQL(caller: Caller, grants: HeldGrants, depth: number, now: string): Clause {
  if (!grants.enabled) return { sql: NEVER, values: [] };
  return sharedClause(listerOf(caller), depth, now);
}

/**
 * For an agent, the artifacts `a` its sponsor could open, which bound everything the agent lists; null for anyone else.
 * `modes` is whether migration 0013 records how each public artifact opens, after which one that opens only through
 * its share link is no longer everyone's.
 */
export function sponsorSeesSQL(caller: Caller, grants: HeldGrants, depth: number, now: string, modes: boolean): Clause | null {
  const sponsor = sponsorLister(caller);
  if (!sponsor) return null;
  const member = memberClause(sponsor, grants.enabled, "a.organization_id", now);
  const shared = sharedClause(sponsor, depth, now);
  const everyone = modes ? "(a.visibility = 'public' AND a.public_mode = 'id')" : "a.visibility = 'public'";
  return {
    sql: `(a.owner_id IN (${marks(sponsor.owners)}) OR ${everyone} OR (a.visibility IN ('org', 'public') AND ${member.sql}) OR ${shared.sql})`,
    values: [...sponsor.owners, ...member.values, ...shared.values]
  };
}

/** The owner was removed from the organization `a` is filed in, which keeps it until an admin transfers it. */
export const OWNER_REMOVED = "EXISTS (SELECT 1 FROM organization_members rm WHERE rm.organization_id = a.organization_id AND rm.principal_id = a.owner_id AND rm.removed_at IS NOT NULL)";

/**
 * Artifacts `a` the caller owns, artifactRole's owner, the one who reads its analytics: unless removed from its
 * organization (`members`, after migration 0011). An agent owns it only where its sponsor's ownership reaches too,
 * as accessTo caps it. Never NULL.
 */
export function ownerSQL(caller: Caller, members: boolean): Clause {
  return bothSee(caller, (who) => ({ sql: `(a.owner_id IN (${marks(who.owners)})${members ? ` AND NOT ${OWNER_REMOVED}` : ""})`, values: who.owners }));
}

function projectSeen(who: Lister, levels: number[], depth: number, now: string): Clause {
  const member = memberClause(who, true, "p.organization_id", now);
  const chain = chainClause(who, levels, depth, now);
  return { sql: `(${member.sql} OR ${chain.sql})`, values: [...member.values, ...chain.values] };
}

/**
 * For a key limited to projects, whether the project id in `column` is one of them or inside one, `depth`
 * levels down at most (0 before projects exist); null for any other caller. The projects bind once, since D1
 * takes at most 100 values a statement, and it is never NULL, so it can be negated.
 */
export function keyProjectsSQL(caller: Caller, column: string, depth: number): Clause | null {
  const projects = caller.key?.restrictions.projects;
  if (!projects) return null;
  if (depth === 0 || projects.length === 0) return { sql: NEVER, values: [] };
  const subtree = `WITH RECURSIVE kp (id, depth) AS (SELECT id, 1 FROM projects WHERE id IN (${marks(projects)})
    UNION SELECT c.id, kp.depth + 1 FROM projects c JOIN kp ON c.parent_id = kp.id WHERE kp.depth < ${depth}) SELECT id FROM kp`;
  return { sql: `(${column} IS NOT NULL AND ${column} IN (${subtree}))`, values: projects };
}

/** For a key limited to artifacts, whether the artifact id in `column` is one of them; null for any other caller. */
export function keyArtifactsSQL(caller: Caller, column: string): Clause | null {
  const artifacts = caller.key?.restrictions.artifacts;
  if (!artifacts) return null;
  return artifacts.length === 0 ? { sql: NEVER, values: [] } : { sql: `${column} IN (${marks(artifacts)})`, values: artifacts };
}

function withinKeyProjects(caller: Caller, clause: Clause, column: string, depth: number): Clause {
  // WHY: a key limited to artifacts reaches no project, as keyReaches says, so it lists none.
  if (caller.key?.restrictions.artifacts) return { sql: NEVER, values: [] };
  const ceiling = keyProjectsSQL(caller, column, depth);
  return ceiling ? { sql: `(${clause.sql} AND ${ceiling.sql})`, values: [...clause.values, ...ceiling.values] } : clause;
}

/**
 * Projects `p` the caller sees, with its chain joined as pc0 (itself) up to pc{depth - 1}: every
 * project of an organization it belongs to, and the ones it owns or holds a grant on, or sits under.
 * Before migration 0009, as before roles: its organization's, and the ones it created.
 */
export function projectVisibleSQL(caller: Caller, grants: HeldGrants, depth: number, now: string): Clause {
  if (!grants.enabled) {
    const member = memberSQL(caller, grants, "p.organization_id", now);
    return withinKeyProjects(caller, { sql: `(${member.sql} OR p.created_by = ?)`, values: [...member.values, caller.principal.id] }, "p.id", depth);
  }
  return withinKeyProjects(caller, bothSee(caller, (who) => projectSeen(who, [...Array(depth).keys()], depth, now)), "p.id", depth);
}

/** Projects `p` at the top of what the caller sees: at the top level, or under a parent it does not see. */
export function projectRootSQL(caller: Caller, grants: HeldGrants, depth: number, now: string): Clause {
  if (!grants.enabled) {
    const ceiling = keyProjectsSQL(caller, "p.parent_id", depth);
    return ceiling ? { sql: `(p.parent_id IS NULL OR NOT ${ceiling.sql})`, values: ceiling.values } : { sql: "p.parent_id IS NULL", values: [] };
  }
  const parent = withinKeyProjects(caller, bothSee(caller, (who) => projectSeen(who, [...Array(depth).keys()].slice(1), depth, now)), "p.parent_id", depth);
  return { sql: `(p.parent_id IS NULL OR NOT ${parent.sql})`, values: parent.values };
}
