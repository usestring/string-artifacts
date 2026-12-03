import { accessTo, allows, belongsTo, deny, heldGrants, keyLimited, keyReaches, marks, readOnlyRefusal, type HeldGrants, type Resource } from "./access";
import { artifactResource, artifactURL, authorizeArtifact, findArtifacts, getLiveArtifacts, type ArtifactRow } from "./artifacts";
import { parseDetail } from "./audit";
import { buildCaller, OWNER_OVERRIDE, type Caller } from "./auth";
import type { Config } from "./config";
import { decodeCursor, decodeEventCursor, eventCursor, keyset, pageOf } from "./cursor";
import { notEnabled, notFound } from "./errors";
import { recordsAudit } from "./events";
import { displayName, SYSTEM_PRINCIPAL_ID, type Principal } from "./identity";
import type { MarkedType } from "./marks";
import { authorizeProject, getLiveProjects, pathOfProject, projectResource, subtreeIDs, summarizeProject, type Project } from "./projects";
import { queryIn, statement, type Store, type Value } from "./store/store";
import { assertSubscriptionsEnabled, SUBSCRIPTIONS_NOT_ENABLED, subscriptionsEnabled, writeSubscription, type SubscriptionState } from "./subscriptions";

/** What list_events reports, and webhooks deliver, by these names. */
export const EVENT_TYPES = [
  "artifact.created",
  "artifact.published",
  "artifact.settings",
  "artifact.moved",
  "artifact.deleted",
  "artifact.restored",
  "artifact.purged",
  "comment.created",
  "comment.replied",
  "comment.resolved",
  "grant.created",
  "grant.revoked",
  "link.created",
  "link.revoked",
  "review.requested",
  "review.approved",
  "review.rejected",
  "review.superseded",
  "entry.claimed",
  "entry.released",
  "entry.verified",
  "entry.superseded"
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** The actions the event log records under each type: restoring a version publishes it as the next one, and asking for a purge deletes an artifact for good. */
const RECORDED_AS: Record<EventType, string[]> = {
  "artifact.created": ["artifact.create"],
  "artifact.published": ["artifact.publish", "artifact.restore"],
  "artifact.settings": ["artifact.settings"],
  "artifact.moved": ["artifact.move"],
  "artifact.deleted": ["artifact.delete", "artifact.purge_requested"],
  "artifact.restored": ["artifact.restore_from_trash"],
  "artifact.purged": ["artifact.purge"],
  "comment.created": ["comment.create"],
  "comment.replied": ["comment.reply"],
  "comment.resolved": ["comment.resolve"],
  "grant.created": ["grant.create"],
  "grant.revoked": ["grant.revoke"],
  "link.created": ["link.create"],
  "link.revoked": ["link.revoke"],
  "review.requested": ["review.request"],
  "review.approved": ["review.approve"],
  "review.rejected": ["review.reject"],
  "review.superseded": ["review.supersede"],
  "entry.claimed": ["entry.claim"],
  "entry.released": ["entry.release"],
  "entry.verified": ["entry.verify"],
  "entry.superseded": ["entry.supersede"]
};

/** The actions the log records under `types`, for a reader that picks its own rows. */
export const actionsOf = (types: readonly EventType[]) => types.flatMap((type) => RECORDED_AS[type]);

/** What the log records of review requests, whose outcomes whoever asked follows without subscribing. */
const REVIEW_ACTIONS = actionsOf(EVENT_TYPES.filter((type) => type.startsWith("review.")));

const TYPE_OF = new Map(EVENT_TYPES.flatMap((type) => RECORDED_AS[type].map((action) => [action, type] as const)));

/** The type the feed gives an action of the log, null for one it leaves out. */
export const typeOfAction = (action: string): EventType | null => TYPE_OF.get(action) ?? null;

export const FEED_SCOPES = ["subscribed", "visible"] as const;
export type FeedScope = (typeof FEED_SCOPES)[number];

/** An event as the feed gives it: what happened, to what and by whom, never the audit log's key, address, user agent or detail. */
export type FeedEvent = {
  id: number;
  at: string;
  type: EventType;
  /** A service acting for someone is that person; external when they acted from outside the organization it happened in. */
  actor: { kind: Principal["kind"]; name: string; external: boolean };
  artifact_id: string | null;
  /** The project it happened in, null when the reader cannot see that project. */
  project_id: string | null;
  /** The version published, or the one a comment was made on. */
  version?: number;
  comment_id?: string;
  summary: string;
};

type EventRow = {
  id: number;
  at: string;
  action: string;
  artifact_id: string | null;
  project_id: string | null;
  organization_id: string | null;
  target_principal_id: string | null;
  detail: string;
  actor_id: string;
  actor_kind: Principal["kind"];
  actor_name: string;
  actor_email: string | null;
  actor_organization_id: string | null;
  actor_created_at: string;
  actor_disabled_at: string | null;
  target_name: string | null;
  target_email: string | null;
};

// WHY: a service acting for someone did it as that person, whom on_behalf_of names.
const EVENT_SELECT = `SELECT e.id, e.at, e.action, e.artifact_id, e.project_id, e.organization_id, e.target_principal_id, e.detail,
    p.id AS actor_id, p.kind AS actor_kind, p.name AS actor_name, p.email AS actor_email, p.organization_id AS actor_organization_id,
    p.created_at AS actor_created_at, p.disabled_at AS actor_disabled_at, t.name AS target_name, t.email AS target_email
  FROM events e JOIN principals p ON p.id = COALESCE(e.on_behalf_of, e.actor_id) LEFT JOIN principals t ON t.id = e.target_principal_id`;

/** Events recorded in a project `roots` selects or one inside it, or moving an artifact out of one; `roots`' values twice. */
function inProjects(store: Store, roots: string): string {
  const projects = subtreeIDs(roots);
  return `(e.project_id IN (${projects}) OR (e.action = 'artifact.move' AND ${store.jsonValue("e.detail", "from", "text")} IN (${projects})))`;
}

/**
 * Events about an artifact the caller subscribes to, or in a project it subscribes to, as inProjects has them, and
 * about the review requests it made; the caller's id four times.
 */
const subscribedSQL = (store: Store) =>
  `(e.artifact_id IN (SELECT resource_id FROM subscriptions WHERE principal_id = ? AND resource_type = 'artifact')
  OR ${inProjects(store, "SELECT resource_id, 1 FROM subscriptions WHERE principal_id = ? AND resource_type = 'project'")}
  OR (e.target_principal_id = ? AND e.action IN (${marks(REVIEW_ACTIONS)})))`;

const FEED_NOT_ENABLED = "The events feed is not enabled yet: this server's database is waiting for migration 0011_organizations_audit.sql";

/** How much of the log one call reads at most, so a reader far behind catches up a stretch at a time. */
const SPAN = 10_000;

// WHY: titles and names are anyone's text, and a summary is a line agents read; none of it may break that line.
export const plain = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
export const quoted = (text: string) => `“${plain(text)}”`;

const SETTINGS: Record<string, string> = { title: "title", description: "description", visibility: "visibility", comments_mode: "who can comment" };

function listed(words: string[]): string {
  return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** One line on what happened, naming only what the reader may see. */
function summarize(type: EventType, row: EventRow, detail: Record<string, unknown>, artifact: ArtifactRow | null, project: Project | null): string {
  const who = plain(displayName(row.actor_name, row.actor_email, row.actor_id));
  const what = artifact ? quoted(artifact.title) : project ? `the project ${quoted(pathOfProject(project))}` : "something";
  const grantee = row.target_principal_id ? plain(displayName(row.target_name, row.target_email, row.target_principal_id)) : "someone";
  switch (type) {
    case "artifact.created":
      return `${who} created ${what}`;
    case "artifact.published":
      return row.action === "artifact.restore" ? `${who} restored v${detail.restored_from} of ${what} as v${detail.version}` : `${who} published v${detail.version} of ${what}`;
    case "artifact.settings": {
      const changed = Object.keys(SETTINGS).filter((field) => field in detail);
      return `${who} changed the ${changed.length ? listed(changed.map((field) => SETTINGS[field])) : "settings"} of ${what}`;
    }
    case "artifact.moved":
      return `${who} moved ${what}${project ? ` to ${quoted(pathOfProject(project))}` : ""}`;
    case "artifact.deleted":
      return `${who} deleted ${what}${row.action === "artifact.purge_requested" ? " for good" : ""}`;
    case "artifact.restored":
      return `${who} restored ${what} from the trash`;
    case "artifact.purged":
      return `${what} was purged from the trash`;
    case "comment.created":
      return `${who} commented on ${what}`;
    case "comment.replied":
      return `${who} replied to a comment on ${what}`;
    case "comment.resolved":
      return `${who} resolved a comment on ${what}`;
    case "grant.created":
      return `${who} ${detail.override === OWNER_OVERRIDE ? "used the owner override to share" : "shared"} ${what} with ${grantee} as ${detail.role}`;
    case "grant.revoked":
      return `${who} stopped sharing ${what} with ${grantee}`;
    case "link.created":
      return `${who} made a share link for ${what}`;
    case "link.revoked":
      return `${who} revoked a share link of ${what}${detail.reissued ? " and made a new one" : ""}`;
    case "review.requested":
      return `${who} asked to ${reviewed(detail, artifact, project, false)}`;
    case "review.approved":
      return `${who} approved ${reviewed(detail, artifact, project, true)}`;
    case "review.rejected":
      return `${who} rejected ${reviewed(detail, artifact, project, true)}`;
    case "review.superseded":
      return `${who} asked again, replacing an earlier request for ${reviewed(detail, artifact, project, true)}`;
    case "entry.claimed":
      return `${who} claimed ${what}`;
    case "entry.released":
      return detail.forced ? `${who} ended ${grantee}'s claim on ${what}` : `${who} released ${what}`;
    case "entry.verified":
      return `${who} verified v${detail.version} of ${what}`;
    case "entry.superseded":
      return detail.superseded_by ? `${who} marked ${what} superseded` : `${who} marked ${what} current again`;
  }
}

/** The change a review request asks for, as "publish v2 of “Plan”", or with `ing` "publishing v2 of “Plan”". */
function reviewed(detail: Record<string, unknown>, artifact: ArtifactRow | null, project: Project | null, ing: boolean): string {
  const title = typeof detail.title === "string" ? detail.title : "";
  const what = artifact ? quoted(artifact.title) : detail.resource_type === "artifact" && title ? quoted(title) : project ? `the project ${quoted(pathOfProject(project))}` : title ? quoted(title) : "something";
  if (detail.change === "publish") return `${ing ? "publishing" : "publish"} v${detail.version} of ${what}`;
  if (detail.change === "visibility") return `${ing ? "making" : "make"} ${what} ${detail.visibility === "org" ? "visible to its team" : "public"}`;
  const grantee = typeof detail.grantee_name === "string" ? plain(detail.grantee_name) : "someone";
  return `${ing ? "sharing" : "share"} ${what}${grantee === "someone" ? "" : ` with ${grantee}`}${typeof detail.role === "string" ? ` as ${detail.role}` : ""}`;
}

/** Whoever did each of the rows that happened in an organization, as a caller with the grants they hold, to judge which acted from outside it. */
async function actorsOf(config: Config, rows: EventRow[]): Promise<Map<string, { caller: Caller; grants: HeldGrants }>> {
  const principals = new Map<string, Principal>();
  for (const row of rows) {
    if (row.organization_id === null || row.actor_id === SYSTEM_PRINCIPAL_ID) continue;
    principals.set(row.actor_id, {
      id: row.actor_id,
      kind: row.actor_kind,
      email: row.actor_email,
      name: row.actor_name,
      organization_id: row.actor_organization_id,
      created_at: row.actor_created_at,
      disabled_at: row.actor_disabled_at
    });
  }
  const actors = await Promise.all(
    [...principals.values()].map(async (principal) => {
      const caller = buildCaller(config, principal, principal, "read", "rest", principal.organization_id);
      return [principal.id, { caller, grants: await heldGrants(config, caller) }] as const;
    })
  );
  return new Map(actors);
}

/**
 * Whether whoever did it acted from outside the organization it happened in: as comments decide of their authors,
 * neither a member of it nor holding a role on it, which an agent never is without a grant. A comment's event
 * records it as it was written.
 */
function external(row: EventRow, detail: Record<string, unknown>, actors: Map<string, { caller: Caller; grants: HeldGrants }>): boolean {
  if (typeof detail.external === "boolean") return detail.external;
  const actor = actors.get(row.actor_id);
  return actor !== undefined && !belongsTo(actor.caller, row.organization_id, actor.grants);
}

/** The ids once each, in order, leaving out what names nothing. */
export const distinct = (ids: (string | null | undefined)[]) => [...new Set(ids.filter((id): id is string => typeof id === "string" && id !== ""))];

/** The artifacts, deleted ones too when `deleted`, and the live projects among the ids, with what the caller may do with each, as authorize decides now. */
async function lookUp(config: Config, caller: Caller, artifactIDs: string[], projectIDs: string[], deleted: boolean) {
  const [grants, artifacts, projects] = await Promise.all([
    heldGrants(config, caller),
    (deleted ? findArtifacts : getLiveArtifacts)(config, artifactIDs),
    getLiveProjects(config, projectIDs)
  ]);
  return {
    grants,
    artifacts: new Map(artifacts.map((artifact) => [artifact.id, artifact])),
    projects: new Map(projects.map((project) => [project.id, project])),
    reads: (resource: Resource) => allows(caller, accessTo(caller, resource, grants), "read", resource, grants)
  };
}

/**
 * The rows `caller` may see, in order, as the feed gives them. Each is checked as reading what it is about would
 * be, now, so a role lost since hides it: an artifact, deleted or not, or for a grant on one, a project. A thread
 * internal to an organization stays with its members, and who a grant names with whoever it names, made it, or may
 * see the resource's grants. `publicLinks` counts what a public link opens, which only a subscription asks for.
 */
async function feedEvents(config: Config, caller: Caller, rows: EventRow[], publicLinks: boolean): Promise<FeedEvent[]> {
  const found = await lookUp(config, caller, distinct(rows.map((row) => row.artifact_id)), distinct(rows.map((row) => row.project_id)), true);
  const { grants } = found;
  const seen = rows.flatMap((row) => {
    const type = TYPE_OF.get(row.action);
    const detail = parseDetail(row.detail);
    // WHY: a reopened thread was recorded as comment.resolve before comment.reopen existed.
    if (!type || (row.action === "comment.resolve" && detail.resolved === false)) return [];
    const artifact = row.artifact_id === null ? null : found.artifacts.get(row.artifact_id);
    const project = (row.project_id && found.projects.get(row.project_id)) || null;
    // A request for a page not made yet is about the project it goes in until it is.
    const reviewing = type.startsWith("review.");
    const resource: Resource | null = artifact
      ? artifactResource(artifact)
      : artifact === null && project && detail.resource_type === "project"
        ? projectResource(project)
        : reviewing && detail.resource_type === "org" && row.organization_id
          ? { type: "org", id: row.organization_id }
          : reviewing && project
            ? projectResource(project)
            : null;
    if (!resource) return [];
    const access = accessTo(caller, resource, grants);
    if (!allows(caller, access, "read", resource, grants) || (!publicLinks && access?.via === "public")) return [];
    if (type.startsWith("comment.") && detail.internal === true && !belongsTo(caller, artifact?.organization_id ?? null, grants)) return [];
    const named = row.target_principal_id === caller.principal.id || row.actor_id === caller.principal.id;
    if (type.startsWith("grant.") && !named && !allows(caller, access, "grants", resource, grants)) return [];
    // A request reaches whoever asked, their sponsor, and those who may decide it.
    if (reviewing && !named && detail.sponsor_id !== caller.principal.id && !allows(caller, access, "review", resource, grants)) return [];
    return [{ row, type, detail, artifact: artifact ?? null, project: project && found.reads(projectResource(project)) ? project : null }];
  });
  const actors = await actorsOf(config, seen.map(({ row }) => row));
  return seen.map(({ row, type, detail, artifact, project }) => ({
    id: row.id,
    at: row.at,
    type,
    actor: { kind: row.actor_kind, name: displayName(row.actor_name, row.actor_email, row.actor_id), external: external(row, detail, actors) },
    artifact_id: row.artifact_id,
    project_id: project?.id ?? null,
    ...(typeof detail.version === "number" ? { version: detail.version } : {}),
    ...(typeof detail.comment_id === "string" ? { comment_id: detail.comment_id } : {}),
    summary: summarize(type, row, detail, artifact, project)
  }));
}

export type EventQuery = {
  /** subscribed, the default once migration 0015 makes subscriptions, or visible. */
  scope?: FeedScope;
  resource?: { type: MarkedType; id: string };
  types?: readonly EventType[];
  limit: number;
};

async function aboutResource(config: Config, caller: Caller, resource: NonNullable<EventQuery["resource"]>): Promise<{ sql: string; values: Value[] }> {
  if (resource.type === "artifact") {
    await authorizeArtifact(config, caller, "read", resource.id, { trashed: true });
    return { sql: "e.artifact_id = ?", values: [resource.id] };
  }
  await authorizeProject(config, caller, "read", resource.id);
  return { sql: inProjects(config.store, "SELECT CAST(? AS TEXT), 1"), values: [resource.id, resource.id] };
}

/** What reading the log for `query` looks at: its scope, the conditions on `e` that pick its rows, and the newest event id. */
type Reading = { scope: FeedScope; clauses: string[]; values: Value[]; end: number };

async function reading(config: Config, caller: Caller, query: EventQuery): Promise<Reading> {
  const [audited, subscribing, about, newest] = await Promise.all([
    recordsAudit(config.store),
    subscriptionsEnabled(config),
    query.resource ? aboutResource(config, caller, query.resource) : null,
    config.store.first<{ top: number | null }>("SELECT MAX(id) AS top FROM events")
  ]);
  if (!audited) throw notEnabled(FEED_NOT_ENABLED);
  const scope = query.scope ?? (subscribing ? "subscribed" : "visible");
  if (scope === "subscribed" && !subscribing) throw notEnabled(SUBSCRIPTIONS_NOT_ENABLED);
  const actions = actionsOf(query.types ?? EVENT_TYPES);
  const clauses = [`e.action IN (${marks(actions)})`];
  const values: Value[] = [...actions];
  if (about) {
    clauses.push(about.sql);
    values.push(...about.values);
  }
  if (scope === "subscribed") {
    clauses.push(subscribedSQL(config.store));
    values.push(caller.principal.id, caller.principal.id, caller.principal.id, caller.principal.id, ...REVIEW_ACTIONS);
  }
  return { scope, clauses, values, end: Number(newest?.top ?? 0) };
}

/**
 * The first `limit` events the caller may see among the ones `read` picks with an id in (after, upTo], oldest first,
 * or newest first, reading on through the window until it has them. `reached` is the last event given when there are
 * more to give, and null when the window holds no more the caller may see.
 */
async function readWindow(config: Config, caller: Caller, read: Reading, after: number, upTo: number, newestFirst: boolean, limit: number): Promise<{ events: FeedEvent[]; reached: number | null }> {
  const events: FeedEvent[] = [];
  let [low, high] = [after, upTo];
  // WHY: the rows read are every event the conditions pick, most of which a caller who sees little may not see, so
  // each read is twice the last, up to 2,000, and a window of SPAN rows takes a handful of reads at most.
  for (let most = limit * 4; ; most = Math.min(most * 2, 2000)) {
    const rows = await config.store.query<EventRow>(
      `${EVENT_SELECT} WHERE ${read.clauses.join(" AND ")} AND e.id > ? AND e.id <= ? ORDER BY e.id${newestFirst ? " DESC" : ""} LIMIT ?`,
      [...read.values, low, high, most]
    );
    for (const event of await feedEvents(config, caller, rows, read.scope === "subscribed")) {
      if (events.length === limit) return { events, reached: events[limit - 1].id };
      events.push(event);
    }
    if (rows.length < most) return { events, reached: null };
    const last = rows[rows.length - 1].id;
    if (newestFirst) high = last - 1;
    else low = last;
  }
}

export type EventPage = { scope: FeedScope; events: FeedEvent[]; next_cursor: string; has_more: boolean };

/**
 * What happened, in the order it was committed, which event ids follow on every store. With `since`, what came
 * after it, oldest first, and a next_cursor past the last event given, or past everything read when there is no more
 * to give; without it, the latest events and a next_cursor at the end of the log. A call reads at most SPAN events
 * of the log, so has_more can be true with no events given.
 */
export async function listEvents(config: Config, caller: Caller, query: EventQuery & { since?: string }): Promise<EventPage> {
  const since = query.since === undefined ? undefined : decodeEventCursor(query.since);
  const read = await reading(config, caller, query);
  if (since === undefined) {
    const latest = await readWindow(config, caller, read, Math.max(0, read.end - SPAN), read.end, true, query.limit);
    return { scope: read.scope, events: latest.events.reverse(), next_cursor: eventCursor(read.end), has_more: false };
  }
  const upTo = Math.min(read.end, since + SPAN);
  const { events, reached } = await readWindow(config, caller, read, since, upTo, false, query.limit);
  return { scope: read.scope, events, next_cursor: eventCursor(Math.max(reached ?? upTo, since)), has_more: reached !== null || upTo < read.end };
}

/** What a webhook takes from the log: its organization's events, or one project's and its subprojects', of `types`, null for every type. */
export type WebhookFilter = { organizationID: string; projectID: string | null; types: readonly EventType[] | null };

/**
 * The events `filter` picks with an id in (after, upTo], oldest first, reading at most `limit`, and of those the ones
 * the webhook's creator may see now, as the feed gives them. `last` is where the next read goes on from: the last
 * event read, or `upTo` once there are no more.
 */
export async function webhookEvents(
  config: Config,
  creator: Caller,
  filter: WebhookFilter,
  after: number,
  upTo: number,
  limit: number
): Promise<{ events: FeedEvent[]; last: number }> {
  const actions = actionsOf(filter.types ?? EVENT_TYPES);
  const scope =
    filter.projectID === null
      ? { sql: "e.organization_id = ?", values: [filter.organizationID] }
      : { sql: inProjects(config.store, "SELECT CAST(? AS TEXT), 1"), values: [filter.projectID, filter.projectID] };
  const rows = await config.store.query<EventRow>(
    `${EVENT_SELECT} WHERE e.action IN (${marks(actions)}) AND ${scope.sql} AND e.id > ? AND e.id <= ? ORDER BY e.id LIMIT ?`,
    [...actions, ...scope.values, after, upTo, limit]
  );
  return { events: await feedEvents(config, creator, rows, false), last: rows.length < limit ? upTo : rows[rows.length - 1].id };
}

/**
 * The events among `ids` that `caller` may see now, as the feed gives them, by id. `publicLinks` counts what a public
 * link opens, as for someone named in what happened, such as a person mentioned on a public page.
 */
export async function eventsByID(config: Config, caller: Caller, ids: number[], publicLinks = false): Promise<Map<number, FeedEvent>> {
  const rows = await queryIn<EventRow>(config.store, ids, (slice) => statement(`${EVENT_SELECT} WHERE e.id IN (${marks(slice)})`, slice));
  rows.sort((a, b) => a.id - b.id);
  return new Map((await feedEvents(config, caller, rows, publicLinks)).map((event) => [event.id, event]));
}

/** The latest events older than `before`, newest first, for a page that reads back in time, and where it goes on from: null at the start of the log. */
export async function recentEvents(config: Config, caller: Caller, query: EventQuery & { before?: number }): Promise<{ scope: FeedScope; events: FeedEvent[]; older: number | null }> {
  const read = await reading(config, caller, query);
  const upTo = Math.min(read.end, (query.before ?? read.end + 1) - 1);
  const after = Math.max(0, upTo - SPAN);
  const { events, reached } = await readWindow(config, caller, read, after, upTo, true, query.limit);
  return { scope: read.scope, events, older: reached ?? (after > 0 ? after + 1 : null) };
}

/**
 * A key limited to projects or artifacts leaves alone what is outside them: the artifact, deleted or not, or the live
 * project must be inside them, and anything else is missing to it. As authorize does, it records a refusal only of what exists.
 */
async function assertKeyReaches(config: Config, caller: Caller, type: MarkedType, id: string): Promise<void> {
  if (!keyLimited(caller)) return;
  const [resource] = type === "artifact" ? (await findArtifacts(config, [id])).map(artifactResource) : (await getLiveProjects(config, [id])).map(projectResource);
  if (!resource) throw notFound(type);
  if (!keyReaches(caller, resource)) await deny(config, caller, "subscribe", resource, notFound(type), null);
}

/**
 * Subscribes the caller to an artifact or project it can open, or unsubscribes it. Unsubscribing removes only the
 * caller's own row and answers the same whatever the resource is, so it needs no role on it: what the caller can
 * no longer open, or what was deleted, can still be dropped, except outside the projects its key is limited to.
 */
export async function setSubscription(config: Config, caller: Caller, type: MarkedType, id: string, subscribed: boolean): Promise<SubscriptionState> {
  await assertSubscriptionsEnabled(config);
  if (!subscribed) {
    const readOnly = readOnlyRefusal(caller, "subscribe");
    if (readOnly) await deny(config, caller, "subscribe", { type, id }, readOnly, null);
    await assertKeyReaches(config, caller, type, id);
  } else if (type === "artifact") await authorizeArtifact(config, caller, "subscribe", id);
  else await authorizeProject(config, caller, "subscribe", id);
  return writeSubscription(config, caller, type, id, subscribed);
}

export type Subscription = { resource_type: MarkedType; resource_id: string; name: string; url: string; created_at: string };

const SUBSCRIPTION_KEY = "(s.resource_type || ':' || s.resource_id)";
const NEWEST_FIRST = keyset("s.created_at", SUBSCRIPTION_KEY, "DESC");

type SubscriptionRow = { resource_type: MarkedType; resource_id: string; created_at: string; sort_key: string };

/**
 * What the caller subscribes to, newest first, leaving out what it can no longer open and what was deleted, so a
 * page can come back shorter than `limit` with a next_cursor.
 */
export async function listSubscriptions(config: Config, caller: Caller, page: { limit: number; cursor?: string }): Promise<{ subscriptions: Subscription[]; next_cursor: string | null }> {
  await assertSubscriptionsEnabled(config);
  const clauses = ["s.principal_id = ?"];
  const values: Value[] = [caller.principal.id];
  if (page.cursor) {
    const [createdAt, key] = decodeCursor(page.cursor);
    clauses.push(NEWEST_FIRST.after);
    values.push(createdAt, createdAt, key);
  }
  const rows = await config.store.query<SubscriptionRow>(
    `SELECT s.resource_type, s.resource_id, s.created_at, ${SUBSCRIPTION_KEY} AS sort_key FROM subscriptions s WHERE ${clauses.join(" AND ")} ORDER BY ${NEWEST_FIRST.by} LIMIT ?`,
    [...values, page.limit + 1]
  );
  const { page: held, next_cursor } = pageOf(rows, page.limit, (row) => [row.created_at, row.sort_key]);
  const ids = (type: MarkedType) => held.filter((row) => row.resource_type === type).map((row) => row.resource_id);
  const found = await lookUp(config, caller, ids("artifact"), ids("project"), false);
  const subscriptions = held.flatMap((row): Subscription[] => {
    const at = { resource_type: row.resource_type, resource_id: row.resource_id, created_at: row.created_at };
    const artifact = row.resource_type === "artifact" ? found.artifacts.get(row.resource_id) : undefined;
    if (artifact) return found.reads(artifactResource(artifact)) ? [{ ...at, name: artifact.title, url: artifactURL(config, artifact.id) }] : [];
    const project = row.resource_type === "project" ? found.projects.get(row.resource_id) : undefined;
    if (!project || !found.reads(projectResource(project))) return [];
    const summary = summarizeProject(config, project);
    return [{ ...at, name: summary.path, url: summary.url }];
  });
  return { subscriptions, next_cursor };
}
