import {
  actionsFor,
  authorize,
  COMMENTS_NOT_ENABLED,
  deny,
  heldGrants,
  missing,
  projectRootSQL,
  projectVisibleSQL,
  type Action,
  type AuthorizeOptions,
  type Authorized,
  type CommentsMode,
  type ProjectResource
} from "./access";
import type { Caller } from "./auth";
import type { Config } from "./config";
import { randomID } from "./crypto_helpers";
import { decodeCursor, keyset, pageOf } from "./cursor";
import { badRequest, conflict, forbidden, notEnabled, notFound, type HTTPError } from "./errors";
import { eventStatement } from "./events";
import { assertFavoritesEnabled, starColumn, starredSQL, writeFavorite, type FavoriteState } from "./favorites";
import { CONTROL } from "./provenance";
import type { ReviewKind } from "./restrictions";
import { assertReviewsEnabled, reviewColumn, reviewLost, reviewsEnabled, storedReviewKinds } from "./reviews";
import { statement, type Statement, type Value } from "./store/store";

export const MAX_DEPTH = 5;
const MAX_NAME = 100;
const MAX_DESCRIPTION = 2000;
const MAX_OUTLINE = 500;
const DEFAULT_NAME = "General";
const NAME_INDEX = "projects_by_name";

type ProjectRow = {
  id: string;
  organization_id: string;
  parent_id: string | null;
  name: string;
  description: string;
  is_template: number;
  created_by: string | null;
  created_at: string;
  updated_by: string | null;
  updated_at: string;
  deleted_at: string | null;
  /** Whether the reader starred it, read only for a reader and from migration 0012. */
  favorite?: number | boolean;
  /** Who may comment on what is filed in it, unless an artifact or a project nearer it says; absent before migration 0014. */
  comments_mode?: CommentsMode | null;
  /** What it asks a person to review, as JSON; absent before migration 0023. */
  review?: string | null;
};

/**
 * `owner` is who created the project, null for General; access.ts says what owning it gives. `review` is what it asks
 * to review, read only with a project's own chain from migration 0023 on.
 */
type Link = { id: string; name: string; owner: string | null; review?: string | null };

/** A project with the chain from its top-level ancestor down to itself. */
export type Project = ProjectRow & { chain: Link[] };

export type ProjectSummary = {
  id: string;
  name: string;
  description: string;
  parent_id: string | null;
  /** Names from the top level down, joined with "/". */
  path: string;
  /** The organization's General project, where an artifact published without a project lands. */
  is_default: boolean;
  /** Offered by list_templates to start from, which fork_project copies whole. */
  is_template: boolean;
  /** Whether the caller starred it. */
  favorite: boolean;
  /** Who may comment on what it holds, when it sets it: see the artifact summary's comments_mode. */
  comments_mode: CommentsMode | null;
  /** What it asks a person to approve first, for what it holds; a folder above it may ask more. */
  review: ReviewKind[];
  url: string;
  created_at: string;
  updated_at: string;
};

export type ProjectRef = { id: string; name: string; path: string };

/** The columns `projectChainSQL` selects; absent before migration 0007. */
export type ChainColumns = { chain_organization_id?: string | null; chain_deleted_at?: string | null } & {
  [column: `chain_id_${number}` | `chain_name_${number}` | `chain_owner_${number}` | `chain_review_${number}`]: string | null | undefined;
};

const LEVELS = [...Array(MAX_DEPTH).keys()];

/** Joins the project at `start` as pc0 and each ancestor up to the top level, which depth keeps within MAX_DEPTH joins. */
export function projectChainSQL(start: string): { columns: string; joins: string } {
  return {
    columns: [
      "pc0.organization_id AS chain_organization_id",
      "pc0.deleted_at AS chain_deleted_at",
      ...LEVELS.map((level) => `pc${level}.id AS chain_id_${level}, pc${level}.name AS chain_name_${level}, pc${level}.created_by AS chain_owner_${level}`)
    ].join(", "),
    joins: LEVELS.map((level) => `LEFT JOIN projects pc${level} ON pc${level}.id = ${level === 0 ? start : `pc${level - 1}.parent_id`}`).join(" ")
  };
}

/** From the top level down to the project the chain starts at. */
export function readChain(row: ChainColumns): Link[] {
  const chain: Link[] = [];
  for (const level of LEVELS) {
    const id = row[`chain_id_${level}`];
    const name = row[`chain_name_${level}`];
    if (!id || typeof name !== "string") break;
    const review = row[`chain_review_${level}`];
    chain.unshift({ id, name, owner: row[`chain_owner_${level}`] ?? null, ...(review === undefined ? {} : { review }) });
  }
  return chain;
}

const pathOf = (chain: Link[]) => chain.map((link) => link.name).join("/");

export function projectRef(row: ChainColumns): ProjectRef | null {
  const chain = readChain(row);
  const project = chain.at(-1);
  return project ? { id: project.id, name: project.name, path: pathOf(chain) } : null;
}

export function projectsEnabled(config: Config): Promise<boolean> {
  return config.store.hasColumn("artifacts", "project_id");
}

export async function assertProjectsEnabled(config: Config): Promise<void> {
  if (!(await projectsEnabled(config))) {
    throw badRequest("Projects are not enabled on this deployment yet: migration 0007_projects.sql has not been applied");
  }
}

/** Templates start with migration 0019's artifacts.is_template; projects have carried theirs since 0007. */
export function templatesEnabled(config: Config): Promise<boolean> {
  return config.store.hasColumn("artifacts", "is_template");
}

export async function assertTemplatesEnabled(config: Config): Promise<void> {
  if (!(await templatesEnabled(config))) {
    throw notEnabled("Templates are not enabled yet: this server's database is waiting for migration 0019_fork_templates.sql");
  }
}

function defaultProjectID(organizationID: string): string {
  return `prj_default_${organizationID}`;
}

export const isDefault = (project: Pick<ProjectRow, "id" | "organization_id">) => project.id === defaultProjectID(project.organization_id);

export function projectResource(project: Pick<Project, "id" | "organization_id" | "chain">): ProjectResource {
  return { type: "project", id: project.id, organization_id: project.organization_id, chain: project.chain, general: isDefault(project) };
}

/** An organization's General project, which may not have been made yet: it is made the first time something is filed in it. */
export function generalProjectResource(organizationID: string): ProjectResource {
  const id = defaultProjectID(organizationID);
  return { type: "project", id, organization_id: organizationID, chain: [{ id, owner: null }], general: true };
}

/** Makes an organization's General project if it has none yet, and changes nothing once it has. */
function defaultProjectStatement(organizationID: string, now: string): Statement {
  return statement("INSERT INTO projects (id, organization_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING", [
    defaultProjectID(organizationID),
    organizationID,
    DEFAULT_NAME,
    now,
    now
  ]);
}

export type Filing = { projectID?: string | null; statements: Statement[] };

/**
 * Where an artifact recorded in `organizationID` is filed, undefined before migration 0007: in its
 * current project while that is live and in the same organization, otherwise in that organization's
 * General project, which `statements` make first, and nowhere without an organization.
 */
export async function fileArtifact(config: Config, organizationID: string | null, current: ChainColumns & { project_id?: string | null } | null, now: string): Promise<Filing> {
  if (!(await projectsEnabled(config))) return { statements: [] };
  if (organizationID === null) return { projectID: null, statements: [] };
  if (current?.project_id && current.chain_organization_id === organizationID && !current.chain_deleted_at) {
    return { projectID: current.project_id, statements: [] };
  }
  return { projectID: defaultProjectID(organizationID), statements: [defaultProjectStatement(organizationID, now)] };
}

const CHAIN = projectChainSQL("p.id");
type SelectedProject = ProjectRow & ChainColumns & { sort_name: string };

const CHAIN_REVIEWS = LEVELS.map((level) => `pc${level}.review AS chain_review_${level}`).join(", ");

/** `viewerID` adds whether that principal starred it. From migration 0023 each folder of its chain carries its review. */
async function projectSelect(config: Config, viewerID: string | null): Promise<{ sql: string; params: Value[] }> {
  const [star, reviews] = await Promise.all([starColumn(config, "project", "p.id", viewerID), reviewsEnabled(config)]);
  return {
    sql: `SELECT p.*, lower(p.name) AS sort_name, ${CHAIN.columns}${reviews ? `, ${CHAIN_REVIEWS}` : ""}${star ? `, ${star.sql}` : ""} FROM projects p ${CHAIN.joins}`,
    params: star?.values ?? []
  };
}

/** Projects by name, as list_projects pages them. */
const BY_NAME = keyset("lower(p.name)", "p.id", "ASC");
/** Template projects newest first, as list_templates pages them beside its artifacts. */
const NEWEST = keyset("p.updated_at", "p.id", "DESC");

// The live projects from the ones `roots` selects, as (id, 1) rows, down, the roots included at depth 1.
const subtree = (roots: string) => `WITH RECURSIVE subtree (id, depth) AS (
  ${roots}
  UNION SELECT p.id, s.depth + 1 FROM projects p JOIN subtree s ON p.parent_id = s.id WHERE p.deleted_at IS NULL AND s.depth <= ${MAX_DEPTH}
)`;
export const subtreeIDs = (roots: string) => `${subtree(roots)} SELECT id FROM subtree`;
// From the bound id down.
const SUBTREE = subtree("SELECT CAST(? AS TEXT), 1");
export const SUBTREE_IDS = subtreeIDs("SELECT CAST(? AS TEXT), 1");

function toProject(row: SelectedProject): Project {
  return { ...row, chain: readChain(row) };
}

/**
 * The live project once the caller may do `action` with it. A missing project and one the caller may
 * not see, such as another organization's, are the same not-found. `starred` reads whether the caller
 * starred it, for a call that returns its summary.
 */
export async function authorizeProject(
  config: Config,
  caller: Caller,
  action: Action,
  id: string,
  options: (project: Project) => AuthorizeOptions = () => ({}),
  starred = false
): Promise<{ project: Project; access: Authorized }> {
  await assertProjectsEnabled(config);
  const project = await getLiveProject(config, id, starred ? caller.principal.id : null);
  if (!project) throw missing(config, caller, "project", id);
  return { project, access: await authorize(config, caller, action, projectResource(project), options(project)) };
}

export async function getLiveProject(config: Config, id: string, viewerID: string | null = null): Promise<Project | null> {
  const select = await projectSelect(config, viewerID);
  const row = await config.store.first<SelectedProject>(`${select.sql} WHERE p.id = ? AND p.deleted_at IS NULL`, [...select.params, id]);
  return row ? toProject(row) : null;
}

/** The live projects among `ids`, a query per hundred so none passes D1's limit on bound values. */
export async function getLiveProjects(config: Config, ids: string[]): Promise<Project[]> {
  const select = await projectSelect(config, null);
  const batches: Promise<SelectedProject[]>[] = [];
  for (let start = 0; start < ids.length; start += 100) {
    const batch = ids.slice(start, start + 100);
    batches.push(config.store.query<SelectedProject>(`${select.sql} WHERE p.id IN (${batch.map(() => "?").join(", ")}) AND p.deleted_at IS NULL`, [...select.params, ...batch]));
  }
  return (await Promise.all(batches)).flat().map(toProject);
}

export async function assertVisibleProject(config: Config, caller: Caller, id: string, starred = false): Promise<Project> {
  return (await authorizeProject(config, caller, "read", id, () => ({}), starred)).project;
}

/** Nobody renames, moves or deletes General. */
function generalStays(project: Project): HTTPError | null {
  return isDefault(project) ? forbidden(`"${project.name}" is where artifacts published without a project land, so it cannot be changed`) : null;
}

export const inOrganization = (project: Pick<Project, "organization_id">, organizationID: string | null) => project.organization_id === organizationID;

/** An artifact and its project, or a project and its parent, are always in one organization. */
export function assertInOrganization(project: Project, organizationID: string | null): Project {
  if (!inOrganization(project, organizationID)) throw badRequest(`"${project.name}" is the team's, which you are not in`);
  return project;
}

export const pathOfProject = (project: Pick<Project, "chain">) => pathOf(project.chain);

export function summarizeProject(config: Config, project: Project): ProjectSummary {
  return {
    id: project.id,
    name: project.name,
    description: project.description,
    parent_id: project.parent_id,
    path: pathOf(project.chain),
    is_default: isDefault(project),
    is_template: Boolean(project.is_template),
    favorite: Boolean(project.favorite),
    comments_mode: project.comments_mode ?? null,
    review: storedReviewKinds(project.review),
    url: `${config.appOrigin}/?project=${encodeURIComponent(project.id)}`,
    created_at: project.created_at,
    updated_at: project.updated_at
  };
}

export function parseName(value: string): string {
  const name = value.trim();
  if (!name || name.length > MAX_NAME || name.includes("/") || CONTROL.test(name)) {
    throw badRequest(`A project name is 1 to ${MAX_NAME} characters, with no "/" or control characters`);
  }
  return name;
}

export function parseDescription(value: string): string {
  const description = value.trim();
  if (description.length > MAX_DESCRIPTION) throw badRequest(`description is longer than ${MAX_DESCRIPTION} characters`);
  return description;
}

function tooDeep(name: string, depth: number): Error {
  return badRequest(`Projects nest at most ${MAX_DEPTH} deep, and "${name}" would be ${depth} deep`);
}

/** Writes a project, turning a clash with a live sibling's name into a conflict. */
export async function writeProject(config: Config, name: string, statements: Statement[]): Promise<{ changes: number }[]> {
  try {
    return await config.store.batch(statements);
  } catch (error) {
    if (error instanceof Error && error.message.includes(NAME_INDEX)) {
      throw conflict(`There is already a project named "${name}" there; pick another name`);
    }
    throw error;
  }
}

export type ProjectListOptions = { parentID?: string; favorite?: boolean; limit: number; cursor?: string };

/**
 * One level of the tree by name: the top level, or the projects inside `parentID`. For someone who
 * sees a project but not its parent, such as an agent granted one folder, it is at the top level.
 * With `favorite`, only what the caller starred, from every level unless `parentID` names one.
 */
export async function listProjects(
  config: Config,
  caller: Caller,
  options: ProjectListOptions
): Promise<{ projects: Project[]; next_cursor: string | null }> {
  await assertProjectsEnabled(config);
  if (options.favorite) await assertFavoritesEnabled(config);
  const grants = await heldGrants(config, caller);
  const now = new Date().toISOString();
  const visible = projectVisibleSQL(caller, grants, MAX_DEPTH, now);
  const level = options.parentID
    ? { sql: "p.parent_id = ?", values: [options.parentID] }
    : options.favorite
      ? null
      : projectRootSQL(caller, grants, MAX_DEPTH, now);
  const starred = options.favorite ? starredSQL("project", "p.id", caller.principal.id) : null;
  const clauses = ["p.deleted_at IS NULL", visible.sql, ...(level ? [level.sql] : []), ...(starred ? [starred.sql] : [])];
  const values: Value[] = [...visible.values, ...(level?.values ?? []), ...(starred?.values ?? [])];
  if (options.cursor) {
    const [sortName, id] = decodeCursor(options.cursor);
    clauses.push(BY_NAME.after);
    values.push(sortName, sortName, id);
  }
  const select = await projectSelect(config, caller.principal.id);
  // The parent check runs beside the listing, which is discarded when the parent cannot be seen.
  const [, results] = await Promise.all([
    options.parentID ? assertVisibleProject(config, caller, options.parentID) : null,
    config.store.query<SelectedProject>(`${select.sql} WHERE ${clauses.join(" AND ")} ORDER BY ${BY_NAME.by} LIMIT ?`, [
      ...select.params,
      ...values,
      options.limit + 1
    ])
  ]);
  const { page, next_cursor } = pageOf(results, options.limit, (row) => [row.sort_name, row.id]);
  return { projects: page.map(toProject), next_cursor };
}

/**
 * Every project the caller sees, in `organizationID` when given, parents before children, for the
 * gallery's folder tree and the Move to menu; `starred` as for authorizeProject.
 */
export async function listProjectOutline(
  config: Config,
  caller: Caller,
  options: { organizationID?: string; starred?: boolean } = {}
): Promise<{ projects: Project[]; truncated: boolean }> {
  if (!(await projectsEnabled(config))) return { projects: [], truncated: false };
  const { organizationID } = options;
  const visible = projectVisibleSQL(caller, await heldGrants(config, caller), MAX_DEPTH, new Date().toISOString());
  const select = await projectSelect(config, options.starred ? caller.principal.id : null);
  const results = await config.store.query<SelectedProject>(
    `${select.sql} WHERE p.deleted_at IS NULL AND ${visible.sql}${organizationID === undefined ? "" : " AND p.organization_id = ?"} ORDER BY p.updated_at DESC, p.id LIMIT ?`,
    [...select.params, ...visible.values, ...(organizationID === undefined ? [] : [organizationID]), MAX_OUTLINE + 1]
  );
  const keyed = results.slice(0, MAX_OUTLINE).map((row) => {
    const project = toProject(row);
    return { project, key: project.chain.map((link) => link.name.toLowerCase()).join("\u0000") };
  });
  keyed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { projects: keyed.map(({ project }) => project), truncated: results.length > MAX_OUTLINE };
}

/**
 * Up to `limit` template projects the caller sees, newest first: every one of its organization's, and
 * those shared with it, as listProjects sees them. Inside `projectID` when it is given, which the
 * caller has checked the caller may see; named with `query` in them when that is given.
 */
export async function listTemplateProjects(
  config: Config,
  caller: Caller,
  options: { projectID?: string; query?: string; limit: number; cursor?: string }
): Promise<ProjectSummary[]> {
  const grants = await heldGrants(config, caller);
  const visible = projectVisibleSQL(caller, grants, MAX_DEPTH, new Date().toISOString());
  const clauses = ["p.deleted_at IS NULL", "p.is_template = 1", visible.sql];
  const values: Value[] = [...visible.values];
  if (options.projectID) {
    clauses.push(`p.id IN (${SUBTREE_IDS}) AND p.id <> ?`);
    values.push(options.projectID, options.projectID);
  }
  if (options.query) {
    clauses.push(config.store.containsText("p.name"));
    values.push(options.query);
  }
  if (options.cursor) {
    const [updatedAt, id] = decodeCursor(options.cursor);
    clauses.push(NEWEST.after);
    values.push(updatedAt, updatedAt, id);
  }
  const select = await projectSelect(config, caller.principal.id);
  const results = await config.store.query<SelectedProject>(`${select.sql} WHERE ${clauses.join(" AND ")} ORDER BY ${NEWEST.by} LIMIT ?`, [
    ...select.params,
    ...values,
    options.limit
  ]);
  return results.map((row) => summarizeProject(config, toProject(row)));
}

export type NewProject = { name: string; parentID?: string; description?: string };

/**
 * Where a project may go: inside a project the caller may add to, or at the top level of an
 * organization it is an editor of. `parentID` null is the top level of the caller's organization.
 * Adding to a project is not publishing, so MEMBERS_PUBLISH leaves it alone; filling it with forks is.
 */
async function authorizeParent(
  config: Config,
  caller: Caller,
  parentID: string | null,
  doing: string,
  action: "file" | "fork" = "file"
): Promise<{ parent: Project | null; organizationID: string }> {
  if (parentID !== null) {
    const { project } = await authorizeProject(config, caller, action, parentID, () => ({ doing: `${doing} inside this project` }));
    return { parent: project, organizationID: project.organization_id };
  }
  const organizationID = caller.viewer.organizationID;
  if (organizationID === null) {
    throw badRequest(`${caller.principal.email ?? caller.principal.name} has no team, so there is nowhere to create a project`);
  }
  await authorize(config, caller, action, { type: "org", id: organizationID }, { doing: `${doing} at the top level of this team` });
  return { parent: null, organizationID };
}

/**
 * A project lives in its parent's organization, or at the top level of the caller's. As with
 * publishing, a role on another organization's project lets the caller open and change what is
 * there, never add to it.
 */
export async function createProject(config: Config, caller: Caller, input: NewProject): Promise<ProjectSummary> {
  const { project, statements } = await prepareProject(config, caller, input, new Date().toISOString());
  const [, created] = await writeProject(config, project.name, statements);
  if (created.changes === 0) throw notFound("project");
  return summarizeProject(config, project);
}

/** Why a project is made: what a refusal says the caller was doing, the action it needs where it goes, and what its event adds. */
export type Making = { doing: string; action: "file" | "fork"; detail: Record<string, unknown> };

/**
 * A new project once the caller may make it where `input` says, and the writes that make it, for a
 * batch that may write more: its second statement is the project's own, which changes nothing when
 * the parent was deleted since it was read.
 */
export async function prepareProject(
  config: Config,
  caller: Caller,
  input: NewProject,
  now: string,
  making: Making = { doing: "Creating a project", action: "file", detail: {} }
): Promise<{ project: Project; statements: Statement[] }> {
  await assertProjectsEnabled(config);
  const { parent, organizationID } = await authorizeParent(config, caller, input.parentID ?? null, making.doing, making.action);
  if (parent) assertInOrganization(parent, caller.viewer.organizationID);
  const name = parseName(input.name);
  const description = input.description === undefined ? "" : parseDescription(input.description);
  if (parent && parent.chain.length >= MAX_DEPTH) throw tooDeep(name, parent.chain.length + 1);
  const id = randomID("prj");
  const project: Project = {
    id,
    organization_id: organizationID,
    parent_id: parent?.id ?? null,
    name,
    description,
    is_template: 0,
    created_by: caller.principal.id,
    created_at: now,
    updated_by: caller.principal.id,
    updated_at: now,
    deleted_at: null,
    chain: [...(parent?.chain ?? []), { id, name, owner: caller.principal.id }]
  };
  // WHY: the General project is made first, so a top-level project can never take its name before it exists.
  // A parent deleted since it was read takes no child.
  const statements = [
    defaultProjectStatement(organizationID, now),
    statement(
      `INSERT INTO projects (id, organization_id, parent_id, name, description, created_by, created_at, updated_by, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?${parent ? " WHERE EXISTS (SELECT 1 FROM projects WHERE id = ? AND deleted_at IS NULL)" : ""}`,
      [id, organizationID, project.parent_id, name, description, caller.principal.id, now, caller.principal.id, now, ...(parent ? [parent.id] : [])]
    ),
    eventStatement(caller, "project.create", null, { project_id: id, name, parent_id: project.parent_id, organization_id: organizationID, ...making.detail }, now, {
      sql: "EXISTS (SELECT 1 FROM projects WHERE id = ?)",
      values: [id]
    })
  ];
  return { project, statements };
}

/** The level of every live project from `rootID` down, counting `rootID` as 1. */
async function subtreeDepths(config: Config, rootID: string): Promise<Map<string, number>> {
  const results = await config.store.query<{ id: string; depth: number }>(`${SUBTREE} SELECT id, MAX(depth) AS depth FROM subtree GROUP BY id`, [rootID]);
  return new Map(results.map((row) => [row.id, row.depth]));
}

async function authorizeTopLevel(config: Config, caller: Caller, project: Project): Promise<{ parent: null }> {
  await authorize(config, caller, "file", { type: "org", id: project.organization_id }, { doing: "Moving a project to the top level of this team" });
  return { parent: null };
}

/**
 * `project` may move to the top level (null) or into another project of its organization that the
 * caller may add to, never inside itself or past MAX_DEPTH.
 */
async function assertNewParent(config: Config, caller: Caller, project: Project, parentID: string | null): Promise<void> {
  if (parentID === project.parent_id) return;
  const [{ parent }, subtree] = await Promise.all([
    parentID === null ? authorizeTopLevel(config, caller, project) : authorizeParent(config, caller, parentID, "Moving a project"),
    subtreeDepths(config, project.id)
  ]);
  if (parent) assertInOrganization(parent, project.organization_id);
  // A project at the top level or directly in General is its maker's alone, so only they put it there.
  if ((parent === null || isDefault(parent)) && project.created_by !== caller.principal.id) {
    const refusal = forbidden(`Only whoever made "${project.name}" can move it to the top level or into General, where it is theirs alone`);
    await deny(config, caller, "manage", projectResource(project), refusal, null);
  }
  if (parent && subtree.has(parent.id)) throw badRequest(`"${project.name}" cannot move inside itself`);
  const lost = await reviewLost(config, caller, projectResource(project), project.chain.slice(0, -1), parent?.chain ?? []);
  if (lost.length > 0) {
    const refusal = forbidden(`A folder above "${project.name}" asks a person to review ${lost.join(", ")} changes, and its new place does not; only someone who may approve them moves it, in the browser`);
    await deny(config, caller, "manage", projectResource(project), refusal, null);
  }
  const depth = (parent?.chain.length ?? 0) + Math.max(...subtree.values());
  if (depth > MAX_DEPTH) throw tooDeep(`${project.name}/…`, depth);
}

export type ProjectPatch = { name?: string; description?: string; parentID?: string | null; isTemplate?: boolean; commentsMode?: CommentsMode | null; review?: ReviewKind[] };

const PROJECT_ACTIONS: Record<keyof ProjectPatch, Action> = {
  name: "manage",
  description: "manage",
  parentID: "manage",
  isTemplate: "template",
  commentsMode: "manage",
  review: "manage"
};

/**
 * What a folder asks to review is a person's to set, never an agent's or a service's, and asking for less only in the
 * browser, so no key that may be an agent's undoes the review its own changes wait for.
 */
async function assertReviewSetter(config: Config, caller: Caller, project: Project, review: ReviewKind[]): Promise<void> {
  await assertReviewsEnabled(config);
  const own = storedReviewKinds(project.review);
  const why =
    caller.principal.kind !== "user" || caller.actor.id !== caller.principal.id
      ? "Only a person, for themselves, sets what a folder asks to review"
      : caller.key && own.some((kind) => !review.includes(kind))
        ? "Asking a folder for less review is done in the browser"
        : null;
  if (why) await deny(config, caller, "manage", projectResource(project), forbidden(why), null);
}

/** Renaming, describing and moving a project, and making it a template, are its admins' to do. */
export async function updateProject(config: Config, caller: Caller, id: string, patch: ProjectPatch): Promise<ProjectSummary> {
  if (patch.commentsMode !== undefined && !(await config.store.hasColumn("projects", "comments_mode"))) {
    throw notEnabled(COMMENTS_NOT_ENABLED);
  }
  if (patch.isTemplate !== undefined) await assertTemplatesEnabled(config);
  const [first, ...more] = actionsFor(patch, PROJECT_ACTIONS, "manage");
  const { project } = await authorizeProject(config, caller, first, id, (project) => ({ then: generalStays(project) }));
  for (const action of more) await authorize(config, caller, action, projectResource(project), { then: generalStays(project) });
  if (patch.review !== undefined) await assertReviewSetter(config, caller, project, patch.review);
  if (patch.parentID !== undefined) await assertNewParent(config, caller, project, patch.parentID);
  const next = {
    name: patch.name === undefined ? project.name : parseName(patch.name),
    description: patch.description === undefined ? project.description : parseDescription(patch.description),
    parent_id: patch.parentID === undefined ? project.parent_id : patch.parentID,
    is_template: patch.isTemplate === undefined ? project.is_template : Number(patch.isTemplate),
    ...(patch.commentsMode === undefined ? {} : { comments_mode: patch.commentsMode }),
    ...(patch.review === undefined ? {} : { review: reviewColumn(patch.review) })
  };
  const changed = Object.fromEntries(Object.entries(next).filter(([field, value]) => (project[field as keyof typeof next] ?? null) !== value));
  if (Object.keys(changed).length > 0) {
    const now = new Date().toISOString();
    // WHY: a move re-checks its parent inside the write, so two moves at once can never make a cycle,
    // and nothing moves under a parent deleted since it was read.
    const moving = "parent_id" in changed && next.parent_id !== null;
    const applied = moving
      ? { sql: "EXISTS (SELECT 1 FROM projects WHERE id = ? AND parent_id = ? AND deleted_at IS NULL)", values: [id, next.parent_id] }
      : { sql: "EXISTS (SELECT 1 FROM projects WHERE id = ? AND deleted_at IS NULL)", values: [id] };
    const { is_template: template, ...stored } = changed;
    const updates: Record<string, unknown> = "review" in stored ? { ...stored, review: patch.review } : stored;
    const [updated] = await writeProject(config, next.name, [
      statement(
        `UPDATE projects SET name = ?, description = ?, parent_id = ?, is_template = ?, ${"comments_mode" in next ? "comments_mode = ?, " : ""}${"review" in next ? "review = ?, " : ""}updated_by = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL${
          moving ? ` AND EXISTS (SELECT 1 FROM projects WHERE id = ? AND deleted_at IS NULL) AND ? NOT IN (${SUBTREE_IDS})` : ""
        }`,
        [
          next.name,
          next.description,
          next.parent_id,
          next.is_template,
          ...("comments_mode" in next ? [next.comments_mode ?? null] : []),
          ...("review" in next ? [next.review ?? null] : []),
          caller.principal.id,
          now,
          id,
          ...(moving ? [next.parent_id, next.parent_id, id] : [])
        ]
      ),
      ...(Object.keys(updates).length > 0 ? [eventStatement(caller, "project.update", null, { project_id: id, ...updates }, now, applied)] : []),
      ...(template === undefined ? [] : [eventStatement(caller, "template.set", null, { resource_type: "project", project_id: id, template: template === 1 }, now, applied)])
    ]);
    if (updated.changes === 0) throw conflict(`"${project.name}" or where it was moving changed meanwhile; read it again`);
  }
  const current = await getLiveProject(config, id, caller.principal.id);
  if (!current) throw notFound("project");
  return summarizeProject(config, current);
}

/** Stars a project for the caller, or unstars it. */
export async function favoriteProject(config: Config, caller: Caller, id: string, favorite: boolean): Promise<FavoriteState> {
  await assertFavoritesEnabled(config);
  await authorizeProject(config, caller, "favorite", id);
  return writeFavorite(config, caller, "project", id, favorite);
}

const count = (n: number, noun: string) => (n === 0 ? "" : `${n} ${noun}${n === 1 ? "" : "s"}`);

/** Only an empty project is deleted, by one of its admins. */
export async function deleteProject(config: Config, caller: Caller, id: string): Promise<void> {
  const { project } = await authorizeProject(config, caller, "delete", id, (project) => ({ then: generalStays(project) }));
  const now = new Date().toISOString();
  // WHY: emptiness is checked by the write itself, so nothing filed in the meantime ends up in a deleted project.
  const [deleted] = await config.store.batch([
    statement(
      `UPDATE projects SET deleted_at = ?, updated_by = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM artifacts WHERE project_id = ? AND deleted_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM projects WHERE parent_id = ? AND deleted_at IS NULL)`,
      [now, caller.principal.id, now, id, id, id]
    ),
    eventStatement(caller, "project.delete", null, { project_id: id, name: project.name }, now, {
      sql: "EXISTS (SELECT 1 FROM projects WHERE id = ? AND deleted_at = ?)",
      values: [id, now]
    })
  ]);
  if (deleted.changes === 0) {
    const held = await config.store.first<{ artifacts: number; projects: number }>(
      `SELECT (SELECT COUNT(*) FROM artifacts WHERE project_id = ? AND deleted_at IS NULL) AS artifacts,
              (SELECT COUNT(*) FROM projects WHERE parent_id = ? AND deleted_at IS NULL) AS projects`,
      [id, id]
    );
    const contents = [count(held?.artifacts ?? 0, "artifact"), count(held?.projects ?? 0, "project")].filter(Boolean).join(" and ");
    throw conflict(contents ? `"${project.name}" still holds ${contents}; move or delete them first` : `"${project.name}" changed while it was being deleted; try again`);
  }
}
