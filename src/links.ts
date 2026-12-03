import { assertVisibilityCap, refuse } from "./access";
import { artifactResource, artifactURL, authorizeArtifact, type ArtifactAccess, type ArtifactRow, type PublicMode, type Visibility } from "./artifacts";
import { readCookie, type Caller } from "./auth";
import type { Config } from "./config";
import { hashPassword, hmacSign, hmacVerify, randomID, randomPassword, readToken, sha256Hex, signToken, verifyPassword } from "./crypto_helpers";
import { badRequest, conflict, forbidden, HTTPError, notEnabled, notFound, tooManyRequests } from "./errors";
import { eventStatement, recordsAudit, systemEventStatement, type EventGuard } from "./events";
import { displayName } from "./identity";
import { readChain } from "./projects";
import { CONTROL } from "./provenance";
import { linkReview } from "./reviews";
import { marks, statement, type Statement, type Value } from "./store/store";

/**
 * The public link of an artifact, its one link that is neither revoked nor labelled, as artifactSelect joins it;
 * absent before migration 0013, and its use limit before 0027.
 */
export type LinkColumns = {
  link_id?: string | null;
  link_expires_at?: string | null;
  link_token_hash?: string | null;
  link_password?: number | null;
  link_max_uses?: number | null;
  link_uses?: number | null;
};

export type LinkState = "live" | "expired" | "used_up" | "revoked";

export type LinkRow = {
  id: string;
  artifact_id: string;
  token_hash: string;
  expires_at: string | null;
  password_hash: string | null;
  created_by: string;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
  uses: number;
  failures: number;
  failures_since: string | null;
  /** Whom a recipient's link is for; null for the artifact's public link, and absent before migration 0027. */
  label?: string | null;
  /** How many uses the link has; null for no limit, and absent before migration 0027. */
  max_uses?: number | null;
};

type ListedLinkRow = LinkRow & { created_by_name: string | null; created_by_email: string | null };

export type ShareLinkSummary = {
  id: string;
  artifact_id: string;
  /** Null once revoked, and for a link made before SIGNING_KEY changed, whose address can no longer be made. */
  url: string | null;
  /** Null for the artifact's public link. */
  label: string | null;
  state: LinkState;
  expires_at: string | null;
  password: boolean;
  created_by: string;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
  uses: number;
  /** Null for no limit. */
  max_uses: number | null;
};

/** A link a call made or changed, how its artifact now opens, and a password the call made, which nothing shows again. */
export type ChangedLink = ShareLinkSummary & { public_mode: PublicMode; generated_password?: string };

export type ShareLinks = { artifact_id: string; visibility: Visibility; public_mode: PublicMode; public_url: string | null; links: ShareLinkSummary[] };

type RevokedLink = { artifact_id: string; public_mode: PublicMode; revoked: ShareLinkSummary; reissued: ShareLinkSummary | null };

/** What a new link gets; the password is already hashed. A label makes it a recipient's link. */
type NewLink = { expiresAt: string | null; passwordHash: string | null; label?: string | null; maxUses?: number | null };

/** undefined leaves a field as it is; null clears it. generatePassword sets a password the call makes. */
type LinkPatch = { expiresAt?: string | null; password?: string | null; generatePassword?: boolean; label?: string; maxUses?: number | null };

const TOKEN_LENGTH = 22;
const TOKEN = /^[\w-]{22}$/;
/** A link's id, as randomID makes it; a view token minted by the link's page names it where a viewer's id would be. */
export const LINK_ID = /^lnk_[\w-]{22}$/;
const MIN_PASSWORD = 6;
const MAX_PASSWORD = 200;
export const MAX_LABEL = 60;
export const MAX_USES = 10_000;
const MAX_LIVE = 50;
const MAX_LISTED = 100;
const LOCK_AFTER = 5;
const LOCK_MS = 60_000;
const PASS_COOKIE = "__Secure-artifacts_link";
const PASS_SECONDS = 3600;
const USE_COOKIE = "__Secure-artifacts_use";
const USE_SECONDS = 24 * 3600;

const NOT_PUBLIC = "A link opens a public artifact for anyone, and this one is not public; make it public first, which also gives it a link";
const FULL = `This artifact has ${MAX_LIVE} live links, the most it may have; revoke one first`;
const LOCKED = "Five wrong passwords in a minute locked this link; try again in a minute";

export function linksEnabled(config: Config): Promise<boolean> {
  return config.store.hasTable("share_links");
}

async function assertLinksEnabled(config: Config): Promise<void> {
  if (!(await linksEnabled(config))) {
    throw notEnabled("Share links are not enabled yet: this server's database is waiting for migration 0013_share_links.sql");
  }
}

/** Labels, use limits and more than one live link an artifact come with migration 0027. */
export function limitsEnabled(config: Config): Promise<boolean> {
  return config.store.hasColumn("share_links", "max_uses");
}

async function assertLimitsEnabled(config: Config): Promise<void> {
  if (!(await limitsEnabled(config))) {
    throw notEnabled("Link labels and use limits are not enabled yet: this server's database is waiting for migration 0027_link_limits.sql");
  }
}

/** A password for a link, or null for none, which "" also means. */
export function parsePassword(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length < MIN_PASSWORD || value.length > MAX_PASSWORD) {
    throw badRequest(`password must be ${MIN_PASSWORD} to ${MAX_PASSWORD} characters, or "" for none`);
  }
  return value;
}

/** Whom a recipient's link is for. */
export function parseLabel(value: unknown): string {
  const label = typeof value === "string" ? value.trim() : "";
  if (!label || label.length > MAX_LABEL || CONTROL.test(label)) throw badRequest(`label must be 1 to ${MAX_LABEL} characters, with no control characters`);
  return label;
}

/** The label of a new link, or null for the public link, which "" and blanks also mean. */
export const optionalLabel = (value: unknown): string | null =>
  value === undefined || value === null || (typeof value === "string" && value.trim() === "") ? null : parseLabel(value);

/** A link's use limit, or null for none, which 0 and "" also mean. */
export function parseMaxUses(value: unknown): number | null {
  if (value === undefined || value === null || value === 0 || value === "") return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_USES) {
    throw badRequest(`max_uses must be a whole number from 1 to ${MAX_USES}, or 0 for no limit`);
  }
  return value;
}

/**
 * The token in a link's address: 22 characters of an HMAC of its id under SIGNING_KEY. Only the server can make
 * it, so the table keeps just its digest and the address can still be shown to the artifact's admins.
 */
async function tokenOf(config: Config, linkID: string): Promise<string> {
  return (await hmacSign(config.signingKey, `share-link:${linkID}`)).slice(0, TOKEN_LENGTH);
}

// WHY: the content host summarizes an artifact for every file it serves, so each address is made once an isolate.
const tokens = new Map<string, string>();
const MAX_TOKENS = 1000;

/** The link's address; null when SIGNING_KEY changed since it was made, and the token it was made with cannot be made again. */
async function addressOf(config: Config, link: { id: string; token_hash: string }): Promise<string | null> {
  let token = tokens.get(link.token_hash);
  if (!token) {
    const made = await tokenOf(config, link.id);
    if ((await sha256Hex(made)) !== link.token_hash) return null;
    if (tokens.size >= MAX_TOKENS) tokens.clear();
    tokens.set(link.token_hash, made);
    token = made;
  }
  return `${config.appOrigin}/s/${token}`;
}

const usedUp = (link: Pick<LinkRow, "uses" | "max_uses">) => link.max_uses != null && link.uses >= link.max_uses;

/** A link that had expired when a new one replaced it stays expired: only an admin's revoke makes one revoked. */
export function linkState(link: Pick<LinkRow, "revoked_at" | "expires_at" | "uses" | "max_uses">, now: string): LinkState {
  const expiredBy = link.revoked_at ?? now;
  if (link.expires_at !== null && link.expires_at <= expiredBy) return "expired";
  if (link.revoked_at) return "revoked";
  return usedUp(link) ? "used_up" : "live";
}

/**
 * SQL for a link that is neither revoked nor expired at the time it binds, its one `?`, and with `uses` (once
 * migration 0027 has run) not used up either: so with `uses` it opens for anyone, and without for a browser that
 * already holds one of its uses. `alias` names the share_links table.
 */
export function liveSQL(uses: boolean, alias = ""): string {
  const column = (name: string) => (alias ? `${alias}.${name}` : name);
  const unspent = uses ? ` AND (${column("max_uses")} IS NULL OR ${column("uses")} < ${column("max_uses")})` : "";
  return `${column("revoked_at")} IS NULL AND (${column("expires_at")} IS NULL OR ${column("expires_at")} > ?)${unspent}`;
}

/** Whether a link still opens for a browser that holds one of its uses, however many are spent; liveSQL without uses. */
export const opensForHolder = (link: Pick<LinkRow, "revoked_at" | "expires_at">, now: string) => link.revoked_at === null && (link.expires_at === null || link.expires_at > now);

/**
 * Whether anyone holding the link opens its page at `now` with nothing to give or spend: live, with no password and
 * no use limit, and the artifact's own link rather than a recipient's. Only such a link previews where it is pasted.
 */
export const linkOpensForAnyone = (link: Pick<LinkRow, "revoked_at" | "expires_at" | "uses" | "max_uses" | "password_hash" | "label">, now: string) =>
  linkState(link, now) === "live" && link.password_hash === null && link.max_uses == null && !link.label;

/** Whether the artifact's public link opens it at `now`. */
export function hasLiveLink(row: LinkColumns, now: string): boolean {
  return !!row.link_id && linkState({ revoked_at: null, expires_at: row.link_expires_at ?? null, uses: row.link_uses ?? 0, max_uses: row.link_max_uses }, now) === "live";
}

/** Where anyone can open `row`: its public link, or /a/<id> while it still opens by its id; null when nothing opens it for everyone. */
export async function publicURL(config: Config, row: ArtifactRow, now: string): Promise<string | null> {
  if (row.visibility !== "public" || row.deleted_at !== null || row.taken_down_at) return null;
  const link = row.link_id && row.link_token_hash && hasLiveLink(row, now) ? await addressOf(config, { id: row.link_id, token_hash: row.link_token_hash }) : null;
  return link ?? ((row.public_mode ?? "id") === "id" ? artifactURL(config, row.id) : null);
}

/** Written only while link `linkID` exists, which a recipient's link MAX_LIVE turned away never does. */
const whileLinkExists = (linkID: string): EventGuard => ({ sql: "EXISTS (SELECT 1 FROM share_links WHERE id = ?)", values: [linkID] });

/** The write that makes an artifact open only through its links, for good, once its link `linkID` is written. */
const throughLinksOnly = (artifactID: string, linkID: string) => {
  const guard = whileLinkExists(linkID);
  return statement(`UPDATE artifacts SET public_mode = 'link' WHERE id = ? AND ${guard.sql}`, [artifactID, ...guard.values]);
};

/**
 * The writes that give an artifact a new link, with the link's id; `detail` adds to its event. A public link that
 * expired or was used up without being revoked gives way to a new one; a live one stays, and then the insert fails
 * on share_links_public (share_links_unrevoked before migration 0027), so an artifact never has two. A recipient's
 * link, which has a label, takes no other link's place, and is written only while the artifact has fewer than
 * MAX_LIVE live links besides the one it `replaces`. The write counts them itself, so on D1 and SQLite, which take
 * one write at a time, two at once cannot both pass; on Postgres a race can pass the cap by one, which it tolerates.
 */
export async function newLink(
  config: Config,
  caller: Caller,
  artifactID: string,
  link: NewLink,
  now: string,
  replaces: string | null,
  detail: Record<string, unknown> = {}
): Promise<{ id: string; statements: Statement[] }> {
  const id = randomID("lnk");
  const tokenHash = await sha256Hex(await tokenOf(config, id));
  const limits = await limitsEnabled(config);
  const label = link.label ?? null;
  const maxUses = link.maxUses ?? null;
  const values: Value[] = [id, artifactID, tokenHash, link.expiresAt, link.passwordHash, caller.principal.id, now, ...(limits ? [label, maxUses] : [])];
  const columns = `id, artifact_id, token_hash, expires_at, password_hash, created_by, created_at${limits ? ", label, max_uses" : ""}`;
  const ended = `UPDATE share_links SET revoked_at = ? WHERE artifact_id = ? AND revoked_at IS NULL${limits ? " AND label IS NULL" : ""} AND NOT (${liveSQL(limits)})`;
  const insert =
    label === null
      ? statement(`INSERT INTO share_links (${columns}) VALUES (${marks(values)})`, values)
      : // WHY: Postgres types a SELECT list's parameters as text, so the integer column needs its cast.
        statement(
          `INSERT INTO share_links (${columns}) SELECT ${marks(values.slice(0, -1))}, CAST(? AS INTEGER)
           WHERE (SELECT COUNT(*) FROM share_links WHERE artifact_id = ? AND id <> ? AND ${liveSQL(true)}) < ?`,
          [...values, artifactID, replaces ?? "", now, MAX_LIVE]
        );
  const event = {
    link_id: id,
    expires_at: link.expiresAt,
    password: link.passwordHash !== null,
    ...(label === null ? {} : { label }),
    ...(maxUses === null ? {} : { max_uses: maxUses }),
    ...detail,
    ...(replaces ? { replaces } : {})
  };
  return {
    id,
    statements: [
      ...(label === null ? [statement(ended, [now, artifactID, now])] : []),
      insert,
      eventStatement(caller, "link.create", artifactID, event, now, label === null ? undefined : whileLinkExists(id))
    ]
  };
}

/**
 * The writes that give an artifact a link when a call makes it public, `before` being how it was (null for a new
 * one): none when it was public already, still has a live public link, or migration 0013 has not run.
 */
export async function linkForPublic(
  config: Config,
  caller: Caller,
  artifactID: string,
  before: (LinkColumns & { visibility: Visibility }) | null,
  visibility: Visibility,
  now: string
): Promise<Statement[]> {
  if (visibility !== "public" || before?.visibility === "public" || (before && hasLiveLink(before, now)) || !(await linksEnabled(config))) return [];
  return (await newLink(config, caller, artifactID, { expiresAt: null, passwordHash: null }, now, before?.link_id ?? null)).statements;
}

/** Two calls racing to give one artifact a public link: the loser's batch fails on share_links_public and undoes itself. */
export async function writeLinks(config: Config, statements: Statement[]): Promise<void> {
  try {
    await config.store.batch(statements);
  } catch (error) {
    throw config.store.isUniqueViolation(error, "share_links") ? conflict("This artifact's link changed at the same moment; list its links again") : error;
  }
}

const LINK_SELECT = "SELECT l.*, p.name AS created_by_name, p.email AS created_by_email FROM share_links l JOIN principals p ON p.id = l.created_by";

async function summarizeLink(config: Config, link: ListedLinkRow, now: string): Promise<ShareLinkSummary> {
  const state = linkState(link, now);
  return {
    id: link.id,
    artifact_id: link.artifact_id,
    url: link.revoked_at ? null : await addressOf(config, link),
    label: link.label ?? null,
    state,
    expires_at: link.expires_at,
    password: link.password_hash !== null,
    created_by: displayName(link.created_by_name, link.created_by_email, link.created_by),
    created_at: link.created_at,
    revoked_at: link.revoked_at,
    last_used_at: link.last_used_at,
    uses: link.uses,
    max_uses: link.max_uses ?? null
  };
}

/** For reading back what a write did. */
async function readLink(config: Config, id: string, now: string): Promise<ShareLinkSummary> {
  const link = await config.store.first<ListedLinkRow>(`${LINK_SELECT} WHERE l.id = ?`, [id]);
  if (!link) throw new Error(`share link ${id} missing right after a write`);
  return summarizeLink(config, link, now);
}

/**
 * A link once the caller may manage its artifact's links, which needs the admin role. A link of an artifact the caller
 * cannot see is as missing as one that never was, and `artifactID`, from a REST path, has to be its artifact.
 */
async function authorizeLink(config: Config, caller: Caller, id: string, artifactID?: string): Promise<{ link: ListedLinkRow } & ArtifactAccess> {
  await assertLinksEnabled(config);
  const link = await config.store.first<ListedLinkRow>(`${LINK_SELECT} WHERE l.id = ?`, [id]);
  if (!link || (artifactID !== undefined && link.artifact_id !== artifactID)) throw notFound("link");
  try {
    return { link, ...(await authorizeArtifact(config, caller, "links", link.artifact_id)) };
  } catch (error) {
    throw error instanceof HTTPError && error.status === 404 ? notFound("link") : error;
  }
}

function revokedRefusal(link: LinkRow): HTTPError {
  const ended = linkState(link, new Date().toISOString()) === "revoked" ? "was revoked" : "expired and was replaced";
  return conflict(`This link ${ended} on ${link.revoked_at?.slice(0, 10)} and stays off; make a new one with create_share_link`);
}

/** Every write that changes a link is logged, and only while the link is still not revoked. */
const unrevoked = (link: LinkRow): EventGuard => ({ sql: "EXISTS (SELECT 1 FROM share_links WHERE id = ? AND revoked_at IS NULL)", values: [link.id] });

export async function listShareLinks(config: Config, caller: Caller, artifactID: string): Promise<ShareLinks> {
  await assertLinksEnabled(config);
  const { artifact } = await authorizeArtifact(config, caller, "list_links", artifactID);
  return linksOf(config, artifact);
}

/**
 * The links of an artifact the caller was already allowed to manage the links of: the live ones first, which
 * MAX_LIVE keeps within MAX_LISTED however many used-up ones pile up, then the rest not revoked, then the revoked.
 */
export async function linksOf(config: Config, artifact: ArtifactRow): Promise<ShareLinks> {
  const now = new Date().toISOString();
  const rows = await config.store.query<ListedLinkRow>(
    `${LINK_SELECT} WHERE l.artifact_id = ? ORDER BY CASE WHEN ${liveSQL(await limitsEnabled(config), "l")} THEN 0 WHEN l.revoked_at IS NULL THEN 1 ELSE 2 END, l.created_at DESC, l.id DESC LIMIT ?`,
    [artifact.id, now, MAX_LISTED]
  );
  return {
    artifact_id: artifact.id,
    visibility: artifact.visibility,
    public_mode: artifact.public_mode ?? "id",
    public_url: await publicURL(config, artifact, now),
    links: await Promise.all(rows.map((row) => summarizeLink(config, row, now)))
  };
}

/**
 * Whether giving a link this password, expiry or use limit switches its artifact, in mode id, to open only through
 * its links: each of them holds only once /a/<id> stops opening the artifact for anyone.
 */
const switchesMode = (artifact: ArtifactRow, password: string | null, expiresAt: string | null, maxUses: number | null) =>
  artifact.public_mode !== "link" && (password !== null || expiresAt !== null || maxUses !== null);

/** What a create or an update records beside its change: that it generated the password, and that it switched the mode. */
const alsoRecorded = (generated: string | null, switching: boolean) => ({ ...(generated ? { generated: true } : {}), ...(switching ? { public_mode: "link" } : {}) });

/** A link a call made or changed, with how its artifact now opens and the password the call generated. */
const changedLink = (link: ShareLinkSummary, artifact: ArtifactRow, switching: boolean, generated: string | null): ChangedLink => ({
  ...link,
  public_mode: switching ? "link" : (artifact.public_mode ?? "id"),
  ...(generated ? { generated_password: generated } : {})
});

/**
 * Refuses a new or wider link of a page that opens only through its links while the caller's key or a folder above
 * the page asks a person to review what reaches more people. No review request holds a link, whose generated password
 * only the call returns, so as with a page leaving a folder's review, someone who may approve it makes it in the
 * browser. While the page opens by its id, a link reaches nobody new.
 */
async function assertNoReviewAsked(config: Config, caller: Caller, artifact: ArtifactRow): Promise<void> {
  if (artifact.public_mode !== "link") return;
  const reasons = await linkReview(config, caller, { chain: readChain(artifact), resource: artifactResource(artifact) });
  if (reasons.length === 0) return;
  const kinds = [...new Set(reasons.map((reason) => reason.kind))];
  const asker = reasons.some((reason) => reason.by === "key") ? "This API key asks" : "Its folder asks";
  const refusal = forbidden(
    `${asker} a person to review ${kinds.join(", ")} changes, and this link would let more people open the page; a link cannot wait for review, so only someone who may approve it makes it, in the browser`
  );
  await refuse(config, caller, "artifact.links", refusal, { review: kinds }, artifact.id);
}

type NewLinkInput = { expiresAt: string | null; password: string | null; generatePassword?: boolean; label?: string | null; maxUses?: number | null };

/**
 * A new link for a public artifact. Without a label it is the artifact's public link, of which it has one live at a
 * time; with one it is a recipient's link, while the artifact has fewer than MAX_LIVE live links in all. A link with
 * a password, an expiry or a use limit switches the artifact to open only through its links, so /a/<id> cannot get
 * around them.
 */
export async function createShareLink(config: Config, caller: Caller, artifactID: string, input: NewLinkInput): Promise<ChangedLink> {
  await assertLinksEnabled(config);
  const label = input.label ?? null;
  const maxUses = input.maxUses ?? null;
  if (label !== null || maxUses !== null) await assertLimitsEnabled(config);
  const { artifact } = await authorizeArtifact(config, caller, "links", artifactID);
  if (artifact.visibility !== "public") throw badRequest(NOT_PUBLIC);
  await assertVisibilityCap(config, caller, artifact.visibility, artifact.id);
  await assertNoReviewAsked(config, caller, artifact);
  const now = new Date().toISOString();
  if (label === null && hasLiveLink(artifact, now)) {
    const recipients = (await limitsEnabled(config)) ? "; or give the new one a label, for a recipient" : "";
    throw conflict(`This artifact has a live link already: change it with update_share_link, or replace it with revoke_share_link and reissue${recipients}`);
  }
  const generated = input.generatePassword ? randomPassword() : null;
  const password = generated ?? input.password;
  const switching = switchesMode(artifact, password, input.expiresAt, maxUses);
  const passwordHash = password === null ? null : await hashPassword(password);
  const replaces = label === null ? (artifact.link_id ?? null) : null;
  const minted = await newLink(config, caller, artifact.id, { expiresAt: input.expiresAt, passwordHash, label, maxUses }, now, replaces, alsoRecorded(generated, switching));
  await writeLinks(config, [...minted.statements, ...(switching ? [throughLinksOnly(artifact.id, minted.id)] : [])]);
  // Only a recipient's link goes unwritten, when MAX_LIVE turned it away.
  const made = await config.store.first<ListedLinkRow>(`${LINK_SELECT} WHERE l.id = ?`, [minted.id]);
  if (!made) throw conflict(FULL);
  return changedLink(await summarizeLink(config, made, now), artifact, switching, generated);
}

/**
 * Turns a link off for good. From the first revoke on, the artifact opens for people without a role on it only
 * through its live links, never at /a/<id> again. `reissue` replaces the link at once with a new one that keeps its
 * label, use limit (with every use unspent) and password, and its expiry while that is still ahead.
 */
export async function revokeShareLink(config: Config, caller: Caller, linkID: string, options: { reissue: boolean; artifactID?: string }): Promise<RevokedLink> {
  const { link, artifact } = await authorizeLink(config, caller, linkID, options.artifactID);
  if (link.revoked_at) throw revokedRefusal(link);
  if (options.reissue && artifact.visibility !== "public") throw badRequest(`${NOT_PUBLIC}; revoke this link without reissue`);
  if (options.reissue) {
    await assertVisibilityCap(config, caller, artifact.visibility, artifact.id);
    await assertNoReviewAsked(config, caller, artifact);
  }
  const now = new Date().toISOString();
  const kept = { label: link.label ?? null, maxUses: link.max_uses ?? null, passwordHash: link.password_hash };
  const reissued = options.reissue ? await newLink(config, caller, artifact.id, { ...kept, expiresAt: link.expires_at !== null && link.expires_at > now ? link.expires_at : null }, now, link.id) : null;
  // A recipient's new link goes first, against MAX_LIVE, and the old one is revoked only once it is written; a
  // public link gives way first instead, since share_links_public takes one unrevoked.
  const first = reissued && link.label ? reissued.id : null;
  const once = first ? whileLinkExists(first) : null;
  const revoked = unrevoked(link);
  const revoking = [
    eventStatement(caller, "link.revoke", artifact.id, { link_id: link.id, reissued: reissued?.id ?? null, public_mode: "link" }, now, once ? { sql: `${revoked.sql} AND ${once.sql}`, values: [...revoked.values, ...once.values] } : revoked),
    statement(`UPDATE share_links SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL${once ? ` AND ${once.sql}` : ""}`, [now, link.id, ...(once?.values ?? [])]),
    throughLinksOnly(artifact.id, first ?? link.id)
  ];
  await writeLinks(config, first && reissued ? [...reissued.statements, ...revoking] : [...revoking, ...(reissued?.statements ?? [])]);
  if (first && !(await config.store.first("SELECT 1 FROM share_links WHERE id = ?", [first]))) throw conflict(FULL);
  return {
    artifact_id: artifact.id,
    public_mode: "link",
    revoked: await readLink(config, link.id, now),
    reissued: reissued ? await readLink(config, reissued.id, now) : null
  };
}

/**
 * Sets or clears a link's expiry, password or use limit, or renames a recipient's link. An expired or used-up link
 * opens again once given a later expiry or a higher limit; a revoked one stays revoked. Giving a link a password, an
 * expiry or a use limit switches its artifact to open only through its links.
 */
export async function updateShareLink(config: Config, caller: Caller, linkID: string, patch: LinkPatch & { artifactID?: string }): Promise<ChangedLink> {
  if (patch.expiresAt === undefined && patch.password === undefined && !patch.generatePassword && patch.label === undefined && patch.maxUses === undefined) {
    throw badRequest("Give expires_at, password, generate_password, label or max_uses to change");
  }
  if (patch.label !== undefined || patch.maxUses !== undefined) await assertLimitsEnabled(config);
  const { link, artifact } = await authorizeLink(config, caller, linkID, patch.artifactID);
  if (link.revoked_at) throw revokedRefusal(link);
  if (patch.label !== undefined && !link.label) throw badRequest("The public link has no label; make a recipient a link of its own with create_share_link and a label");
  const generated = patch.generatePassword ? randomPassword() : null;
  const password = generated ?? patch.password;
  // A password, an expiry no later than the link's, or a lower use limit narrows who it reaches, which any key may set; a label changes none of it.
  const narrows =
    (password === undefined || password !== null) &&
    (patch.expiresAt === undefined || (patch.expiresAt !== null && (link.expires_at === null || patch.expiresAt <= link.expires_at))) &&
    (patch.maxUses === undefined || (patch.maxUses !== null && (link.max_uses == null || patch.maxUses <= link.max_uses)));
  if (!narrows) {
    await assertVisibilityCap(config, caller, artifact.visibility, artifact.id);
    await assertNoReviewAsked(config, caller, artifact);
  }
  const now = new Date().toISOString();
  const columns: Record<string, Value> = {};
  const changed: Record<string, unknown> = {};
  if (patch.expiresAt !== undefined && patch.expiresAt !== link.expires_at) {
    columns.expires_at = patch.expiresAt;
    changed.expires_at = patch.expiresAt;
  }
  if (password !== undefined && (password !== null || link.password_hash !== null)) {
    // A new password starts the count of wrong ones again.
    Object.assign(columns, { password_hash: password === null ? null : await hashPassword(password), failures: 0, failures_since: null });
    changed.password = password === null ? "removed" : link.password_hash === null ? "set" : "changed";
  }
  if (patch.label !== undefined && patch.label !== link.label) {
    columns.label = patch.label;
    changed.label = patch.label;
  }
  if (patch.maxUses !== undefined && patch.maxUses !== (link.max_uses ?? null)) {
    columns.max_uses = patch.maxUses;
    changed.max_uses = patch.maxUses;
  }
  const switching = switchesMode(artifact, password ?? null, patch.expiresAt ?? null, patch.maxUses ?? null);
  Object.assign(changed, alsoRecorded(generated, switching));
  if (Object.keys(changed).length > 0) {
    const assignments = Object.keys(columns).map((name) => `${name} = ?`);
    await writeLinks(config, [
      eventStatement(caller, "link.update", artifact.id, { link_id: link.id, ...changed }, now, unrevoked(link)),
      ...(assignments.length > 0 ? [statement(`UPDATE share_links SET ${assignments.join(", ")} WHERE id = ? AND revoked_at IS NULL`, [...Object.values(columns), link.id])] : []),
      ...(switching ? [throughLinksOnly(artifact.id, link.id)] : [])
    ]);
  }
  return changedLink(await readLink(config, link.id, now), artifact, switching, generated);
}

/** The link a token names; null for one that never was, and before migration 0013. */
export async function linkByToken(config: Config, token: string): Promise<LinkRow | null> {
  if (!TOKEN.test(token) || !(await linksEnabled(config))) return null;
  return config.store.first<LinkRow>("SELECT * FROM share_links WHERE token_hash = ?", [await sha256Hex(token)]);
}

type Denial = "revoked" | "expired" | "used_up" | "password";

const DENIALS: Record<Denial, { status: number; reason: string }> = {
  revoked: { status: 410, reason: "The link was revoked" },
  expired: { status: 410, reason: "The link expired" },
  used_up: { status: 410, reason: "The link was used up" },
  password: { status: 403, reason: "Wrong password" }
};

/** A visit to a link, recorded as the visitor when one is signed in, and otherwise by the system account for an anonymous one. */
async function visitStatement(config: Config, caller: Caller | null, action: string, link: LinkRow, detail: Record<string, unknown>, now: string, when?: EventGuard): Promise<Statement> {
  return caller
    ? eventStatement(caller, action, link.artifact_id, detail, now, when)
    : systemEventStatement(action, link.artifact_id, { ...detail, visitor: "anonymous" }, now, when, await recordsAudit(config.store));
}

function deniedVisit(config: Config, caller: Caller | null, link: LinkRow, why: Denial, now: string, when?: EventGuard): Promise<Statement> {
  return visitStatement(config, caller, "link.denied", link, { result: "denied", deny_reason: DENIALS[why].reason, status: DENIALS[why].status, link_id: link.id }, now, when);
}

/** An event of `action` about the link is written only if none was in the last minute. */
const onceAMinute = (config: Config, link: LinkRow, action: string, now: Date): EventGuard => ({
  sql: `NOT EXISTS (SELECT 1 FROM events e WHERE e.artifact_id = ? AND e.action = ? AND e.at > ? AND ${config.store.jsonValue("e.detail", "link_id", "text")} = ?)`,
  values: [link.artifact_id, action, new Date(now.getTime() - 60_000).toISOString(), link.id]
});

/** Records a visit to a revoked, expired or used-up link, at most one a minute, since anyone can ask for a dead link as often as they like. */
export async function recordDeniedVisit(config: Config, caller: Caller | null, link: LinkRow, state: Exclude<LinkState, "live">): Promise<void> {
  const now = new Date();
  const denied = await deniedVisit(config, caller, link, state, now.toISOString(), onceAMinute(config, link, "link.denied", now));
  await config.store.run(denied.sql, denied.params);
}

/**
 * Spends one of a link's uses for a browser that holds none, in one statement, so opens at the same moment never
 * spend more than the link has, and logs it. A link with no limit, which anyone holding it can fetch as
 * often as they like, logs at most one use a minute, as a dead link logs its refusals; its count takes every one.
 * False when the link stopped opening since it was read: revoked, expired or used up.
 */
export async function claimUse(config: Config, caller: Caller | null, link: LinkRow): Promise<boolean> {
  const at = new Date();
  const now = at.toISOString();
  // A row read with SELECT * has max_uses, null or not, once migration 0027 has run.
  const limits = link.max_uses !== undefined;
  const claimed = await config.store.first<{ uses: number }>(`UPDATE share_links SET uses = uses + 1, last_used_at = ? WHERE id = ? AND ${liveSQL(limits)} RETURNING uses`, [
    now,
    link.id,
    now
  ]);
  if (!claimed) return false;
  const detail = { link_id: link.id, uses: Number(claimed.uses), ...(link.max_uses == null ? {} : { max_uses: link.max_uses }), ...(link.label ? { label: link.label } : {}) };
  const open = link.max_uses == null;
  const used = await visitStatement(config, caller, "link.use", link, detail, now, open ? onceAMinute(config, link, "link.use", at) : undefined);
  await config.store.run(used.sql, used.params);
  return true;
}

/** The cookie a spent use sets: a day, sent only to this link's own path, in which this browser opens it without spending another. */
export async function useCookie(config: Config, link: LinkRow, token: string, now = Date.now()): Promise<string> {
  return `${USE_COOKIE}=${await signToken(config.signingKey, "link-use", [link.id], USE_SECONDS, now)}; Path=/s/${token}; Secure; HttpOnly; SameSite=Lax; Max-Age=${USE_SECONDS}`;
}

/** Whether this browser spent a use of the link within the day. */
export async function holdsUse(config: Config, link: LinkRow, request: Request): Promise<boolean> {
  const value = readCookie(request, USE_COOKIE);
  return value !== null && (await readToken(config.signingKey, "link-use", value, 1))?.[0] === link.id;
}

/**
 * Whether the page a link's page handed out still loads on the content origin: its link is neither revoked nor
 * expired, however often it was used, since the view token was minted for a use.
 */
export async function linkKeepsFrame(config: Config, linkID: string, artifactID: string, now: string): Promise<boolean> {
  if (!(await linksEnabled(config))) return false;
  return (await config.store.first(`SELECT 1 FROM share_links WHERE id = ? AND artifact_id = ? AND ${liveSQL(false)}`, [linkID, artifactID, now])) !== null;
}

/**
 * Takes one of the five tries a minute a link allows, in one statement, so answers sent at once cannot all slip in
 * before the first is counted. A minute after the first try of a run the count starts again; the fifth moves
 * failures_since to its own time, and from then the link takes no try for a minute. Changes nothing when locked.
 */
function tryStatement(link: LinkRow, now: Date): Statement {
  const at = now.toISOString();
  const runStart = new Date(now.getTime() - LOCK_MS).toISOString();
  return statement(
    `UPDATE share_links SET
       failures = CASE WHEN failures_since IS NULL OR failures_since <= ? THEN 1 ELSE failures + 1 END,
       failures_since = CASE WHEN failures_since IS NULL OR failures_since <= ? OR failures + 1 >= ? THEN ? ELSE failures_since END
     WHERE id = ? AND NOT (failures >= ? AND failures_since IS NOT NULL AND failures_since > ?)`,
    [runStart, runStart, LOCK_AFTER, at, link.id, LOCK_AFTER, runStart]
  );
}

/** Checks a password typed on the link's page. Every answer takes a try first; a right one gives it back, and a wrong one is logged. */
export async function tryPassword(config: Config, caller: Caller | null, link: LinkRow, password: string): Promise<boolean> {
  const now = new Date();
  const attempt = tryStatement(link, now);
  if ((await config.store.run(attempt.sql, attempt.params)).changes === 0) throw tooManyRequests(LOCKED);
  if (link.password_hash !== null && (await verifyPassword(password, link.password_hash))) {
    await config.store.run("UPDATE share_links SET failures = failures - 1 WHERE id = ? AND failures > 0", [link.id]);
    return true;
  }
  const denied = await deniedVisit(config, caller, link, "password", now.toISOString());
  await config.store.run(denied.sql, denied.params);
  return false;
}

/** Signed with the link's password hash, so changing or removing the password ends every pass made before. */
const passMessage = (link: LinkRow, expires: number) => `link-pass:${link.id}.${expires}.${link.password_hash ?? ""}`;

/** The cookie a right password sets: an hour, sent only to this link's own path. */
export async function passCookie(config: Config, link: LinkRow, token: string, now = Date.now()): Promise<string> {
  const expires = Math.floor(now / 1000) + PASS_SECONDS;
  return `${PASS_COOKIE}=${expires}.${await hmacSign(config.signingKey, passMessage(link, expires))}; Path=/s/${token}; Secure; HttpOnly; SameSite=Lax; Max-Age=${PASS_SECONDS}`;
}

/** Whether the visitor gave this link's current password within the hour. */
export async function hasPassed(config: Config, link: LinkRow, request: Request): Promise<boolean> {
  const [expires = "", signature] = (readCookie(request, PASS_COOKIE) ?? "").split(".");
  if (!/^\d+$/.test(expires) || !signature || Number(expires) * 1000 <= Date.now()) return false;
  return hmacVerify(config.signingKey, passMessage(link, Number(expires)), signature);
}
