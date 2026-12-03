import { accessTo, allows, belongsTo, COMMENTS_MODES, COMMENTS_NOT_ENABLED, deny, heldGrants, marks, type Action, type Authorized, type CommentsMode } from "./access";
import { artifactResource, authorizeArtifact, type ArtifactRow } from "./artifacts";
import { buildCaller, EMAIL, type Caller } from "./auth";
import { parseAnchor, selectorOf, type Anchor } from "./browser/anchor";
import type { Config } from "./config";
import { randomID } from "./crypto_helpers";
import { decodeCursor, pageOf } from "./cursor";
import { badRequest, conflict, forbidden, HTTPError, notEnabled, notFound, oneOf } from "./errors";
import { eventStatement } from "./events";
import { displayName, type Principal } from "./identity";
import { readChain } from "./projects";
import { statement, type Statement } from "./store/store";
import { creationTime } from "./time";

const MAX_BODY_BYTES = 10 * 1024;
const MAX_REPLIES = 100;
const MAX_MENTIONS = 20;

export const COMMENT_STATUSES = ["open", "resolved", "all"] as const;
export type CommentStatus = (typeof COMMENT_STATUSES)[number];

export function commentsEnabled(config: Config): Promise<boolean> {
  return config.store.hasTable("comments");
}

async function assertCommentsEnabled(config: Config): Promise<void> {
  if (!(await commentsEnabled(config))) throw notEnabled(COMMENTS_NOT_ENABLED);
}

/** A mode, or "inherit", which clears the setting so the project's, then the organization's, applies. */
export function parseCommentsMode(value: unknown): CommentsMode | null {
  return value === "inherit" ? null : oneOf(COMMENTS_MODES, value, "comments_mode");
}

/** The organization's comments_default setting (migration 0011), else org: its members comment. */
async function organizationDefault(config: Config, organizationID: string | null): Promise<CommentsMode> {
  if (organizationID === null || !(await config.store.hasTable("organizations"))) return "org";
  const row = await config.store.first<{ mode: string | null }>(
    `SELECT ${config.store.jsonValue("settings", "comments_default", "text")} AS mode FROM organizations WHERE id = ?`,
    [organizationID]
  );
  return (COMMENTS_MODES as readonly (string | null | undefined)[]).includes(row?.mode) ? (row?.mode as CommentsMode) : "org";
}

/** Who may comment on an artifact: its own setting, else the nearest project's above it, else its organization's. */
export async function commentsModeOf(config: Config, artifact: ArtifactRow): Promise<CommentsMode> {
  if (artifact.comments_mode) return artifact.comments_mode;
  const chain = readChain(artifact).map((link) => link.id);
  if (chain.length > 0 && (await config.store.hasColumn("projects", "comments_mode"))) {
    const set = await config.store.query<{ id: string; comments_mode: CommentsMode }>(
      `SELECT id, comments_mode FROM projects WHERE id IN (${marks(chain)}) AND comments_mode IS NOT NULL`,
      chain
    );
    const modes = new Map(set.map((row) => [row.id, row.comments_mode]));
    const mode = chain.reverse().map((id) => modes.get(id)).find(Boolean);
    if (mode) return mode;
  }
  return organizationDefault(config, artifact.organization_id);
}

type CommentRow = {
  id: string;
  artifact_id: string;
  version: number;
  parent_id: string | null;
  author_id: string;
  body: string;
  anchor: string | null;
  internal: number;
  external: number;
  resolved_at: string | null;
  resolved_by: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  author_name: string;
  author_email: string | null;
  author_kind: Principal["kind"];
  resolver_name: string | null;
  resolver_email: string | null;
  resolver_kind: Principal["kind"] | null;
  artifact_organization_id: string | null;
};

const COMMENT_SELECT = `SELECT c.*, p.name AS author_name, p.email AS author_email, p.kind AS author_kind,
  r.name AS resolver_name, r.email AS resolver_email, r.kind AS resolver_kind, a.organization_id AS artifact_organization_id
  FROM comments c JOIN principals p ON p.id = c.author_id LEFT JOIN principals r ON r.id = c.resolved_by JOIN artifacts a ON a.id = c.artifact_id`;

export type CommentAuthor = { id: string; name: string; kind: Principal["kind"]; external: boolean };

export type Reply = { id: string; version: number; body: string; author: CommentAuthor; created_at: string; updated_at: string };

export type Thread = {
  id: string;
  artifact_id: string;
  version: number;
  body: string;
  anchor: Anchor | null;
  /** The text the anchor quotes, when it quotes any. */
  quote: string | null;
  author: CommentAuthor;
  /** Only members of the artifact's organization are told, and only they see internal threads. */
  internal?: boolean;
  resolved: boolean;
  resolved_at: string | null;
  resolved_by: { name: string; kind: Principal["kind"] } | null;
  created_at: string;
  updated_at: string;
  replies: Reply[];
};

const authorOf = (row: CommentRow): CommentAuthor => ({
  id: row.author_id,
  name: displayName(row.author_name, row.author_email, row.author_id),
  kind: row.author_kind,
  external: row.external === 1
});

function storedAnchor(row: CommentRow): Anchor | null {
  if (row.anchor === null) return null;
  const parsed = parseAnchor(JSON.parse(row.anchor));
  return parsed.ok ? parsed.anchor : null;
}

function threadOf(row: CommentRow, replies: CommentRow[], member: boolean): Thread {
  const anchor = storedAnchor(row);
  return {
    id: row.id,
    artifact_id: row.artifact_id,
    version: row.version,
    body: row.body,
    anchor,
    quote: (anchor && selectorOf(anchor, "TextQuoteSelector")?.exact) ?? null,
    author: authorOf(row),
    ...(member ? { internal: row.internal === 1 } : {}),
    resolved: row.resolved_at !== null,
    resolved_at: row.resolved_at,
    resolved_by: row.resolved_by && row.resolver_kind ? { name: displayName(row.resolver_name, row.resolver_email, row.resolved_by), kind: row.resolver_kind } : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    replies: replies.map((reply) => ({
      id: reply.id,
      version: reply.version,
      body: reply.body,
      author: authorOf(reply),
      created_at: reply.created_at,
      updated_at: reply.updated_at
    }))
  };
}

/** Each thread with its live replies, oldest first. */
async function withReplies(config: Config, threads: CommentRow[], member: boolean): Promise<Thread[]> {
  if (threads.length === 0) return [];
  const ids = threads.map((thread) => thread.id);
  const replies = await config.store.query<CommentRow>(
    `${COMMENT_SELECT} WHERE c.parent_id IN (${marks(ids)}) AND c.deleted_at IS NULL ORDER BY c.created_at, c.id`,
    ids
  );
  return threads.map((thread) => threadOf(thread, replies.filter((reply) => reply.parent_id === thread.id), member));
}

export type ThreadQuery = { status: CommentStatus; limit: number; cursor?: string };

/** An artifact's threads, oldest first, internal ones only for its organization's members. */
export async function threadsOf(config: Config, artifactID: string, member: boolean, query: ThreadQuery): Promise<{ threads: Thread[]; next_cursor: string | null }> {
  const clauses = ["c.artifact_id = ?", "c.parent_id IS NULL", "c.deleted_at IS NULL"];
  const values: (string | number)[] = [artifactID];
  if (!member) clauses.push("c.internal = 0");
  if (query.status !== "all") clauses.push(query.status === "open" ? "c.resolved_at IS NULL" : "c.resolved_at IS NOT NULL");
  if (query.cursor) {
    const [createdAt, id] = decodeCursor(query.cursor);
    clauses.push("(c.created_at > ? OR (c.created_at = ? AND c.id > ?))");
    values.push(createdAt, createdAt, id);
  }
  const rows = await config.store.query<CommentRow>(`${COMMENT_SELECT} WHERE ${clauses.join(" AND ")} ORDER BY c.created_at, c.id LIMIT ?`, [...values, query.limit + 1]);
  const { page, next_cursor } = pageOf(rows, query.limit, (row) => [row.created_at, row.id]);
  return { threads: await withReplies(config, page, member), next_cursor };
}

async function threadByID(config: Config, id: string, member: boolean): Promise<Thread> {
  const row = await config.store.first<CommentRow>(`${COMMENT_SELECT} WHERE c.id = ?`, [id]);
  if (!row) throw new Error(`comment ${id} missing right after a write`);
  return (await withReplies(config, [row], member))[0];
}

/**
 * What a caller who may see an artifact's comments sees of them: who may comment, whether they may,
 * whether they are a member, and whether what they write is external to the artifact's organization.
 */
export type CommentsView = { artifact: ArtifactRow; access: Authorized; mode: CommentsMode; member: boolean; external: boolean; canComment: boolean };

export function commentsView(caller: Caller | null, artifact: ArtifactRow, access: Authorized, mode: CommentsMode): CommentsView {
  const resource = { ...artifactResource(artifact), comments: mode };
  const member = belongsTo(caller, artifact.organization_id, access.grants);
  return {
    artifact,
    access,
    mode,
    member,
    external: artifact.organization_id !== null && !member,
    canComment: caller !== null && allows(caller, access, "comment", resource, access.grants)
  };
}

/** The artifact once the caller may do `action` with its comments, with what `then` throws once it can see the artifact. */
async function authorizeComments(config: Config, caller: Caller, action: Action, artifactID: string, then?: HTTPError): Promise<CommentsView> {
  await assertCommentsEnabled(config);
  const { artifact, access, resource } = await authorizeArtifact(config, caller, action, artifactID, { comments: (row) => commentsModeOf(config, row), then });
  return commentsView(caller, artifact, access, resource.comments ?? "org");
}

function parseBody(value: string): string {
  const body = value.trim();
  if (!body) throw badRequest("A comment needs a body");
  if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) throw badRequest(`A comment is at most ${MAX_BODY_BYTES / 1024} KB`);
  return body;
}

export function readAnchor(value: unknown): Anchor | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = parseAnchor(value);
  if (!parsed.ok) throw badRequest(parsed.reason);
  return parsed.anchor;
}

/** The people a body names as @email who have signed in and can see the thread, up to MAX_MENTIONS. */
async function mentionedIn(config: Config, body: string, artifact: ArtifactRow, internal: boolean): Promise<string[]> {
  const emails = [...body.matchAll(/(?:^|[^\w@.])@([^\s@<>()"']+@[^\s@<>()"']+)/g)]
    .map((match) => match[1].replace(/[.,;:!?]+$/, "").toLowerCase())
    .filter((email, index, all) => EMAIL.test(email) && all.indexOf(email) === index)
    .slice(0, MAX_MENTIONS);
  if (emails.length === 0) return [];
  const found = await config.store.query<Principal>(`SELECT * FROM principals WHERE kind = 'user' AND email IN (${marks(emails)}) AND disabled_at IS NULL ORDER BY id`, emails);
  const sees = await Promise.all(
    found.map(async (principal) => {
      const reader = buildCaller(config, principal, principal, "read", "rest", principal.organization_id);
      const grants = await heldGrants(config, reader);
      return accessTo(reader, artifactResource(artifact), grants) !== null && (!internal || belongsTo(reader, artifact.organization_id, grants));
    })
  );
  return found.filter((_, index) => sees[index]).map((principal) => principal.id);
}

const mentionStatements = (commentID: string, mentions: string[]): Statement[] =>
  mentions.map((principalID) => statement("INSERT INTO comment_mentions (comment_id, principal_id) VALUES (?, ?)", [commentID, principalID]));

export type CommentListing = { artifact_id: string; comments_mode: CommentsMode; can_comment: boolean; comments: Thread[]; next_cursor: string | null; untrusted: true };

export async function listComments(config: Config, caller: Caller, artifactID: string, query: ThreadQuery): Promise<CommentListing> {
  const view = await authorizeComments(config, caller, "read", artifactID);
  const { threads, next_cursor } = await threadsOf(config, view.artifact.id, view.member, query);
  return { artifact_id: view.artifact.id, comments_mode: view.mode, can_comment: view.canComment, comments: threads, next_cursor, untrusted: true };
}

export type NewComment = { artifactID: string; body: string; anchor: Anchor | null; version?: number; internal?: boolean };

/** Starts a thread on the version the comment was made on, the current one unless `version` says. */
export async function createComment(config: Config, caller: Caller, input: NewComment): Promise<Thread> {
  const body = parseBody(input.body);
  const view = await authorizeComments(config, caller, "comment", input.artifactID);
  const { artifact } = view;
  const version = input.version ?? artifact.current_version;
  if (version > artifact.current_version) throw badRequest(`Version ${version} does not exist; the current version is ${artifact.current_version}`);
  if (input.internal) {
    if (artifact.organization_id === null) throw badRequest("This artifact has no team, so no thread on it can be internal");
    if (!view.member) await deny(config, caller, "comment", artifactResource(artifact), forbidden("Only members of this artifact's team start internal threads"), view.access);
  }
  const { external } = view;
  const now = creationTime();
  const id = randomID("cmt");
  const mentions = await mentionedIn(config, body, artifact, Boolean(input.internal));
  await config.store.batch([
    statement(
      `INSERT INTO comments (id, artifact_id, version, parent_id, author_id, body, anchor, internal, external, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      [id, artifact.id, version, caller.principal.id, body, input.anchor ? JSON.stringify(input.anchor) : null, input.internal ? 1 : 0, external ? 1 : 0, now, now]
    ),
    ...mentionStatements(id, mentions),
    eventStatement(caller, "comment.create", artifact.id, { comment_id: id, version, internal: Boolean(input.internal), external, mentions }, now)
  ]);
  return threadByID(config, id, view.member);
}

type FoundComment = CommentsView & { comment: CommentRow; thread: CommentRow; action: Action };

/**
 * A live comment and its thread once the caller may do `action` with it. A comment on an artifact the
 * caller cannot see, an internal one to someone outside the organization, and a missing one are the
 * same not-found; `artifactID` is the artifact a REST path names, which the comment must be on.
 */
async function authorizeComment(
  config: Config,
  caller: Caller,
  commentID: string,
  artifactID: string | undefined,
  action: (comment: CommentRow, thread: CommentRow) => Action | Promise<Action>
): Promise<FoundComment> {
  await assertCommentsEnabled(config);
  const comment = await config.store.first<CommentRow>(`${COMMENT_SELECT} WHERE c.id = ? AND c.deleted_at IS NULL`, [commentID]);
  const thread = comment?.parent_id ? await config.store.first<CommentRow>(`${COMMENT_SELECT} WHERE c.id = ? AND c.deleted_at IS NULL`, [comment.parent_id]) : comment;
  if (!comment || !thread || (artifactID !== undefined && comment.artifact_id !== artifactID)) throw notFound("comment");
  const hidden = thread.internal === 1 && !belongsTo(caller, comment.artifact_organization_id, await heldGrants(config, caller));
  try {
    const needed = await action(comment, thread);
    const view = await authorizeComments(config, caller, needed, comment.artifact_id, hidden ? notFound("comment") : undefined);
    return { ...view, comment, thread, action: needed };
  } catch (error) {
    if (error instanceof HTTPError && error.status === 404) throw notFound("comment");
    throw error;
  }
}

export type ReplyInput = { commentID: string; body: string; artifactID?: string };

/** Replies to the thread a comment is in, on the artifact's current version, and returns the thread. */
export async function replyToComment(config: Config, caller: Caller, input: ReplyInput): Promise<Thread> {
  const body = parseBody(input.body);
  const found = await authorizeComment(config, caller, input.commentID, input.artifactID, () => "comment");
  const { artifact, thread } = found;
  if (thread.resolved_at !== null) throw conflict("This thread is resolved; reopen it to reply");
  const { external } = found;
  const now = creationTime();
  const id = randomID("cmt");
  const mentions = await mentionedIn(config, body, artifact, thread.internal === 1);
  // WHY: the reply checks its thread inside the write, so a thread deleted or filled meanwhile takes none.
  const [inserted] = await config.store.batch([
    statement(
      `INSERT INTO comments (id, artifact_id, version, parent_id, author_id, body, anchor, internal, external, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM comments WHERE id = ? AND deleted_at IS NULL)
       AND (SELECT COUNT(*) FROM comments WHERE parent_id = ? AND deleted_at IS NULL) < ?`,
      [id, artifact.id, artifact.current_version, thread.id, caller.principal.id, body, thread.internal, external ? 1 : 0, now, now, thread.id, thread.id, MAX_REPLIES]
    ),
    ...mentions.map((principalID) =>
      statement("INSERT INTO comment_mentions (comment_id, principal_id) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM comments WHERE id = ?)", [id, principalID, id])
    ),
    eventStatement(caller, "comment.reply", artifact.id, { comment_id: id, thread_id: thread.id, internal: thread.internal === 1, external, mentions }, now, {
      sql: "EXISTS (SELECT 1 FROM comments WHERE id = ?)",
      values: [id]
    })
  ]);
  if (inserted.changes === 0) {
    const live = await config.store.first(`SELECT 1 AS live FROM comments WHERE id = ? AND deleted_at IS NULL`, [thread.id]);
    throw live ? conflict(`This thread has ${MAX_REPLIES} replies; start a new one`) : notFound("comment");
  }
  return threadByID(config, thread.id, found.member);
}

/**
 * The action a change to a comment needs: its author may always resolve or delete what they wrote, even
 * once comments are off, but deleting a thread takes its replies too, so once someone else has replied
 * that is the admins'. Anyone else resolves with the editor role and deletes as an admin.
 */
export function commentAction(caller: Caller, authorID: string, change: "resolve" | "delete", othersReplied = false): Action {
  if (authorID === caller.principal.id && !(change === "delete" && othersReplied)) return "retract";
  return change === "resolve" ? "resolve" : "moderate";
}

/** A thread `?` has a live reply by someone other than `?`, its author. */
const OTHERS_REPLIED = "EXISTS (SELECT 1 FROM comments r WHERE r.parent_id = ? AND r.deleted_at IS NULL AND r.author_id <> ?)";

async function othersReplied(config: Config, thread: Pick<CommentRow, "id" | "author_id">): Promise<boolean> {
  return (await config.store.first(`SELECT 1 AS found WHERE ${OTHERS_REPLIED}`, [thread.id, thread.author_id])) !== null;
}

export type ResolveInput = { commentID: string; resolved: boolean; artifactID?: string };

/** Resolves or reopens the thread a comment is in: its author may, and anyone with the editor role. */
export async function resolveComment(config: Config, caller: Caller, input: ResolveInput): Promise<Thread> {
  const found = await authorizeComment(config, caller, input.commentID, input.artifactID, (_, thread) => commentAction(caller, thread.author_id, "resolve"));
  const { thread } = found;
  if ((thread.resolved_at !== null) !== input.resolved) {
    const now = new Date().toISOString();
    const before = `id = ? AND deleted_at IS NULL AND resolved_at IS ${input.resolved ? "NULL" : "NOT NULL"}`;
    await config.store.batch([
      eventStatement(caller, input.resolved ? "comment.resolve" : "comment.reopen", found.artifact.id, { comment_id: thread.id, resolved: input.resolved, internal: thread.internal === 1 }, now, {
        sql: `EXISTS (SELECT 1 FROM comments WHERE ${before})`,
        values: [thread.id]
      }),
      statement(`UPDATE comments SET resolved_at = ?, resolved_by = ?, updated_at = ? WHERE ${before}`, [
        input.resolved ? now : null,
        input.resolved ? caller.principal.id : null,
        now,
        thread.id
      ])
    ]);
  }
  return threadByID(config, thread.id, found.member);
}

export type DeleteCommentInput = { commentID: string; artifactID?: string };

/** Deletes a comment, and with a thread's first comment the whole thread: its author may, and the artifact's admins. */
export async function deleteComment(config: Config, caller: Caller, input: DeleteCommentInput): Promise<{ id: string; deleted: true }> {
  const found = await authorizeComment(config, caller, input.commentID, input.artifactID, async (comment) =>
    commentAction(caller, comment.author_id, "delete", comment.parent_id === null && (await othersReplied(config, comment)))
  );
  const { comment, thread } = found;
  const threadDeleted = comment.parent_id === null;
  const replies = threadDeleted
    ? ((await config.store.first<{ n: number }>("SELECT COUNT(*) AS n FROM comments WHERE parent_id = ? AND deleted_at IS NULL", [comment.id]))?.n ?? 0)
    : 0;
  // WHY: an author's own delete re-checks inside the write, so a reply someone posts meanwhile is never taken with it.
  const guard = found.action === "retract" && threadDeleted ? { sql: ` AND NOT ${OTHERS_REPLIED}`, values: [comment.id, comment.author_id] } : { sql: "", values: [] };
  const now = new Date().toISOString();
  const [, deleted] = await config.store.batch([
    eventStatement(caller, "comment.delete", found.artifact.id, { comment_id: comment.id, thread_id: thread.id, internal: thread.internal === 1, ...(threadDeleted ? { replies } : {}) }, now, {
      sql: `EXISTS (SELECT 1 FROM comments WHERE id = ? AND deleted_at IS NULL)${guard.sql}`,
      values: [comment.id, ...guard.values]
    }),
    // A thread's replies go with its first comment.
    statement(`UPDATE comments SET deleted_at = ?, updated_at = ? WHERE (id = ? OR parent_id = ?) AND deleted_at IS NULL${guard.sql}`, [now, now, comment.id, comment.id, ...guard.values])
  ]);
  if (deleted.changes === 0 && guard.sql && (await othersReplied(config, comment))) {
    throw conflict("Someone else replied meanwhile, so only an admin of the page can delete the thread now");
  }
  return { id: comment.id, deleted: true };
}

/** How many open threads each artifact has that the caller may see; none before migration 0014. */
export async function openComments(config: Config, caller: Caller | null, artifactIDs: string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (artifactIDs.length === 0 || !(await commentsEnabled(config))) return counts;
  const grants = await heldGrants(config, caller);
  for (let start = 0; start < artifactIDs.length; start += 100) {
    const batch = artifactIDs.slice(start, start + 100);
    const rows = await config.store.query<{ artifact_id: string; organization_id: string | null; internal: number; n: number }>(
      `SELECT c.artifact_id, a.organization_id, c.internal, COUNT(*) AS n FROM comments c JOIN artifacts a ON a.id = c.artifact_id
       WHERE c.artifact_id IN (${marks(batch)}) AND c.parent_id IS NULL AND c.resolved_at IS NULL AND c.deleted_at IS NULL
       GROUP BY c.artifact_id, a.organization_id, c.internal`,
      batch
    );
    for (const row of rows) {
      if (row.internal === 1 && !belongsTo(caller, row.organization_id, grants)) continue;
      counts.set(row.artifact_id, (counts.get(row.artifact_id) ?? 0) + row.n);
    }
  }
  return counts;
}

/** `artifacts` with how many open threads each has that the caller may see. */
export async function withOpenComments<T extends { id: string }>(config: Config, caller: Caller | null, artifacts: T[]): Promise<(T & { open_comments: number })[]> {
  const counts = await openComments(config, caller, artifacts.map((artifact) => artifact.id));
  return artifacts.map((artifact) => ({ ...artifact, open_comments: counts.get(artifact.id) ?? 0 }));
}
