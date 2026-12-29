import {
  allows,
  assertVisibilityCap,
  authorize,
  deny,
  heldGrants,
  keyReaches,
  LIVE_GRANT,
  memberSQL,
  NOUNS,
  refuse,
  sponsorAccessTo,
  type CommentsMode,
  type GrantRole,
  type HeldGrants,
  type Resource,
  type ResourceType
} from "./access";
import {
  artifactResource,
  boundedText,
  deleteBlobs,
  findArtifacts,
  forkArtifact,
  newArtifactResource,
  publishArtifact,
  restoreVersion,
  updateSettings,
  type ArtifactRow,
  type Visibility
} from "./artifacts";
import { buildCaller, callerKeyOf, personCaller, withMembership, type Caller } from "./auth";
import type { Config } from "./config";
import { decodeCursor, keyset, pageOf } from "./cursor";
import { conflict, forbidden, HTTPError, notFound } from "./errors";
import { eventStatement } from "./events";
import { displayName, getHolder, getPrincipal, isLiveKey, principalsByID, removedFrom, type ApiKeyRow, type Principal } from "./identity";
import { getLiveProjects, projectResource, subtreeIDs, SUBTREE_IDS } from "./projects";
import {
  assertReviewsEnabled,
  judgedOn,
  requesterDetail,
  reviewsEnabled,
  reviewDetail,
  reviewedArtifact,
  reviewURL,
  type Approval,
  type Payload,
  type ReviewChange,
  type ReviewReason,
  type ReviewStatus,
  type Upload
} from "./reviews";
import { shareResource, summarizePrincipal, type PrincipalSummary } from "./sharing";
import { marks, statement, type Value } from "./store/store";

export const MAX_NOTE = 2000;

type RequestRow = {
  id: string;
  change: ReviewChange;
  resource_type: ResourceType;
  resource_id: string;
  organization_id: string | null;
  project_id: string | null;
  version: number | null;
  title: string;
  payload: string;
  reasons: string;
  requested_by: string;
  actor_id: string;
  key_id: string | null;
  status: ReviewStatus;
  note: string | null;
  decided_by: string | null;
  decided_at: string | null;
  created_at: string;
  requester_kind: Principal["kind"];
  requester_name: string;
  requester_email: string | null;
  requester_sponsor: string | null;
  decider_kind: Principal["kind"] | null;
  decider_name: string | null;
  decider_email: string | null;
  key_name: string | null;
};

const REQUEST_SELECT = `SELECT r.*, p.kind AS requester_kind, p.name AS requester_name, p.email AS requester_email, p.sponsor_id AS requester_sponsor,
    d.kind AS decider_kind, d.name AS decider_name, d.email AS decider_email, k.name AS key_name
  FROM review_requests r JOIN principals p ON p.id = r.requested_by LEFT JOIN principals d ON d.id = r.decided_by LEFT JOIN api_keys k ON k.id = r.key_id`;

export type ReviewRequestSummary = {
  id: string;
  status: ReviewStatus;
  change: ReviewChange;
  resource_type: ResourceType;
  /** The artifact, a new one's own id included, the project or the organization it changes. */
  resource_id: string;
  project_id: string | null;
  title: string;
  /** The version it publishes, or the one it opens to more people. */
  version: number | null;
  /** How visible it leaves the page once approved; null for a share. */
  visibility: Visibility | null;
  share: { principal: PrincipalSummary; role: GrantRole; expires_at: string | null } | null;
  reasons: ReviewReason[];
  requested_by: PrincipalSummary & { sponsor_id: string | null };
  key: { id: string; name: string | null } | null;
  created_at: string;
  decided_by: PrincipalSummary | null;
  decided_at: string | null;
  /** The decider's note: a person's words, data like anything else read here. */
  note: string | null;
  /** Pending, but asked of a version that is no longer the page's current one, or of a page since deleted: it can only be rejected. */
  outdated: boolean;
  /** Whether the caller may approve or reject it. */
  can_decide: boolean;
  /** Whether it holds files of its own to look at before approving, in its page at url. */
  preview: boolean;
  url: string;
};

/** Why `caller` may decide no request whatever its role: only a person, for themselves, and never with the key that asked. */
function deciderRefusal(caller: Caller, row: Pick<RequestRow, "key_id">): string | null {
  if (caller.principal.kind === "agent") return "An agent cannot approve or reject a review request; a person does";
  if (caller.principal.kind !== "user") return "A service cannot approve or reject a review request; a person does";
  if (caller.actor.id !== caller.principal.id) return "A service acting for someone cannot approve or reject for them; they do it themselves";
  if (row.key_id !== null && caller.key?.id === row.key_id) return "The key that asked cannot decide its own request; decide it in the browser or with another key";
  if (caller.key?.restrictions.review?.length) return "This API key requires review, so it cannot approve or reject a review request; decide it in the browser or with an unrestricted key";
  return null;
}

const requesterOf = (row: RequestRow): Pick<Principal, "id" | "kind" | "sponsor_id"> => ({ id: row.requested_by, kind: row.requester_kind, sponsor_id: row.requester_sponsor });

/** The page, folder or organization a request is about; null for a folder gone since. */
type Subject = { resource: Resource | null; artifact: ArtifactRow | null };

/** What a request is about and what the caller may do with it, as authorize decides now; `judged` is what decides it is judged on. */
type Standing = Subject & { judged: Resource | null; named: boolean; sees: boolean; decides: boolean; refusal: string | null };

/** Each row's subject, read together: a new page's, until it is made, where it goes. */
async function subjectsOf(config: Config, rows: RequestRow[]): Promise<Subject[]> {
  const artifactIDs = [...new Set(rows.filter((row) => row.resource_type === "artifact").map((row) => row.resource_id))];
  const artifacts = new Map((await findArtifacts(config, artifactIDs)).map((artifact) => [artifact.id, artifact]));
  const projectIDs = [...new Set(rows.flatMap((row) => (row.project_id && (row.resource_type === "project" || !artifacts.has(row.resource_id)) ? [row.project_id] : [])))];
  const projects = new Map((await getLiveProjects(config, projectIDs)).map((project) => [project.id, project]));
  return rows.map((row): Subject => {
    if (row.resource_type === "org") return { resource: { type: "org", id: row.resource_id }, artifact: null };
    const project = row.project_id ? projects.get(row.project_id) : undefined;
    if (row.resource_type === "project") return { resource: project ? projectResource(project) : null, artifact: null };
    const artifact = artifacts.get(row.resource_id);
    if (artifact) return { resource: artifactResource(artifact), artifact };
    return { resource: newArtifactResource(row.requested_by, row.resource_id, row.organization_id, project?.chain ?? [], "private"), artifact: null };
  });
}

/**
 * Who decides a request whose key reaches what it changes. The resource it is judged on keeps only part of the folders
 * above the page, so a key limited to a folder inside that part is not asked again whether it reaches them.
 */
const judging = (caller: Caller): Caller =>
  caller.key?.restrictions.projects ? { ...caller, key: { ...caller.key, restrictions: { ...caller.key.restrictions, projects: null } } } : caller;

function standingOf(caller: Caller, row: RequestRow, subject: Subject, grants: HeldGrants): Standing {
  const { resource } = subject;
  const named = row.requested_by === caller.principal.id || row.requester_sponsor === caller.principal.id;
  const refusal = deciderRefusal(caller, row);
  if (!resource) return { ...subject, judged: null, named, sees: named, decides: false, refusal };
  if (!keyReaches(caller, resource)) return { ...subject, judged: null, named, sees: false, decides: false, refusal };
  const judged = judgedOn(JSON.parse(row.reasons) as ReviewReason[], row.requested_by, resource);
  const judge = judging(caller);
  const reviews = allows(judge, sponsorAccessTo(judge, requesterOf(row), judged, grants), "review", judged, grants);
  return { ...subject, judged, named, sees: named || reviews, decides: reviews && refusal === null, refusal };
}

/** Each row's standing for the caller, in order. */
async function standingsOf(config: Config, caller: Caller, rows: RequestRow[]): Promise<Standing[]> {
  const [subjects, grants] = await Promise.all([subjectsOf(config, rows), heldGrants(config, caller)]);
  return rows.map((row, index) => standingOf(caller, row, subjects[index], grants));
}

const payloadOf = (row: Pick<RequestRow, "payload">) => JSON.parse(row.payload) as Payload;

/** A pending request asked of a page that has changed since: another version, another visibility, or deleted. */
function outdated(row: RequestRow, artifact: ArtifactRow | null): boolean {
  const { base } = payloadOf(row);
  if (row.status !== "pending" || !base || !artifact) return false;
  return artifact.deleted_at !== null || artifact.current_version !== base.version || artifact.visibility !== base.visibility;
}

/** The principal a share request gives a role. */
const granteeOf = (payload: Payload) => (payload.replay.call === "share" ? payload.replay.input.principal.principal_id : null);

function summarize(config: Config, row: RequestRow, payload: Payload, standing: Standing, grantees: Map<string, Principal>): ReviewRequestSummary {
  const { replay } = payload;
  const granteeID = granteeOf(payload);
  const grantee = granteeID ? grantees.get(granteeID) : undefined;
  return {
    id: row.id,
    status: row.status,
    change: row.change,
    resource_type: row.resource_type,
    resource_id: row.resource_id,
    project_id: row.project_id,
    title: row.title,
    version: row.version,
    visibility: payload.visibility,
    share: replay.call === "share" && grantee ? { principal: summarizePrincipal(grantee), role: replay.input.role, expires_at: replay.input.expiresAt } : null,
    reasons: JSON.parse(row.reasons) as ReviewReason[],
    requested_by: { ...summarizePrincipal({ id: row.requested_by, kind: row.requester_kind, name: row.requester_name, email: row.requester_email }), sponsor_id: row.requester_sponsor },
    key: row.key_id ? { id: row.key_id, name: row.key_name } : null,
    created_at: row.created_at,
    decided_by: row.decided_by && row.decider_kind ? summarizePrincipal({ id: row.decided_by, kind: row.decider_kind, name: row.decider_name ?? "", email: row.decider_email }) : null,
    decided_at: row.decided_at,
    note: row.note,
    outdated: outdated(row, standing.artifact),
    can_decide: row.status === "pending" && standing.decides,
    preview: payload.upload !== null,
    url: reviewURL(config, row.id)
  };
}

/** Each row summarized for the caller, its payload read once and the grantees its shares name read together. */
async function summaries(config: Config, rows: RequestRow[], standings: Standing[]): Promise<ReviewRequestSummary[]> {
  const payloads = rows.map(payloadOf);
  const grantees = await principalsByID(config.store, payloads.flatMap((payload) => granteeOf(payload) ?? []));
  return rows.map((row, index) => summarize(config, row, payloads[index], standings[index], grantees));
}

export const REVIEW_SCOPES = ["all", "to_review", "requested"] as const;
export type ReviewScope = (typeof REVIEW_SCOPES)[number];

export type ReviewListOptions = { status: ReviewStatus | "all"; scope: ReviewScope; artifactID?: string; projectID?: string; limit: number; cursor?: string };

const NEWEST = keyset("r.created_at", "r.id", "DESC");

/**
 * The requests the caller may see, newest first: those it may decide, and those it or an agent it made asked for. The
 * reads pick every request it might, and each is checked as authorize decides it now, so a page can come back shorter
 * than `limit` with a next_cursor.
 */
export async function listReviewRequests(config: Config, caller: Caller, options: ReviewListOptions): Promise<{ requests: ReviewRequestSummary[]; next_cursor: string | null }> {
  await assertReviewsEnabled(config);
  const grants = await heldGrants(config, caller);
  const now = new Date().toISOString();
  const me = caller.principal.id;
  const asked = { sql: "(r.requested_by = ? OR r.requested_by IN (SELECT id FROM principals WHERE kind = 'agent' AND sponsor_id = ?))", values: [me, me] as Value[] };
  const member = memberSQL(caller, grants, "r.organization_id", now);
  // Who may review a request holds the admin role on what it changes: by owning it, or a folder above it, or by a grant.
  const reviewing = {
    sql: `(${member.sql} OR r.project_id IN (${subtreeIDs(`SELECT g.resource_id, 1 FROM grants g WHERE g.principal_id = ? AND g.resource_type = 'project' AND ${LIVE_GRANT}`)})
      OR r.project_id IN (${subtreeIDs("SELECT id, 1 FROM projects WHERE created_by = ?")})
      OR (r.resource_type = 'artifact' AND (r.resource_id IN (SELECT g.resource_id FROM grants g WHERE g.principal_id = ? AND g.resource_type = 'artifact' AND ${LIVE_GRANT})
        OR r.resource_id IN (SELECT id FROM artifacts WHERE owner_id = ? OR owner_id IN (SELECT id FROM principals WHERE kind = 'agent' AND sponsor_id = ?)))))`,
    values: [...member.values, me, now, me, me, now, me, me] as Value[]
  };
  const reach = options.scope === "requested" ? asked : options.scope === "to_review" ? reviewing : { sql: `(${asked.sql} OR ${reviewing.sql})`, values: [...asked.values, ...reviewing.values] };
  const clauses = [reach.sql];
  const values: Value[] = [...reach.values];
  if (options.status !== "all") {
    clauses.push("r.status = ?");
    values.push(options.status);
  }
  if (options.artifactID) {
    clauses.push("r.resource_type = 'artifact' AND r.resource_id = ?");
    values.push(options.artifactID);
  }
  if (options.projectID) {
    clauses.push(`r.project_id IN (${SUBTREE_IDS})`);
    values.push(options.projectID);
  }
  if (options.cursor) {
    const [createdAt, id] = decodeCursor(options.cursor);
    clauses.push(NEWEST.after);
    values.push(createdAt, createdAt, id);
  }
  const rows = await config.store.query<RequestRow>(`${REQUEST_SELECT} WHERE ${clauses.join(" AND ")} ORDER BY ${NEWEST.by} LIMIT ?`, [...values, options.limit + 1]);
  const { page, next_cursor } = pageOf(rows, options.limit, (row) => [row.created_at, row.id]);
  const standings = await standingsOf(config, caller, page);
  const kept = page.flatMap((row, index) => {
    const standing = standings[index];
    const keeps = options.scope === "requested" ? standing.named && standing.sees : options.scope === "to_review" ? standing.decides : standing.sees;
    return keeps ? [{ row, standing }] : [];
  });
  return { requests: await summaries(config, kept.map(({ row }) => row), kept.map(({ standing }) => standing)), next_cursor };
}

type Found = { row: RequestRow; standing: Standing };

/** A request and the caller's standing on it; null for one that never was. */
async function requestStanding(config: Config, caller: Caller, id: string): Promise<Found | null> {
  const row = await config.store.first<RequestRow>(`${REQUEST_SELECT} WHERE r.id = ?`, [id]);
  return row && { row, standing: (await standingsOf(config, caller, [row]))[0] };
}

/** A request the caller may see, or the same recorded not-found as a missing one. */
async function findRequest(config: Config, caller: Caller, id: string, action: string): Promise<Found> {
  await assertReviewsEnabled(config);
  const found = await requestStanding(config, caller, id);
  if (!found) throw notFound("review request");
  if (!found.standing.sees) await refuse(config, caller, action, notFound("review request"), { review_id: id }, reviewedArtifact(found.row));
  return found;
}

/** One request the caller may see. */
export async function getReviewRequest(config: Config, caller: Caller, id: string): Promise<ReviewRequestSummary> {
  const { row, standing } = await findRequest(config, caller, id, "review.read");
  return (await summaries(config, [row], [standing]))[0];
}

/** What a waiting request asks, as a notification says it: who asked to make which change, to what. */
export type AwaitedRequest = { title: string; change: ReviewChange; version: number | null; visibility: Visibility | null; requester: string };

/** Request `id` while it waits for `caller` to decide it, asking only: what a notification checks before it asks them to. */
export async function awaitingDecisionBy(config: Config, caller: Caller, id: string): Promise<AwaitedRequest | null> {
  const found = await requestStanding(config, caller, id);
  if (found?.row.status !== "pending" || !found.standing.decides) return null;
  const { row } = found;
  return { title: row.title, change: row.change, version: row.version, visibility: payloadOf(row).visibility, requester: displayName(row.requester_name, row.requester_email, row.requested_by) };
}

/**
 * The people who may decide request `id` while it waits, as the gate decides it now: among its page's owner, the
 * makers of the folders above it, whoever holds admin on the page or one of those folders, the organization's admins,
 * members or holders of its admin role, for a request about the organization, and the person who made the agent that
 * asked. Never whoever asked.
 */
export async function decidersOf(config: Config, id: string): Promise<Caller[]> {
  const row = await config.store.first<RequestRow>(`${REQUEST_SELECT} WHERE r.id = ?`, [id]);
  if (row?.status !== "pending") return [];
  const [subject] = await subjectsOf(config, [row]);
  const { resource } = subject;
  const chain = resource && resource.type !== "org" ? resource.chain : [];
  const folders = chain.map((link) => link.id);
  const [admins, members] = await Promise.all([
    config.store.query<{ principal_id: string }>(
      `SELECT g.principal_id FROM grants g WHERE g.role = 'admin' AND ${LIVE_GRANT}
         AND ((g.resource_type = ? AND g.resource_id = ?)${folders.length ? ` OR (g.resource_type = 'project' AND g.resource_id IN (${marks(folders)}))` : ""})`,
      [new Date().toISOString(), row.resource_type === "org" ? "org" : "artifact", row.resource_id, ...folders]
    ),
    row.resource_type === "org"
      ? config.store.query<{ principal_id: string }>("SELECT principal_id FROM organization_members WHERE organization_id = ? AND role = 'admin' AND removed_at IS NULL", [row.resource_id])
      : []
  ]);
  const candidates = new Set(
    [subject.artifact?.owner_id, ...chain.map((link) => link.owner), ...admins.map((admin) => admin.principal_id), ...members.map((member) => member.principal_id), row.requester_sponsor].filter(
      (candidate): candidate is string => typeof candidate === "string" && candidate !== row.requested_by
    )
  );
  const people = (await Promise.all([...candidates].map((candidate) => personCaller(config, candidate)))).filter((caller): caller is Caller => caller !== null);
  const grants = await Promise.all(people.map((caller) => heldGrants(config, caller)));
  return people.filter((caller, index) => standingOf(caller, row, subject, grants[index]).decides);
}

/**
 * Whoever asked, as the caller they were then, for approving to make the change as them: what they may do is checked
 * again now. A disabled account or a key revoked since has nothing left to make it with.
 */
async function askedBy(config: Config, row: RequestRow, payload: Payload): Promise<Caller> {
  const now = new Date().toISOString();
  const delegated = row.actor_id !== row.requested_by;
  const acting = payload.caller.organization_id;
  const [held, actor, key, sponsor, removed] = await Promise.all([
    getHolder(config.store, row.requested_by),
    delegated ? getPrincipal(config.store, row.actor_id) : null,
    row.key_id ? config.store.first<ApiKeyRow>("SELECT * FROM api_keys WHERE id = ?", [row.key_id]) : null,
    row.requester_kind === "agent" && row.requester_sponsor ? getPrincipal(config.store, row.requester_sponsor) : null,
    delegated && acting ? removedFrom(config.store, acting, row.requested_by) : false
  ]);
  const principal = held?.principal;
  const disabled = conflict("Whoever asked for this is disabled now, so it cannot be approved; reject it");
  if (!principal || principal.disabled_at || (delegated && (!actor || actor.disabled_at))) throw disabled;
  if (principal.kind === "agent" && (!sponsor || sponsor.disabled_at)) throw disabled;
  if (row.key_id && (!key || !isLiveKey(key, now))) throw conflict("The key that asked for this was revoked or has expired, so it cannot be approved; reject it");
  const callerKey = key ? callerKeyOf(key) : null;
  // WHY: a service acted for the person where they were then, which never puts back someone an admin removed since.
  const organizationID = delegated ? (removed ? null : acting) : principal.organization_id;
  const built = buildCaller(config, principal, actor ?? principal, callerKey?.restrictions.read_only ? "read" : "write", payload.caller.surface, organizationID, callerKey, false, sponsor);
  return { ...withMembership(built, delegated ? [] : held.memberships), origin: payload.caller.origin };
}

/** Makes the change a request holds, as whoever asked, with `approval`'s writes in its batch. */
function replay(config: Config, requester: Caller, row: RequestRow, payload: Payload, approval: Approval): Promise<unknown> {
  const { replay: call, upload } = payload;
  switch (call.call) {
    case "publish":
      if (!upload) throw new Error(`review request ${row.id} holds no files to publish`);
      return publishArtifact(config, requester, { ...call.input, files: [], stored: { prefix: upload.prefix, files: upload.files, warnings: call.warnings } }, approval);
    case "settings":
      return updateSettings(config, requester, row.resource_id, call.patch, approval);
    case "restore":
      return restoreVersion(config, requester, row.resource_id, call.input, approval);
    case "fork":
      return forkArtifact(config, requester, call.source, call.input, approval);
    case "share": {
      if (call.input.expiresAt !== null && call.input.expiresAt <= new Date().toISOString()) {
        throw conflict("The role this would give has ended already; reject it, and share again if it is still wanted");
      }
      return shareResource(config, requester, call.input, approval);
    }
  }
}

const parseNote = (note: string | undefined) => boundedText(note, "note", MAX_NOTE) || null;

/** What may decide a request at all: a person, for themselves, with share permission on what it changes, and never the key that asked. */
async function decidable(config: Config, caller: Caller, id: string, approving: boolean): Promise<Found & { resource: Resource }> {
  const found = await findRequest(config, caller, id, "review.decide");
  const { row, standing } = found;
  if (row.status !== "pending") throw conflict(`This request was ${row.status} ${row.decided_at ? `on ${row.decided_at.slice(0, 10)}` : "already"}`);
  const { resource, judged } = standing;
  if (!resource || !judged) {
    // Nobody holds a role on a folder deleted since, so whoever asked, a person, or the person whose agent asked, rejects it.
    if (approving || !standing.named || standing.refusal) throw conflict("What this request changes is gone, so only whoever asked can reject it");
    return { ...found, resource: { type: "org", id: row.organization_id } };
  }
  if (standing.refusal) await deny(config, caller, "review", judged, forbidden(standing.refusal), null);
  await authorize(config, judging(caller), "review", judged, { sponsoring: requesterOf(row), doing: `${approving ? "Approving" : "Rejecting"} a change to this ${NOUNS[judged.type]}` });
  return { ...found, resource: judged };
}

/** Rereads a request whose decision failed, for why: decided at the same moment, or outdated since. */
async function failedDecision(config: Config, id: string, error: unknown): Promise<never> {
  const row = await config.store.first<RequestRow>(`${REQUEST_SELECT} WHERE r.id = ?`, [id]);
  if (row && row.status !== "pending") throw conflict(`Someone else ${row.status === "superseded" ? "replaced" : row.status} this request at the same moment`);
  const artifact = row?.resource_type === "artifact" ? ((await findArtifacts(config, [row.resource_id]))[0] ?? null) : null;
  if (row && outdated(row, artifact)) throw conflict(outdatedMessage(row, artifact));
  throw error;
}

function outdatedMessage(row: RequestRow, artifact: ArtifactRow | null): string {
  const { base } = payloadOf(row);
  if (!artifact || !base || artifact.deleted_at) return "The page was deleted since this was asked, so it can only be rejected";
  return artifact.current_version !== base.version
    ? `This was asked of version ${base.version}, and the page is at version ${artifact.current_version} now; it can only be rejected`
    : `This was asked of the page while it was ${base.visibility}, and it is ${artifact.visibility} now; it can only be rejected`;
}

export type Decided = { review: ReviewRequestSummary; result?: unknown };

/**
 * Approves a request: its change is made now, exactly as it was asked, as whoever asked, who must still be able to
 * make it. A request asked of a version that is no longer current only rejects.
 */
export async function approveReviewRequest(config: Config, caller: Caller, id: string, note?: string): Promise<Decided> {
  const text = parseNote(note);
  const { row, standing } = await decidable(config, caller, id, true);
  if (outdated(row, standing.artifact)) throw conflict(outdatedMessage(row, standing.artifact));
  const payload = payloadOf(row);
  if (payload.visibility !== null) await assertVisibilityCap(config, caller, payload.visibility, row.resource_type === "artifact" ? row.resource_id : null);
  const requester = await askedBy(config, row, payload);
  const now = new Date().toISOString();
  // WHY: a request decided meanwhile, or one whose page changed since, sets a status the CHECK on it refuses, which
  // undoes the whole batch, so a change is made once and only of the page as it was asked of.
  const { base } = payload;
  const unchanged = base ? " AND (SELECT current_version FROM artifacts WHERE id = ?) = ? AND (SELECT visibility FROM artifacts WHERE id = ?) = ?" : "";
  const approval: Approval = {
    requestID: id,
    statements: [
      statement(`UPDATE review_requests SET status = CASE WHEN status = 'pending'${unchanged} THEN 'approved' ELSE 'decided again' END, note = ?, decided_by = ?, decided_at = ? WHERE id = ?`, [
        ...(base ? [row.resource_id, base.version, row.resource_id, base.visibility] : []),
        text,
        caller.principal.id,
        now,
        id
      ]),
      eventStatement(caller, "review.approve", reviewedArtifact(row), { ...reviewDetail(row), ...requesterDetail(requesterOf(row)) }, now)
    ]
  };
  let result: unknown;
  try {
    result = await replay(config, requester, row, payload, approval);
  } catch (error) {
    if (!(error instanceof HTTPError) || error.status === 409) await failedDecision(config, id, error);
    throw error instanceof HTTPError ? conflict(`${row.requester_name || "Whoever asked"} can no longer make this change (${error.message}); reject it`) : error;
  }
  return { review: await getReviewRequest(config, caller, id), result };
}

/** Rejects a request: nothing changes, and the files it held are removed. */
export async function rejectReviewRequest(config: Config, caller: Caller, id: string, note?: string): Promise<Decided> {
  const text = parseNote(note);
  const { row } = await decidable(config, caller, id, false);
  const now = new Date().toISOString();
  const [decided] = await config.store.batch([
    statement("UPDATE review_requests SET status = 'rejected', note = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'", [text, caller.principal.id, now, id]),
    eventStatement(caller, "review.reject", reviewedArtifact(row), { ...reviewDetail(row), ...requesterDetail(requesterOf(row)) }, now, {
      sql: "EXISTS (SELECT 1 FROM review_requests WHERE id = ? AND status = 'rejected' AND decided_at = ? AND decided_by = ?)",
      values: [id, now, caller.principal.id]
    })
  ]);
  if (decided.changes === 0) await failedDecision(config, id, conflict("This request was decided at the same moment"));
  const { upload } = payloadOf(row);
  if (upload?.owned) await deleteBlobs(config, upload.prefix);
  return { review: await getReviewRequest(config, caller, id) };
}

/** The files a pending request holds, for the viewer of its preview, who may see it; null for anything else. */
export async function previewUpload(config: Config, caller: Caller, id: string): Promise<Upload | null> {
  if (!(await reviewsEnabled(config))) return null;
  const found = await requestStanding(config, caller, id);
  return found && found.row.status === "pending" && found.standing.sees ? payloadOf(found.row).upload : null;
}

/** The pending requests about an artifact that the caller may see, newest first, for its page. */
export async function pendingFor(config: Config, caller: Caller, artifactID: string): Promise<ReviewRequestSummary[]> {
  // Almost every page has nothing waiting, which one probe of the resource index says.
  const waiting = (await reviewsEnabled(config)) && (await config.store.first("SELECT 1 AS held FROM review_requests WHERE resource_type = 'artifact' AND resource_id = ? AND status = 'pending' LIMIT 1", [artifactID]));
  return waiting ? (await listReviewRequests(config, caller, { status: "pending", scope: "all", artifactID, limit: 20 })).requests : [];
}
