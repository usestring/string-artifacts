import { accessTo, allows, belongsTo, heldGrants, type ChainLink, type Resource, type ResourceType } from "./access";
import type { FileEntry, ForkInput, PublishInput, RestoreInput, SettingsPatch, Visibility } from "./artifacts";
import { buildCaller, type Caller } from "./auth";
import type { Config } from "./config";
import { randomID } from "./crypto_helpers";
import { badRequest, notEnabled, oneOf, tooManyRequests } from "./errors";
import { eventStatement, type CallOrigin } from "./events";
import { getPrincipal, type Principal } from "./identity";
import type { Surface } from "./provenance";
import { OPENNESS, REVIEW_KINDS, type ReviewKind } from "./restrictions";
import type { SecretFinding } from "./secret_scan";
import type { ShareInput } from "./sharing";
import { marks, statement, type Statement } from "./store/store";

export const REVIEWS_NOT_ENABLED = "Reviews are not enabled yet: this server's database is waiting for migration 0023_review_requests.sql";

export function reviewsEnabled(config: Config): Promise<boolean> {
  return config.store.hasTable("review_requests");
}

export async function assertReviewsEnabled(config: Config): Promise<void> {
  if (!(await reviewsEnabled(config))) throw notEnabled(REVIEWS_NOT_ENABLED);
}

/** A list of review kinds as a tool or form sends it, in REVIEW_KINDS' order; null and an empty list ask for none. */
export function parseReviewKinds(value: unknown, field = "review"): ReviewKind[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw badRequest(`${field} must be a list of ${REVIEW_KINDS.join(", ")}`);
  const kinds = new Set(value.map((kind) => oneOf(REVIEW_KINDS, kind, field)));
  return REVIEW_KINDS.filter((kind) => kinds.has(kind));
}

/** A folder's stored list. A kind this code does not know, which newer code may have written, counts as publish, the strictest. */
export function storedReviewKinds(stored: string | null | undefined): ReviewKind[] {
  if (!stored) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return ["publish"];
  }
  if (!Array.isArray(parsed)) return ["publish"];
  const known = new Set(parsed.map((kind) => ((REVIEW_KINDS as readonly unknown[]).includes(kind) ? (kind as ReviewKind) : "publish")));
  return REVIEW_KINDS.filter((kind) => known.has(kind));
}

/** What a folder stores for `kinds`: null for none. */
export const reviewColumn = (kinds: ReviewKind[]): string | null => (kinds.length ? JSON.stringify(kinds) : null);

/** A setting that asks for review, and where it is set: on the key the call came with, or on a folder the page is in. */
export type ReviewReason = { kind: ReviewKind; by: "key" | "project"; project_id: string | null };

/** The least visible a page may be for a version that reaches it, or a widening to it, to wait under each kind. */
const REACH: Record<ReviewKind, Visibility> = { publish: "private", org: "org", public: "public", outside: "public" };

/** The reasons among `reasons` that ask a person to approve a version reaching whoever `visibility` lets in. */
const reaching = (reasons: ReviewReason[], visibility: Visibility) => reasons.filter((reason) => OPENNESS[REACH[reason.kind]] <= OPENNESS[visibility]);

/** A folder of a chain, with what it stores that it asks to review when its project's chain was read with them. */
type ReviewedLink = Pick<ChainLink, "id"> & { review?: string | null };

/** What the folders of `chain` ask for, the folder that asks beside each kind. A chain read with every folder's review needs no query. */
async function folderReasons(config: Config, chain: ReviewedLink[]): Promise<ReviewReason[]> {
  if (chain.length === 0) return [];
  let links = chain;
  if (!chain.every((link) => link.review !== undefined)) {
    const ids = chain.map((link) => link.id);
    const rows = await config.store.query<{ id: string; review: string | null }>(`SELECT id, review FROM projects WHERE id IN (${marks(ids)}) AND review IS NOT NULL`, ids);
    links = ids.map((id) => ({ id, review: rows.find((row) => row.id === id)?.review ?? null }));
  }
  return links.flatMap((link) => storedReviewKinds(link.review).map((kind): ReviewReason => ({ kind, by: "project", project_id: link.id })));
}

/** The kinds the folders of `chain` ask for, in REVIEW_KINDS' order; none before migration 0023. */
export async function folderReviewKinds(config: Config, chain: Pick<ChainLink, "id">[]): Promise<ReviewKind[]> {
  if (!(await reviewsEnabled(config))) return [];
  const asked = new Set((await folderReasons(config, chain)).map((reason) => reason.kind));
  return REVIEW_KINDS.filter((kind) => asked.has(kind));
}

/** Every review the caller's key and the folders of `chain` ask for; none before migration 0023. */
export async function reviewReasons(config: Config, caller: Caller, chain: Pick<ChainLink, "id">[]): Promise<ReviewReason[]> {
  if (!(await reviewsEnabled(config))) return [];
  const key = (caller.key?.restrictions.review ?? []).map((kind): ReviewReason => ({ kind, by: "key", project_id: null }));
  return [...key, ...(await folderReasons(config, chain))];
}

/**
 * What deciding a change of `resource` is judged on. When a folder asked for the review, whoever asked owning the page
 * counts for nothing, so someone who governs the folder, or another admin of the page, decides. Nor does a role on a
 * folder inside the highest one that asked, which an editor of that folder gets by making one there.
 */
export function judgedOn(reasons: ReviewReason[], requesterID: string, resource: Resource): Resource {
  if (!reasons.some((reason) => reason.by === "project") || resource.type === "org") return resource;
  const asking = new Set(reasons.map((reason) => reason.project_id));
  const top = resource.chain.findIndex((link) => asking.has(link.id));
  const judged = top < 0 ? resource : { ...resource, chain: resource.chain.slice(0, top + 1) };
  return judged.type === "artifact" && judged.owner_id === requesterID ? { ...judged, owner_id: "" } : judged;
}

/** A person deciding for themselves in the browser, who could approve it, makes a change at once; everyone else asks. */
async function decidesItself(config: Config, caller: Caller, resource: Resource, reasons: ReviewReason[]): Promise<boolean> {
  if (caller.key || caller.principal.kind !== "user" || caller.actor.id !== caller.principal.id) return false;
  const grants = await heldGrants(config, caller);
  const judged = judgedOn(reasons, caller.principal.id, resource);
  return allows(caller, accessTo(caller, judged, grants), "review", judged, grants);
}

/** What a publish to a page `current` (null for a new one) leaving it `visibility` waits for, and where the page is or goes. */
export type PublishChange = { current: Visibility | null; visibility: Visibility; chain: Pick<ChainLink, "id">[]; resource: Resource };

/**
 * How a publish goes under review. `content` holds the version back: something asks to review every version
 * reaching the people the page lets in. `widen` publishes it as the page is (a new one private) and asks for
 * making it more visible. Null goes ahead.
 */
export async function publishReview(config: Config, caller: Caller, change: PublishChange): Promise<{ waits: "content" | "widen"; reasons: ReviewReason[] } | null> {
  const reasons = await reviewReasons(config, caller, change.chain);
  if (reasons.length === 0) return null;
  const base: Visibility = change.current ?? "private";
  const widens = OPENNESS[change.visibility] > OPENNESS[base];
  const content = reaching(reasons, widens ? base : change.visibility);
  const waits = content.length > 0 ? "content" : widens && reaching(reasons, change.visibility).length > 0 ? "widen" : null;
  const asked = reaching(reasons, change.visibility);
  if (!waits || (await decidesItself(config, caller, change.resource, asked))) return null;
  return { waits, reasons: asked };
}

/** Why making a page `to` from `from` waits for review; empty when it goes ahead. */
export async function widenReview(config: Config, caller: Caller, change: { from: Visibility; to: Visibility; chain: Pick<ChainLink, "id">[]; resource: Resource }): Promise<ReviewReason[]> {
  if (OPENNESS[change.to] <= OPENNESS[change.from]) return [];
  const reasons = reaching(await reviewReasons(config, caller, change.chain), change.to);
  return reasons.length > 0 && !(await decidesItself(config, caller, change.resource, reasons)) ? reasons : [];
}

/**
 * Why a new or wider link of a page that opens only through its links waits for review, as making the page public
 * would; empty when it goes ahead. No request holds a link, so its caller refuses it instead.
 */
export async function linkReview(config: Config, caller: Caller, change: { chain: Pick<ChainLink, "id">[]; resource: Resource }): Promise<ReviewReason[]> {
  const reasons = reaching(await reviewReasons(config, caller, change.chain), "public");
  return reasons.length > 0 && !(await decidesItself(config, caller, change.resource, reasons)) ? reasons : [];
}

/**
 * Whether `grantee` is outside the organization: a person, or the person whose agent it is, who neither belongs
 * to it nor holds a role on it. A resource of no organization has nobody inside.
 */
export async function outsideOf(config: Config, grantee: Principal, organizationID: string | null): Promise<boolean> {
  if (organizationID === null) return true;
  const person = grantee.kind === "agent" && grantee.sponsor_id ? await getPrincipal(config.store, grantee.sponsor_id) : grantee;
  if (!person || person.kind === "agent") return true;
  const caller = buildCaller(config, person, person, "read", "rest", person.organization_id);
  return !belongsTo(caller, organizationID, await heldGrants(config, caller));
}

/** Why giving `grantee` a role on `resource` waits for review: someone outside its organization, when the key or its folders ask. */
export async function shareReview(
  config: Config,
  caller: Caller,
  share: { grantee: Principal; organizationID: string | null; chain: Pick<ChainLink, "id">[]; resource: Resource }
): Promise<ReviewReason[]> {
  const reasons = (await reviewReasons(config, caller, share.chain)).filter((reason) => reason.kind === "outside" || reason.kind === "publish");
  if (reasons.length === 0 || !(await outsideOf(config, share.grantee, share.organizationID))) return [];
  return (await decidesItself(config, caller, share.resource, reasons)) ? [] : reasons;
}

/**
 * The kinds of folder review `resource` would lose going from the folders `from` to `to`, unless the caller may take
 * it out of them: only someone in the browser who could approve its changes. Empty when it may go. A kind stays only
 * while a folder of `from` that asks for it is also in `to`: another folder asking for the same kind may be one the
 * caller made and governs.
 */
export async function reviewLost(config: Config, caller: Caller, resource: Resource, from: Pick<ChainLink, "id">[], to: Pick<ChainLink, "id">[]): Promise<ReviewKind[]> {
  if (from.length === 0 || !(await reviewsEnabled(config))) return [];
  const staying = new Set(to.map((link) => link.id));
  const asked = await folderReasons(config, from);
  const lost = REVIEW_KINDS.filter((kind) => asked.some((reason) => reason.kind === kind) && !asked.some((reason) => reason.kind === kind && staying.has(reason.project_id ?? "")));
  if (lost.length === 0) return [];
  const folders = asked.filter((reason) => lost.includes(reason.kind));
  return (await decidesItself(config, caller, resource, folders)) ? [] : lost;
}

export const REVIEW_CHANGES = ["publish", "visibility", "share"] as const;
export type ReviewChange = (typeof REVIEW_CHANGES)[number];
export const REVIEW_STATUSES = ["pending", "approved", "rejected", "superseded"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

/** Files a request holds for its preview and for the publish approving it makes; owned ones are its own, removed with it. */
export type Upload = { prefix: string; files: FileEntry[]; owned: boolean };

/** The call approving a request makes again, as whoever asked it, with what it was given. */
export type Replay =
  | { call: "publish"; input: Omit<PublishInput, "files" | "stored">; warnings: SecretFinding[] }
  | { call: "settings"; patch: SettingsPatch }
  | { call: "restore"; input: RestoreInput }
  | { call: "fork"; source: string; input: ForkInput & { version: number; newID: string } }
  | { call: "share"; input: ShareInput & { principal: { principal_id: string } } };

/** Whom a share request gives a role, so a later request for the same grantee replaces it. */
export function shareGrantee(replay: Replay): string | null {
  return replay.call === "share" ? replay.input.principal.principal_id : null;
}

/** The page as a change was asked of it, which approving needs it still to be: one version, at one visibility. */
export type Base = { version: number; visibility: Visibility };

/** What approving needs of the call that asked, besides who made it: where it acted and came from, the page it was asked of, and how visible it leaves it. */
export type Payload = {
  replay: Replay;
  upload: Upload | null;
  base: Base | null;
  visibility: Visibility | null;
  caller: { organization_id: string | null; surface: Surface; origin: CallOrigin | null };
};

/** A change held back for review, as the write that would have made it describes it. */
export type HeldChange = {
  change: ReviewChange;
  resource: { type: ResourceType; id: string };
  organizationID: string | null;
  projectID: string | null;
  /** The version it publishes, or the one a widening opens. */
  version: number | null;
  /** How visible the page is once it is approved; null for a share. */
  visibility: Visibility | null;
  /** The page it was asked of; null for a new page or a share. */
  base: Base | null;
  title: string;
  replay: Replay;
  upload: Upload | null;
  reasons: ReviewReason[];
  /** For a share: the name of whoever it gives the role. */
  granteeName?: string;
};

/** What a call whose change waits for review answers with, beside what it did make. */
export type PendingReview = {
  id: string;
  status: "pending";
  change: ReviewChange;
  version: number | null;
  visibility: Visibility | null;
  reasons: ReviewReason[];
  url: string;
};

/** How many changes one principal may have waiting at once, since each may hold up to a publish's files. */
const MAX_PENDING = 50;

export const reviewURL = (config: Config, id: string) => `${config.appOrigin}/reviews/${id}`;

/** Who asked a request, and its sponsor when an agent did, for the events about it. */
export const requesterDetail = (requester: Pick<Principal, "id" | "sponsor_id">) => ({ principal_id: requester.id, ...(requester.sponsor_id ? { sponsor_id: requester.sponsor_id } : {}) });

/** The event detail every review event of a request carries: what it is about, and whom it is for. */
export function reviewDetail(request: { id: string; change: ReviewChange; resource_type: ResourceType; resource_id: string; organization_id: string | null; project_id: string | null; version: number | null; title: string }) {
  return {
    review_id: request.id,
    change: request.change,
    resource_type: request.resource_type,
    resource_id: request.resource_id,
    organization_id: request.organization_id,
    project_id: request.project_id,
    version: request.version,
    title: request.title
  };
}

/** The artifact an event about a request names: its page, a new one's included; none for a folder or an organization. */
export const reviewedArtifact = (request: { resource_type: ResourceType; resource_id: string }) => (request.resource_type === "artifact" ? request.resource_id : null);

type Superseded = { id: string; version: number | null; title: string; payload: string };

/** Files a superseded request held of its own, to remove once the statement at `at`, the one superseding it, changed it. */
export type Discarded = { prefix: string; at: number };

/**
 * The writes that make a review request of `held`, as the caller, and what the call answers with. The caller's own
 * earlier request of the same change still pending is superseded, a share's only for the same grantee; anyone
 * else's stays for a person to decide. `uploads` are the files of those it supersedes.
 */
export async function holdStatements(config: Config, caller: Caller, held: HeldChange, now: string): Promise<{ statements: Statement[]; pending: PendingReview; uploads: Discarded[] }> {
  const [earlier, waiting] = await Promise.all([
    config.store.query<Superseded>(
      "SELECT id, version, title, payload FROM review_requests WHERE resource_type = ? AND resource_id = ? AND change = ? AND requested_by = ? AND status = 'pending'",
      [held.resource.type, held.resource.id, held.change, caller.principal.id]
    ),
    config.store.first<{ n: number }>("SELECT COUNT(*) AS n FROM review_requests WHERE requested_by = ? AND status = 'pending'", [caller.principal.id])
  ]);
  const superseded = earlier.filter((row) => {
    const replay = (JSON.parse(row.payload) as Payload).replay;
    const grantee = shareGrantee(held.replay);
    return grantee === null || shareGrantee(replay) === grantee;
  });
  if (Number(waiting?.n ?? 0) - superseded.length >= MAX_PENDING) {
    throw tooManyRequests(`${caller.principal.name} has ${MAX_PENDING} changes waiting for review; a person must approve or reject some first`);
  }
  const id = randomID("rvw");
  const payload: Payload = {
    replay: held.replay,
    upload: held.upload,
    base: held.base,
    visibility: held.visibility,
    caller: { organization_id: caller.viewer.organizationID, surface: caller.surface, origin: caller.origin }
  };
  const row = {
    id,
    change: held.change,
    resource_type: held.resource.type,
    resource_id: held.resource.id,
    organization_id: held.organizationID,
    project_id: held.projectID,
    version: held.version,
    title: held.title
  };
  const statements: Statement[] = superseded.flatMap((old) => [
    statement("UPDATE review_requests SET status = 'superseded', decided_at = ? WHERE id = ? AND status = 'pending'", [now, old.id]),
    eventStatement(
      caller,
      "review.supersede",
      reviewedArtifact(row),
      { ...reviewDetail({ ...row, id: old.id, version: old.version, title: old.title }), by: id, ...requesterDetail(caller.principal) },
      now,
      { sql: "EXISTS (SELECT 1 FROM review_requests WHERE id = ? AND status = 'superseded' AND decided_at = ?)", values: [old.id, now] }
    )
  ]);
  statements.push(
    statement(
      `INSERT INTO review_requests (id, change, resource_type, resource_id, organization_id, project_id, version, title, payload, reasons, bytes, requested_by, actor_id, key_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        held.change,
        held.resource.type,
        held.resource.id,
        held.organizationID,
        held.projectID,
        held.version,
        held.title,
        JSON.stringify(payload),
        JSON.stringify(held.reasons),
        held.upload?.owned ? held.upload.files.reduce((sum, file) => sum + file.bytes, 0) : 0,
        caller.principal.id,
        caller.actor.id,
        caller.key?.id ?? null,
        now
      ]
    ),
    eventStatement(
      caller,
      "review.request",
      reviewedArtifact(row),
      {
        ...reviewDetail(row),
        visibility: held.visibility,
        reasons: held.reasons.map((reason) => reason.kind),
        ...requesterDetail(caller.principal),
        ...(held.replay.call === "share" ? { grantee_id: held.replay.input.principal.principal_id, grantee_name: held.granteeName, role: held.replay.input.role } : {})
      },
      now
    )
  );
  const uploads = superseded.flatMap((old, index): Discarded[] => {
    const upload = (JSON.parse(old.payload) as Payload).upload;
    return upload?.owned ? [{ prefix: upload.prefix, at: index * 2 }] : [];
  });
  return {
    statements,
    pending: { id, status: "pending", change: held.change, version: held.version, visibility: held.visibility, reasons: held.reasons, url: reviewURL(config, id) },
    uploads
  };
}

/** A review request a person approved: the change it makes again goes ahead as asked, with these writes first in its batch. */
export type Approval = { requestID: string; statements: Statement[] };

/** The request a call's result says its change waits on, if any. */
export function pendingOf(result: unknown): PendingReview | null {
  return typeof result === "object" && result !== null && "pending_review" in result ? (result as { pending_review: PendingReview }).pending_review : null;
}
