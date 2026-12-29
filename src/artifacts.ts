import {
  accessTo,
  actionsFor,
  allows,
  assertVisibilityCap,
  authorize,
  artifactGrantsRead,
  artifactGrantsSQL,
  COMMENTS_NOT_ENABLED,
  grantsEnabled,
  heldGrants,
  keyArtifactsSQL,
  keyProjectsSQL,
  keyReaches,
  LOCAL_STORAGE_NOT_ENABLED,
  memberSQL,
  missing,
  OWNER_REMOVED,
  ownerSQL,
  refuse,
  sharedSQL,
  sponsorSeesSQL,
  STATE_NOT_ENABLED,
  type Access,
  type Action,
  type ArtifactGrantColumns,
  type ArtifactResource,
  type Authorized,
  type ChainLink,
  type CommentsMode,
  type GrantRole,
  type HeldGrants,
  type Resource,
  type StateRule,
  type StateRules,
  type StateScope
} from "./access";
import { actsForItself, type Caller } from "./auth";
import type { Manifest } from "./cache";
import { buildComponent } from "./component";
import { trashDaysFrom, type Config } from "./config";
import { getBase64Decoded, randomID, sha256Hex } from "./crypto_helpers";
import { decodeCursor, decodeOffset, keyset, offsetCursor, pageOf } from "./cursor";
import { diffText, type Hunk } from "./diff";
import { assertEmbeddable, assertEmbedsEnabled, embedChange, embedOf, type Embed } from "./embeds";
import { badRequest, conflict, forbidden, gone, notEnabled, notFound, oneOf, takenDown, tooLarge, versionConflict, type HTTPError } from "./errors";
import { artifactIn, eventStatement, onBehalfOf, type Condition } from "./events";
import { assertFavoritesEnabled, starColumn, starredSQL, writeFavorite, type FavoriteState } from "./favorites";
import { formatBytes } from "./html";
import { displayName, principalColumns, principalFrom, recordsMembers, type Principal } from "./identity";
import { entryRow, kindSQL, knowledgeEnabled, PIN_REQUIRED, USE_ENTRY_TOOLS, type ArtifactKind, type EntryFormat } from "./knowledge";
import { hasLiveLink, limitsEnabled, linkForPublic, linkKeepsFrame, linksEnabled, opensForHolder, publicURL, writeLinks, type LinkColumns } from "./links";
import {
  assertInOrganization,
  assertProjectsEnabled,
  assertTemplatesEnabled,
  assertVisibleProject,
  authorizeProject,
  fileArtifact,
  generalProjectResource,
  inOrganization,
  MAX_DEPTH,
  projectChainSQL,
  projectRef,
  projectResource,
  projectsEnabled,
  readChain,
  SUBTREE_IDS,
  summarizeProject,
  templatesEnabled,
  type ChainColumns,
  type Filing,
  type Project,
  type ProjectRef,
  type ProjectSummary
} from "./projects";
import { madeBy, readStoredProvenance, type MadeBy, type Provenance, type Surface } from "./provenance";
import { assertWithinQuotas } from "./quotas";
import { OPENNESS, type ReviewKind } from "./restrictions";
import { assertSearchEnabled, indexWrites, retitleWrites, snippetHTML, storedVersionText } from "./search";
import { describeFindings, isScannable, MAX_FINDINGS, MAX_SCAN_BYTES, scanForSecrets, type SecretFinding } from "./secret_scan";
import { S3Error } from "./store/s3";
import { statement, type Statement, type Store, type TextQuery, type Value } from "./store/store";
import {
  holdStatements,
  publishReview,
  reviewLost,
  reviewsEnabled,
  widenReview,
  type Approval,
  type Base,
  type HeldChange,
  type PendingReview,
  type Replay,
  type ReviewReason
} from "./reviews";
import { assertSubscriptionsEnabled, subscribePublisher, watchedSQL } from "./subscriptions";
import { versionText } from "./text_extract";
import { ANALYTICS_NOT_ENABLED, daysSince, LISTED_DAYS, recordsViews } from "./views";

export const VISIBILITIES = ["private", "org", "public"] as const;
export type Visibility = (typeof VISIBILITIES)[number];
/** How a public artifact opens for someone with no role on it: by its id, or only through its live share link. */
export type PublicMode = "id" | "link";
export const ENTRY_FILE = "index.html";

export const MAX_TITLE = 200;
export const MAX_DESCRIPTION = 2000;
export const MAX_MESSAGE = 500;
const MAX_PATH = 300;
const PATH_SEGMENT = /^[\w.@+~-]+$/;
const MAX_DIFF_BYTES = 1024 * 1024;
export const TEXTUAL = /^(text\/|application\/(json|xml|javascript)|image\/svg\+xml)/;

const CONTENT_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  pdf: "application/pdf",
  wasm: "application/wasm"
};

/** sha256 is the file's hex digest; versions published before it was recorded have none. */
export type FileEntry = { path: string; content_type: string; bytes: number; sha256?: string };

export const isHTMLPage = (file: Pick<FileEntry, "content_type">) => file.content_type.startsWith("text/html");

/** The page people open, as an HTML page: what the content host adds its scripts to, and what point edits change. */
export const isEntryPage = (file: Pick<FileEntry, "path" | "content_type">) => file.path === ENTRY_FILE && isHTMLPage(file);

/** What a file published on its own is, beside the index.html made to show it: text to copy, or an image or PDF. */
const SHOWN_TEXT = /^(text\/(markdown|plain|csv)|application\/json)\b/;
const SHOWN_BINARY = /^(image\/|application\/pdf\b)/;

/**
 * What Copy contents copies of a version: a Markdown, text, CSV or JSON file published on its own, or else the
 * index.html; null for an image or PDF published on its own, which has no text.
 */
export function sourceFile(files: FileEntry[]): FileEntry | null {
  const alone = files.length === 2 ? files.find((file) => file.path !== ENTRY_FILE && !file.path.includes("/")) : undefined;
  if (alone && SHOWN_BINARY.test(alone.content_type)) return null;
  if (alone && SHOWN_TEXT.test(alone.content_type)) return alone;
  return files.find((file) => file.path === ENTRY_FILE && TEXTUAL.test(file.content_type)) ?? null;
}

export type ArtifactRow = {
  id: string;
  title: string;
  description: string;
  visibility: Visibility;
  owner_id: string;
  current_version: number;
  created_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
  deleted_at: string | null;
  organization_id: string | null;
  /** Absent before migration 0007; null for an artifact with no organization. */
  project_id?: string | null;
  /** Absent before migration 0005. */
  purge_after?: string | null;
  purged_at?: string | null;
  /** Absent before migration 0008. */
  taken_down_at?: string | null;
  takedown_reason?: string | null;
  /** Absent before migration 0013, which gives every artifact "id". */
  public_mode?: PublicMode;
  /** Who may comment, when the artifact sets it; absent before migration 0014. */
  comments_mode?: CommentsMode | null;
  /** Who besides its editors reads and writes its saved state, both null while it is off; absent before migration 0025. */
  state_read?: StateRule | null;
  state_write?: StateRule | null;
  /** Where the page's localStorage is saved, null for each viewer's own area; absent before migration 0036. */
  state_local_storage?: StateScope | null;
  /** Absent before migration 0019. */
  is_template?: number;
  /** The sites allowed to embed it as JSON, null while embedding is off; absent before migration 0029. */
  embed_sites?: string | null;
  /** The first version's forked_from, absent before migration 0019. */
  forked_from?: string | null;
  /** The format of the knowledge entry it is; null for a page, absent before migration 0022. */
  entry_format?: EntryFormat | null;
  /** The current version's provenance, absent before migration 0004. */
  current_provenance?: string | null;
  /** 1 once an admin removed the owner from the artifact's organization; absent before migration 0011. */
  owner_removed?: number;
  /** Whether the reader starred it, read only for a reader and from migration 0012; SQLite answers 1 or 0, Postgres a boolean. */
  favorite?: number | boolean;
  owner_name: string;
  owner_email: string | null;
  owner_kind: Principal["kind"];
} & ChainColumns &
  LinkColumns;

type ListedRow = ArtifactRow & {
  sort_title: string;
  recent_at: string;
  current_by_id: string | null;
  current_by_name: string | null;
  current_by_email: string | null;
  current_by_kind: Principal["kind"] | null;
  current_key_id: string | null;
  current_key_name: string | null;
  current_key_revoked_at: string | null;
  /** In the Most viewed order only: see viewRank. */
  view_rank?: number;
};

type VersionRow = {
  artifact_id: string;
  version: number;
  title: string;
  blob_prefix: string;
  files: string;
  bytes: number;
  message: string;
  created_by: string;
  on_behalf_of: string | null;
  created_at: string;
  surface?: Surface | null;
  provenance?: string | null;
  restored_from?: number | null;
  /** Absent before migration 0019. */
  forked_from?: string | null;
  created_by_name: string;
  created_by_email: string | null;
  created_by_kind: Principal["kind"];
  on_behalf_of_name: string | null;
  on_behalf_of_email: string | null;
};

type PublishedVersionRow = VersionRow & { key_id: string | null; key_name: string | null; key_revoked_at: string | null };

export type ArtifactSummary = {
  id: string;
  title: string;
  description: string;
  visibility: Visibility;
  url: string;
  /** Where anyone can open it: its share link, or url while a public artifact still opens by its id; null when nothing opens it for everyone. */
  public_url: string | null;
  version: number;
  owner: { name: string; email: string | null; kind: Principal["kind"] };
  made_by: MadeBy | null;
  /** Null for an artifact filed nowhere, and for a viewer outside the organization that files it. */
  project: ProjectRef | null;
  /** Whether the caller starred it. */
  favorite: boolean;
  created_at: string;
  updated_at: string;
  /** In the trash only: when it was deleted, and when the purge job removes it. */
  deleted_at?: string;
  purge_after?: string | null;
  /** Set while an admin has taken the artifact down; only its owner is told why. */
  taken_down: { at: string; reason: string | null } | null;
  /** Who may comment, set on the artifact itself; null takes its project's, then its organization's. */
  comments_mode: CommentsMode | null;
  /** Offered by list_templates to start from; false before migration 0019. */
  is_template: boolean;
  /** Where a fork's first version was copied from; null for an artifact that is not a fork. */
  forked_from: ForkedFrom | null;
  /** The sites that may embed it and its iframe; null while embedding is off, and for a reader whose only access is its public address. */
  embed: Embed | null;
  /** Who besides its editors reads and writes the page's saved state; null while saved state is off. */
  state: StateRules | null;
};

/**
 * The version a fork copied: which one, for someone who can open it; for anyone else every field is
 * null, saying only that it was copied.
 */
export type ForkedFrom = { artifact_id: string | null; version: number | null; title: string | null; url: string | null };

const UNSEEN_SOURCE: ForkedFrom = { artifact_id: null, version: null, title: null, url: null };

/** Who made the call that published a version: a service, when it published for the owner. */
export type Publisher = { kind: Principal["kind"]; name: string };

/** The key a version was published with; a revoked one keeps naming what it published. */
export type PublishingKey = { id: string; name: string; revoked_at: string | null };

/** A list item names who published its current version and with which key; null for a version from before keys were recorded. */
export type ListedArtifact = ArtifactSummary & { published_by: Publisher | null; key: PublishingKey | null };

/**
 * Who wrote a version, for anyone who can read it. The service records everything but `agent` and
 * `model`, which are what the publisher declared.
 */
export type ReadProvenance = {
  owner: { name: string; kind: Principal["kind"] };
  published_by: Publisher;
  key: PublishingKey | null;
  agent: string | null;
  model: string | null;
  surface: Surface | null;
  version_at: string;
};

export type VersionSummary = {
  version: number;
  title: string;
  bytes: number;
  message: string;
  published_by: string;
  on_behalf_of: string | null;
  created_at: string;
  /** How the version reached the service, as the service recorded it; null before that was recorded. */
  surface: Surface | null;
  made_by: MadeBy | null;
  /** Staff only: everything the publisher declared, as reported by the publisher. */
  provenance?: Provenance | null;
  /** The version a restore brought back; null for a publish, and for every version before migration 0006. */
  restored_from: number | null;
  /** The version a fork copied, on the fork's first version; null for every other version. */
  forked_from: ForkedFrom | null;
};

/** A file to publish as text or base64, or as the bytes another version already holds. */
export type UploadFile = { path: string; content: string; encoding?: string } | { path: string; bytes: Uint8Array<ArrayBuffer> };

/** One more event to record with a version, in the batch that writes it; its detail gets the version's number. */
export type VersionEvent = { action: string; detail: Record<string, unknown> };

export type PublishInput = {
  artifactID?: string;
  title?: string;
  description?: string;
  visibility?: Visibility;
  message?: string;
  expectedVersion?: number;
  provenance?: Provenance;
  /** Only for a new artifact; move an existing one with moveArtifact. */
  projectID?: string;
  files: UploadFile[];
  /** Set by the knowledge base's tools alone: the format of the entry this publishes a version of. */
  entry?: EntryFormat;
  event?: VersionEvent;
  /** Files a review request holds, stored already, which approving it publishes in place of `files`. */
  stored?: { prefix: string; files: FileEntry[]; warnings: SecretFinding[] };
  /** The id a new artifact gets: the one its review request set aside. */
  newID?: string;
  /**
   * Set by claimUnclaimed alone: writes that go before and after the publish's own in its batch, and the refusal where a
   * review would hold the publish, which a claim cannot wait for.
   */
  claim?: { before: Statement[]; after: Statement[]; cannotWait: HTTPError };
};

export function artifactURL(config: Config, id: string, version?: number): string {
  return `${config.appOrigin}/a/${id}${version === undefined ? "" : `?v=${version}`}`;
}

export function contentTypeFor(path: string): string {
  return CONTENT_TYPES[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
}

export const parseVisibility = (value: unknown, field = "visibility"): Visibility => oneOf(VISIBILITIES, value, field);

/** Who is looking, with the grants they held when the call began. */
export type Reader = { caller: Caller | null; grants: HeldGrants };

export function artifactResource(row: ArtifactRow): ArtifactResource {
  return {
    type: "artifact",
    id: row.id,
    owner_id: row.owner_id,
    owner_removed: row.owner_removed === 1,
    visibility: row.visibility,
    organization_id: row.organization_id,
    chain: readChain(row),
    public_mode: row.public_mode ?? "id"
  };
}

/** The project an artifact is filed in, from its row's chain columns; null for one filed nowhere. */
function filedIn(row: ArtifactRow) {
  const chain = readChain(row);
  const own = chain.at(-1);
  return own && row.chain_organization_id ? projectResource({ id: own.id, organization_id: row.chain_organization_id, chain }) : null;
}

/** What a reader may learn of each fork's source, by the `<artifact id>@<version>` a version records. */
type ForkSources = Map<string, ForkedFrom>;

function parseForkedFrom(recorded: string): { id: string; version: number } | null {
  const at = recorded.lastIndexOf("@");
  const version = Number(recorded.slice(at + 1));
  return at > 0 && Number.isSafeInteger(version) && version > 0 ? { id: recorded.slice(0, at), version } : null;
}

/** The sources of the forks among `recorded`, read together, and nothing read when nothing was forked. */
async function forkSources(config: Config, reader: Reader, recorded: (string | null | undefined)[]): Promise<ForkSources> {
  const references = [...new Set(recorded.filter((reference): reference is string => !!reference))];
  const parsed = references.map((reference) => ({ reference, source: parseForkedFrom(reference) }));
  const ids = [...new Set(parsed.flatMap(({ source }) => (source ? [source.id] : [])))];
  if (ids.length === 0) return new Map();
  const byID = new Map((await getLiveArtifacts(config, ids)).map((row) => [row.id, row]));
  return new Map(
    parsed.map(({ reference, source }) => {
      const row = source && byID.get(source.id);
      return [reference, source && row && opensFor(reader, row) ? { artifact_id: row.id, version: source.version, title: row.title, url: artifactURL(config, row.id, source.version) } : UNSEEN_SOURCE];
    })
  );
}

const forkedFrom = (recorded: string | null | undefined, sources: ForkSources): ForkedFrom | null =>
  recorded ? (sources.get(recorded) ?? UNSEEN_SOURCE) : null;

async function summarize(config: Config, row: ArtifactRow, reader: Reader, sources: ForkSources): Promise<ArtifactSummary> {
  // An outsider opening a public artifact learns nothing of how its organization files things.
  const project = filedIn(row);
  const seesProject = project !== null && accessTo(reader.caller, project, reader.grants) !== null;
  // Where a page is embedded is its organization's business, as how it files things is.
  const opens = await publicURL(config, row, new Date().toISOString());
  const seesEmbed = !!row.embed_sites && (accessTo(reader.caller, artifactResource(row), reader.grants)?.via ?? "public") !== "public";
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    visibility: row.visibility,
    url: artifactURL(config, row.id),
    public_url: opens,
    version: row.current_version,
    owner: { name: displayName(row.owner_name, row.owner_email, row.owner_id), email: row.owner_email, kind: row.owner_kind },
    made_by: madeBy(readStoredProvenance(row.current_provenance)),
    project: seesProject ? projectRef(row) : null,
    favorite: Boolean(row.favorite),
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(row.deleted_at === null ? {} : { deleted_at: row.deleted_at, purge_after: row.purge_after ?? null }),
    taken_down: row.taken_down_at
      ? { at: row.taken_down_at, reason: reader.caller?.principal.id === row.owner_id ? (row.takedown_reason ?? null) : null }
      : null,
    comments_mode: row.comments_mode ?? null,
    is_template: Boolean(row.is_template),
    forked_from: forkedFrom(row.forked_from, sources),
    embed: seesEmbed ? embedOf(config, row, opens) : null,
    state: stateRulesOf(row)
  };
}

/** Who besides its editors reads and writes an artifact's saved state; null while it is off, and before migration 0025. */
export function stateRulesOf(row: Pick<ArtifactRow, "state_read" | "state_write" | "state_local_storage">): StateRules | null {
  return row.state_read ? { read: row.state_read, write: row.state_write ?? "editors", local_storage: row.state_local_storage ?? "private" } : null;
}

async function summarizeOne(config: Config, row: ArtifactRow, reader: Reader): Promise<ArtifactSummary> {
  return await summarize(config, row, reader, await forkSources(config, reader, [row.forked_from]));
}

function publishingKey(id: string | null, name: string | null, revokedAt: string | null): PublishingKey | null {
  return id ? { id, name: name ?? "", revoked_at: revokedAt } : null;
}

async function listed(config: Config, row: ListedRow, reader: Reader, sources: ForkSources): Promise<ListedArtifact> {
  return {
    ...(await summarize(config, row, reader, sources)),
    published_by:
      row.current_by_id && row.current_by_kind
        ? { kind: row.current_by_kind, name: displayName(row.current_by_name, row.current_by_email, row.current_by_id) }
        : null,
    key: publishingKey(row.current_key_id, row.current_key_name, row.current_key_revoked_at)
  };
}

// WHY: migration 0004 adds versions.surface and versions.provenance, and a person applies it after
// this code deploys. Until then publishing stores neither and reads find none, rather than failing.
// Once 0004 is applied everywhere, this check and its callers' fallbacks can go.
function recordsProvenance(store: Store): Promise<boolean> {
  return store.hasColumn("versions", "provenance");
}

// WHY: no column records the key a version was published with, so it is read from the detail of the event that
// wrote the version (a restore writes one too).
function publishingKeyID(store: Store, artifactID: string, version: string): string {
  return `SELECT ${store.jsonValue("e.detail", "key_id", "text")} FROM events e
    WHERE e.artifact_id = ${artifactID} AND e.action IN ('artifact.create', 'artifact.publish', 'artifact.restore') AND ${store.jsonValue("e.detail", "version", "integer")} = ${version}
    ORDER BY e.id DESC LIMIT 1`;
}

type Select = { sql: string; params: Value[] };

/** Columns and joins a query adds to the select, and the values they bind, its columns' first, which follow the select's own. */
type SelectExtra = { columns: string[]; joins: string[]; values: Value[] };

/**
 * `viewerID` adds whether that principal starred it. `listing` adds who published the current version
 * and with which key, and the title as the title order compares it, which only list items carry;
 * `only` selects just those columns.
 */
async function artifactSelect(config: Config, viewerID: string | null, options: { listing?: boolean; only?: string; extra?: SelectExtra } = {}): Promise<Select> {
  const { listing, only, extra } = options;
  // Migration 0019 adds versions.forked_from together with the templates' column.
  const [provenance, projects, links, limits, forks, star, members, entries] = await Promise.all([
    recordsProvenance(config.store),
    projectsEnabled(config),
    linksEnabled(config),
    limitsEnabled(config),
    templatesEnabled(config),
    only === undefined ? starColumn(config, "artifact", "a.id", viewerID) : null,
    recordsMembers(config.store),
    knowledgeEnabled(config.store)
  ]);
  const columns = ["a.*", "o.name AS owner_name", "o.email AS owner_email", "o.kind AS owner_kind", `${provenance ? "cv.provenance" : "NULL"} AS current_provenance`];
  if (members) columns.push(`CASE WHEN ${OWNER_REMOVED} THEN 1 ELSE 0 END AS owner_removed`);
  const joins = ["JOIN principals o ON o.id = a.owner_id", "LEFT JOIN versions cv ON cv.artifact_id = a.id AND cv.version = a.current_version"];
  const params: Value[] = [];
  if (projects) {
    const chain = projectChainSQL("a.project_id");
    columns.push(chain.columns);
    joins.push(chain.joins);
  }
  if (star) {
    columns.push(star.sql);
    params.push(...star.values);
  }
  // The public link: share_links_public keeps this to one row, as share_links_unrevoked did before migration 0027.
  if (links) {
    columns.push(
      "sl.id AS link_id",
      "sl.expires_at AS link_expires_at",
      "sl.token_hash AS link_token_hash",
      "CASE WHEN sl.password_hash IS NULL THEN 0 ELSE 1 END AS link_password"
    );
    if (limits) columns.push("sl.max_uses AS link_max_uses", "sl.uses AS link_uses");
    joins.push(`LEFT JOIN share_links sl ON sl.artifact_id = a.id AND sl.revoked_at IS NULL${limits ? " AND sl.label IS NULL" : ""}`);
  }
  // A fork records its source on its first version, which stays its origin whatever is published after.
  if (forks) {
    columns.push("fv.forked_from AS forked_from");
    joins.push("LEFT JOIN versions fv ON fv.artifact_id = a.id AND fv.version = 1");
  }
  if (entries) {
    columns.push("ke.format AS entry_format");
    joins.push("LEFT JOIN knowledge_entries ke ON ke.artifact_id = a.id");
  }
  if (listing) {
    columns.push(
      "LOWER(a.title) AS sort_title",
      "p.id AS current_by_id, p.name AS current_by_name, p.email AS current_by_email, p.kind AS current_by_kind",
      "k.id AS current_key_id, k.name AS current_key_name, k.revoked_at AS current_key_revoked_at"
    );
    joins.push("LEFT JOIN principals p ON p.id = cv.created_by", `LEFT JOIN api_keys k ON k.id = (${publishingKeyID(config.store, "a.id", "a.current_version")})`);
  }
  if (extra) {
    columns.push(...extra.columns);
    joins.push(...extra.joins);
    params.push(...extra.values);
  }
  return { sql: `SELECT ${only ?? columns.join(", ")} FROM artifacts a ${joins.join(" ")}`, params };
}

export async function getLiveArtifact(config: Config, id: string, viewerID: string | null = null): Promise<ArtifactRow | null> {
  const select = await artifactSelect(config, viewerID);
  return config.store.first<ArtifactRow>(`${select.sql} WHERE a.id = ? AND a.deleted_at IS NULL`, [...select.params, id]);
}

/** The artifacts among `ids`, only the live ones when `live`, a query per hundred so none passes D1's limit on bound values. */
async function artifactsAmong(config: Config, ids: string[], live: boolean): Promise<ArtifactRow[]> {
  const select = await artifactSelect(config, null);
  const batches: Promise<ArtifactRow[]>[] = [];
  for (let start = 0; start < ids.length; start += 100) {
    const batch = ids.slice(start, start + 100);
    batches.push(config.store.query<ArtifactRow>(`${select.sql} WHERE a.id IN (${batch.map(() => "?").join(", ")})${live ? " AND a.deleted_at IS NULL" : ""}`, [...select.params, ...batch]));
  }
  return (await Promise.all(batches)).flat();
}

export function getLiveArtifacts(config: Config, ids: string[]): Promise<ArtifactRow[]> {
  return artifactsAmong(config, ids, true);
}

/** Artifact `id` while it is neither deleted nor taken down; null otherwise. */
export async function liveArtifact(config: Config, id: string | null | undefined): Promise<ArtifactRow | null> {
  const artifact = id ? await getLiveArtifact(config, id) : null;
  return artifact && !artifact.taken_down_at ? artifact : null;
}

/** The artifacts among `ids`, deleted or not. */
export function findArtifacts(config: Config, ids: string[]): Promise<ArtifactRow[]> {
  return artifactsAmong(config, ids, false);
}

/** Deleted or not. */
async function findArtifact(config: Config, id: string, viewerID: string | null): Promise<ArtifactRow | null> {
  const select = await artifactSelect(config, viewerID);
  return config.store.first<ArtifactRow>(`${select.sql} WHERE a.id = ?`, [...select.params, id]);
}

/** For reading back what a write did, once the call was authorized. */
async function getArtifact(config: Config, id: string, viewerID: string | null): Promise<ArtifactRow> {
  const artifact = await findArtifact(config, id, viewerID);
  if (!artifact) throw new Error(`artifact ${id} missing right after a write`);
  return artifact;
}

const day = (iso: string) => iso.slice(0, 10);

function deletedMessage(deletedAt: string, artifact: Pick<ArtifactRow, "purge_after" | "purged_at">, now: string): string {
  const deleted = `This artifact was deleted on ${day(deletedAt)}`;
  if (artifact.purged_at?.startsWith("claiming:")) return `${deleted}; its files are being purged`;
  if (artifact.purged_at) return `${deleted} and purged on ${day(artifact.purged_at)}`;
  if (artifact.purge_after && artifact.purge_after > now) return `${deleted}; its owner can restore it from the trash until ${day(artifact.purge_after)}`;
  return deleted;
}

/** `resource` is what was authorized, with who may comment when the comments option read it. */
export type ArtifactAccess = { artifact: ArtifactRow; access: Authorized; reader: Reader; resource: ArtifactResource };

/**
 * How a request came to an artifact through a share link. "link" is the link's own page, which checked the link.
 * "token" is an anonymous view token on the content origin: the app mints one only for a page that opened for
 * anyone, so it reads an artifact that opens only through its links while its public link is live. `{ link }` is a
 * view token a link's page minted, which reads it while that link is neither revoked nor expired.
 */
export type Through = "link" | "token" | { link: string };

/**
 * Whether a request came through a link that opens the artifact for it, which decides anything only for a public
 * artifact in mode link. The public link is joined already, so only a recipient's link costs a read.
 */
async function throughLink(config: Config, through: Through | undefined, caller: Caller | null, artifact: ArtifactRow): Promise<boolean> {
  if (through === "link") return true;
  if (through === undefined || caller !== null || artifact.visibility !== "public" || artifact.public_mode !== "link") return false;
  const now = new Date().toISOString();
  if (through === "token") return hasLiveLink(artifact, now);
  if (through.link === artifact.link_id) return opensForHolder({ revoked_at: null, expires_at: artifact.link_expires_at ?? null }, now);
  return linkKeepsFrame(config, through.link, artifact.id, now);
}

/**
 * The artifact once the caller may do `action` with it. A missing artifact and one the caller may not
 * see are the same 404. A deleted one is 410 to whoever could open it before, so deleting reveals
 * nothing that was hidden, unless `trashed` lets the action reach into the trash. `starred` reads
 * whether the caller starred it, for a call that returns its summary. `comments` reads who may comment,
 * for the comment action, and `state` names the saved state a state action reaches; `then` is refused,
 * and recorded, once the caller can see it.
 */
export async function authorizeArtifact(
  config: Config,
  caller: Caller | null,
  action: Action,
  id: string,
  options: AuthorizeArtifactOptions = {}
): Promise<ArtifactAccess> {
  // WHY: the caller's grants do not depend on the artifact, so they are read beside it rather than after it.
  const [artifact] = await Promise.all([findArtifact(config, id, options.starred ? (caller?.principal.id ?? null) : null), heldGrants(config, caller)]);
  if (!artifact) throw missing(config, caller, "artifact", id);
  return authorizeRow(config, caller, action, artifact, options);
}

type AuthorizeArtifactOptions = {
  trashed?: boolean;
  through?: Through;
  starred?: boolean;
  comments?: (artifact: ArtifactRow) => Promise<CommentsMode>;
  state?: StateScope;
  then?: HTTPError;
  /** The caller's grants on the artifact, read with it: see authorize(). */
  grants?: HeldGrants;
};

/** authorizeArtifact for an artifact already read. */
async function authorizeRow(config: Config, caller: Caller | null, action: Action, artifact: ArtifactRow, options: AuthorizeArtifactOptions): Promise<ArtifactAccess> {
  const then = (options.trashed ? null : unavailable(artifact, caller)) ?? options.then ?? null;
  const resource: ArtifactResource = { ...artifactResource(artifact), linked: await throughLink(config, options.through, caller, artifact) };
  if (options.comments) resource.comments = await options.comments(artifact);
  if (options.state) resource.state = { rules: stateRulesOf(artifact), scope: options.state };
  const access = await authorize(config, caller, action, resource, { then, grants: options.grants });
  return { artifact, access, reader: { caller, grants: access.grants }, resource };
}

/**
 * Whether `reader` may open `artifact`, as authorizeArtifact decides a read, but asking only and recording nothing;
 * `linked` through one of its share links.
 */
export function opensFor(reader: Reader, artifact: ArtifactRow, linked = false): boolean {
  return unavailable(artifact, reader.caller) === null && accessTo(reader.caller, { ...artifactResource(artifact), linked }, reader.grants) !== null;
}

/** opensFor with the grants `caller` holds now. */
export async function opensNow(config: Config, caller: Caller, artifact: ArtifactRow): Promise<boolean> {
  return opensFor({ caller, grants: await heldGrants(config, caller) }, artifact);
}

/** A deleted artifact is 410 and one an admin took down 451, to whoever could open it; only its owner is told why it was taken down. */
function unavailable(artifact: ArtifactRow, caller: Caller | null): HTTPError | null {
  if (artifact.deleted_at !== null) return gone(deletedMessage(artifact.deleted_at, artifact, new Date().toISOString()));
  if (!artifact.taken_down_at) return null;
  return takenDown(
    caller?.principal.id === artifact.owner_id
      ? `An admin took this artifact down: ${artifact.takedown_reason ?? "no reason given"}. You can still delete it.`
      : "This artifact was taken down for breaking String Artifacts' rules"
  );
}

/** An org artifact is shared with the organization it records, so there has to be one. */
function assertVisibilityFor(caller: Caller, organizationID: string | null, visibility: Visibility, owner: boolean): void {
  if (visibility !== "org" || organizationID !== null) return;
  throw badRequest(
    owner
      ? `${caller.principal.email ?? caller.principal.name} has no team, so their artifacts can be private or public, not org`
      : "This artifact has no team, so it can be private or public, not org"
  );
}

/** A publish or a visibility change records the owner's organization as of the call; anyone else leaves the artifact's as it is. */
export function recordedOrganization(caller: Caller, artifact: Pick<ArtifactRow, "owner_id" | "organization_id">): string | null {
  return artifact.owner_id === caller.principal.id ? caller.viewer.organizationID : artifact.organization_id;
}

export function boundedText(value: string | undefined, field: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length > max) throw badRequest(`${field} is longer than ${max} characters`);
  return trimmed;
}

export function assertSafePath(path: string): void {
  const segments = path.split("/");
  const valid =
    path.length <= MAX_PATH &&
    segments.every((segment) => PATH_SEGMENT.test(segment) && segment !== "." && segment !== "..");
  if (!valid) {
    throw badRequest(
      `Bad file path "${path}": use relative paths like "index.html" or "assets/app.js" (letters, digits, . _ - @ + ~), no leading slash`
    );
  }
}

export type DecodedFile = { path: string; bytes: Uint8Array<ArrayBuffer>; contentType: string };

type Limits = Config["limits"];

const tooManyFiles = (limits: Limits) => tooLarge(`At most ${limits.files} files per artifact`);
const tooManyBytes = (limits: Limits) => tooLarge(`An artifact can hold at most ${limits.bytes / 1024 / 1024} MB`);

/** `limits` are what one version may hold, unless a publish with no key holds less. */
export function decodeFiles(config: Config, uploaded: UploadFile[], limits: Limits = config.limits): DecodedFile[] {
  const files = buildComponent(uploaded, ENTRY_FILE);
  if (files.length === 0) throw badRequest(`An artifact needs at least ${ENTRY_FILE}`);
  if (files.length > limits.files) throw tooManyFiles(limits);
  const encoder = new TextEncoder();
  const seen = new Set<string>();
  const decoded = files.map((file) => {
    assertSafePath(file.path);
    if (seen.has(file.path)) throw badRequest(`"${file.path}" appears twice`);
    seen.add(file.path);
    if ("bytes" in file) return { path: file.path, bytes: file.bytes, contentType: contentTypeFor(file.path) };
    const encoding = file.encoding ?? "utf8";
    if (encoding !== "utf8" && encoding !== "base64") throw badRequest(`"${file.path}": encoding must be utf8 or base64`);
    const bytes = encoding === "utf8" ? encoder.encode(file.content) : getBase64Decoded(file.content);
    if (!bytes) throw badRequest(`"${file.path}" is not valid base64`);
    return { path: file.path, bytes, contentType: contentTypeFor(file.path) };
  });
  if (!seen.has(ENTRY_FILE)) throw badRequest(`Every artifact needs an ${ENTRY_FILE}; it is the page people open`);
  const total = decoded.reduce((sum, file) => sum + file.bytes.length, 0);
  if (total > limits.bytes) throw tooManyBytes(limits);
  return decoded;
}

const AGENT_TARGET = "An agent publishes only into the projects it was granted: pass project_id (whoami lists them)";
const KEY_TARGET = "This API key publishes only into the projects it is limited to: pass project_id (whoami lists them)";
const KEY_ARTIFACTS = "This API key reaches only the artifacts it is limited to, so it publishes no new ones (whoami lists them)";

/** `chain` is the folders where it lands, from the top level down, whose review settings it takes. */
type Placement = { organizationID: string | null; filing: Filing; reader: Reader; chain: ChainLink[] };

const PLACING = { publish: "Publishing into this project", fork: "Forking into this project" } as const;

/**
 * Where a new artifact goes once the caller may publish or fork there: into `requested`, a project of
 * the caller's organization, or else its organization's General project, or nowhere without one.
 */
async function authorizeNewArtifact(
  config: Config,
  caller: Caller,
  requested: string | undefined,
  now: string,
  action: keyof typeof PLACING = "publish"
): Promise<Placement> {
  if (requested !== undefined) {
    const { project, access } = await authorizeProject(config, caller, action, requested, () => ({ doing: PLACING[action] }));
    assertInOrganization(project, caller.viewer.organizationID);
    return { organizationID: project.organization_id, filing: { projectID: project.id, statements: [] }, reader: { caller, grants: access.grants }, chain: project.chain };
  }
  const organizationID = caller.viewer.organizationID;
  // Only an agent, or a key limited to projects or artifacts, can be shut out of its own General; it hears where it can publish rather than a not-found.
  const target = await defaultTarget(config, caller);
  const restrictions = caller.key?.restrictions;
  const unseen = restrictions?.artifacts ? KEY_ARTIFACTS : restrictions?.projects ? KEY_TARGET : AGENT_TARGET;
  const access = await authorize(config, caller, action, target, { unseen: forbidden(unseen) });
  return { organizationID, filing: await fileArtifact(config, organizationID, null, now), reader: { caller, grants: access.grants }, chain: target.type === "project" ? target.chain : [] };
}

/** A project's summary with the caller's role there, whether publish_artifact with it is accepted, and whether that publish waits for review. */
export type PublishingSummary = ProjectSummary & { role: GrantRole | null; can_publish: boolean; review_required: boolean };

/**
 * Each of `projects` with what publishing a new private page into it does now, decided as authorizeNewArtifact and
 * publishArtifact decide it, with no query of its own for a project read with its folders' reviews. `callable` is
 * whether the caller's key may call publish_artifact. Quotas and rate limits, which belong to an organization or a key
 * rather than a folder, are left out.
 */
export async function summarizePublishing(config: Config, caller: Caller, projects: Project[], callable: boolean): Promise<PublishingSummary[]> {
  const [grants, reviews] = await Promise.all([heldGrants(config, caller), reviewsEnabled(config)]);
  return Promise.all(
    projects.map(async (project) => {
      const resource = projectResource(project);
      const access = accessTo(caller, resource, grants);
      const can_publish = callable && allows(caller, access, "publish", resource, grants) && inOrganization(project, caller.viewer.organizationID);
      const page = newArtifactResource(caller.principal.id, "", project.organization_id, project.chain, "private");
      const review = can_publish && reviews ? await publishReview(config, caller, { current: null, visibility: "private", chain: project.chain, resource: page }) : null;
      return { ...summarizeProject(config, project), role: access?.role ?? null, can_publish, review_required: review?.waits === "content" };
    })
  );
}

/**
 * A refile, which lands a page in General when its folder is gone or its organization changes, is a move: it may not
 * take the page outside the projects the caller's key is limited to, nor out of a folder's review, as moveArtifact
 * refuses both.
 */
async function assertRefile(config: Config, caller: Caller, artifact: ArtifactRow, organizationID: string | null, filing: Filing): Promise<void> {
  if (filing.projectID === undefined || filing.projectID === artifact.project_id) return;
  const target: Resource = organizationID === null ? { type: "org", id: null } : generalProjectResource(organizationID);
  if (!keyReaches(caller, target)) {
    const refusal = forbidden("This would move the page to General, outside the projects this API key is limited to");
    await refuse(config, caller, "artifact.move", refusal, { to: filing.projectID }, artifact.id);
  }
  const lost = await reviewLost(config, caller, artifactResource(artifact), readChain(artifact), target.type === "project" ? target.chain : []);
  if (lost.length > 0) await refuse(config, caller, "artifact.move", leavingReview(lost), { to: filing.projectID }, artifact.id);
}

const leavingReview = (lost: ReviewKind[]) =>
  forbidden(`Its folder asks a person to review ${lost.join(", ")} changes, and where it would go does not; only someone who may approve them moves it, in the browser`);

/** Where the caller's new artifact lands when it names no project: its organization's General, or its own space without one. */
export async function defaultTarget(config: Config, caller: Caller): Promise<Resource> {
  const organizationID = caller.viewer.organizationID;
  if (organizationID === null) return { type: "org", id: null };
  return (await projectsEnabled(config)) ? generalProjectResource(organizationID) : { type: "org", id: organizationID };
}

/** An existing artifact stays where it is filed, unless the organization its publish records moves it. */
async function placeExisting(config: Config, caller: Caller, found: ArtifactAccess, now: string): Promise<Placement> {
  const organizationID = recordedOrganization(caller, found.artifact);
  const filing = await fileArtifact(config, organizationID, found.artifact, now);
  return { organizationID, filing, reader: found.reader, chain: filedChain(found.artifact, filing) };
}

/** The folders whose review a change asks for: where an artifact is, and the General project a refile takes it to as well. */
function filedChain(artifact: ArtifactRow, filing: Filing): ChainLink[] {
  const chain = readChain(artifact);
  if (!filing.projectID || filing.projectID === artifact.project_id) return chain;
  return [...chain, { id: filing.projectID, owner: null }];
}

type Columns = Record<string, Value>;

function insertStatement(table: string, columns: Columns): Statement {
  const names = Object.keys(columns);
  return statement(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, Object.values(columns));
}

export function updateStatement(table: string, columns: Columns, where: string, ...whereValues: Value[]): Statement {
  const assignments = Object.keys(columns).map((name) => `${name} = ?`);
  return statement(`UPDATE ${table} SET ${assignments.join(", ")} WHERE ${where}`, [...Object.values(columns), ...whereValues]);
}

/** The project column to write, which does not exist before migration 0007. */
const projectColumn = (filing: Filing): Columns => (filing.projectID === undefined ? {} : { project_id: filing.projectID });

const raceLostOr = (store: Store, error: unknown) =>
  store.isUniqueViolation(error, "versions")
    ? versionConflict("Someone published a new version at the same moment; read it again before publishing")
    : store.isUniqueViolation(error, "share_links")
      ? conflict("Someone gave this artifact a link at the same moment; read it again before publishing")
      : error;

function assertExpectedVersion(artifact: ArtifactRow, expected: number | undefined): void {
  if (expected !== undefined && expected !== artifact.current_version) {
    throw versionConflict(`The artifact is at version ${artifact.current_version}, not ${expected}; read it again before publishing`, artifact.current_version);
  }
}

const versionEvent = (caller: Caller, id: string, version: number, event: VersionEvent | undefined, now: string): Statement[] =>
  event ? [eventStatement(caller, event.action, id, { version, ...event.detail }, now)] : [];

type VersionValues = {
  artifact_id: string;
  version: number;
  title: string;
  blob_prefix: string;
  files: string;
  bytes: number;
  message: string;
  created_at: string;
};

/** What a version records of how it was made: declared provenance, and the version a restore or a fork took its files from. */
type Origin = { provenance?: Provenance; restoredFrom?: number; forkedFrom?: string };

/** Leaves out the columns a person has not migrated in yet, so it runs on the schema before and after. */
async function versionInsert(config: Config, caller: Caller, values: VersionValues, origin: Origin): Promise<Statement> {
  const columns: Columns = { ...values, created_by: caller.actor.id, on_behalf_of: onBehalfOf(caller) };
  if (await recordsProvenance(config.store)) {
    columns.surface = caller.surface;
    columns.provenance = origin.provenance ? JSON.stringify(origin.provenance) : null;
  }
  if (origin.restoredFrom !== undefined && (await config.store.hasColumn("versions", "restored_from"))) columns.restored_from = origin.restoredFrom;
  if (origin.forkedFrom !== undefined && (await templatesEnabled(config))) columns.forked_from = origin.forkedFrom;
  return insertStatement("versions", columns);
}

/** Public pages may hold no secrets, with no override; private and org ones are published with a warning. */
function refuseSecrets(findings: SecretFinding[]): void {
  if (findings.length > 0) {
    throw badRequest(
      `This looks like it holds secrets, so it cannot be public: ${describeFindings(findings)}. Remove them and rotate any that are real, or keep the artifact private or org`
    );
  }
}

async function readScannedBytes(config: Config, prefix: string, file: FileEntry): Promise<Uint8Array> {
  const range = file.bytes > MAX_SCAN_BYTES ? { offset: 0, length: MAX_SCAN_BYTES } : undefined;
  const object = await config.blobs.get(`${prefix}/${file.path}`, range);
  if (!object) throw new Error(`blob ${prefix}/${file.path} is in the manifest but not in storage`);
  return new Uint8Array(await object.arrayBuffer());
}

/** Every version opens once an artifact is public, so turning one public scans them all, newest first. */
async function refuseSecretsInHistory(config: Config, artifactID: string): Promise<void> {
  const results = await config.store.query<{ version: number; blob_prefix: string; files: string }>(
    "SELECT version, blob_prefix, files FROM versions WHERE artifact_id = ? ORDER BY version DESC",
    [artifactID]
  );
  for (const row of results) {
    const entries = (JSON.parse(row.files) as FileEntry[]).filter((file) => isScannable(file.content_type));
    const files = await Promise.all(
      entries.map(async (file) => ({ path: file.path, contentType: file.content_type, bytes: await readScannedBytes(config, row.blob_prefix, file) }))
    );
    const findings = scanForSecrets(files);
    if (findings.length > 0) {
      throw badRequest(
        `Version ${row.version} looks like it holds secrets, and every version opens once an artifact is public: ${describeFindings(findings)}. Rotate any that are real; to share it publicly, publish it as a new artifact without them`
      );
    }
  }
}

export type PublishResult = ArtifactSummary & { warnings: SecretFinding[]; pending_review?: PendingReview };

/** A publish whose version waits for review: the artifact as it is still, or for a new one the id it gets once approved, and the request. */
export type HeldPublish = Partial<ArtifactSummary> & { id: string; warnings: SecretFinding[]; pending_review: PendingReview };

/** Whether nothing was published: the version itself waits, not only a widening of the page's visibility. */
export const isHeld = (result: PublishResult | HeldPublish): result is HeldPublish => result.pending_review?.change === "publish";

/** An artifact not made yet, as authorize sees it: `ownerID`'s, in the folders of `chain`. */
export function newArtifactResource(ownerID: string, id: string, organizationID: string | null, chain: ChainLink[], visibility: Visibility): ArtifactResource {
  return { type: "artifact", id, owner_id: ownerID, visibility, organization_id: organizationID, chain, public_mode: "id" };
}

/** The page a held change is about, and where it is filed. */
type HeldPage = { id: string; organizationID: string | null; projectID: string | null; title: string };

const pageHold = (page: HeldPage, change: Omit<HeldChange, "resource" | "organizationID" | "projectID" | "title">): HeldChange => ({
  resource: { type: "artifact", id: page.id },
  organizationID: page.organizationID,
  projectID: page.projectID,
  title: page.title,
  ...change
});

/** Making `base`, a version published as the page was, `visibility`, which publishing it left to a person. */
const widenHold = (page: HeldPage, base: Base, visibility: Visibility, reasons: ReviewReason[]): HeldChange =>
  pageHold(page, { change: "visibility", version: base.version, visibility, base, replay: { call: "settings", patch: { visibility } }, upload: null, reasons });

/** Holds a change back for review in a write of its own, and removes the files of the requests it supersedes. */
export async function hold(config: Config, caller: Caller, held: HeldChange, now: string): Promise<PendingReview> {
  const { statements, pending, uploads } = await holdStatements(config, caller, held, now);
  const written = await config.store.batch(statements);
  // WHY: a request approved since it was read keeps its files, which its version now serves.
  await Promise.all(uploads.filter(({ at }) => written[at].changes > 0).map(({ prefix }) => deleteBlobs(config, prefix)));
  return pending;
}

/**
 * Refuses a publish `caller` may not make where `input` points, as publishArtifact would before it reads a file: for
 * work that has to happen before the files exist, such as an import fetching them, so a refused caller costs none.
 */
export async function assertMayPublish(config: Config, caller: Caller, input: Pick<PublishInput, "artifactID" | "projectID" | "expectedVersion">): Promise<void> {
  if (!input.artifactID) {
    await authorizeNewArtifact(config, caller, input.projectID, new Date().toISOString());
    return;
  }
  const { artifact } = await authorizeArtifact(config, caller, "publish", input.artifactID);
  if (input.projectID !== undefined && input.projectID !== artifact.project_id) throw badRequest("project_id files a new artifact; move this one with move_artifact");
  if (artifact.entry_format) throw badRequest(USE_ENTRY_TOOLS);
  assertExpectedVersion(artifact, input.expectedVersion);
}

/**
 * Creates an artifact, or with `artifactID` publishes its next version at the same URL. A publish that a key or a
 * folder asks a person to review waits as a review request instead, whole or for making the page more visible;
 * `approval` is that request approved, which this publishes as asked.
 */
export async function publishArtifact(config: Config, caller: Caller, input: PublishInput, approval?: Approval): Promise<PublishResult | HeldPublish> {
  const now = new Date().toISOString();
  const found = input.artifactID ? await authorizeArtifact(config, caller, "publish", input.artifactID) : null;
  const existing = found?.artifact ?? null;
  if (existing && input.projectID !== undefined && input.projectID !== existing.project_id) {
    throw badRequest("project_id files a new artifact; move this one with move_artifact");
  }
  if (existing?.entry_format && input.entry === undefined) throw badRequest(USE_ENTRY_TOOLS);
  const placement = found ? await placeExisting(config, caller, found, now) : await authorizeNewArtifact(config, caller, input.projectID, now);
  const { organizationID, filing, reader } = placement;
  const files = input.stored ? [] : decodeFiles(config, input.files);
  const title = boundedText(input.title, "title", MAX_TITLE);
  const description = boundedText(input.description, "description", MAX_DESCRIPTION);
  const message = boundedText(input.message, "message", MAX_MESSAGE) ?? "";
  if (!existing && !title) throw badRequest("A new artifact needs a title");
  if (existing) {
    assertExpectedVersion(existing, input.expectedVersion);
    // Who can see it is an admin's to change, even alongside a new version.
    if (input.visibility !== undefined && input.visibility !== existing.visibility) await authorize(config, caller, "visibility", artifactResource(existing));
  }

  const visibility = input.visibility ?? existing?.visibility ?? "private";
  await assertVisibilityCap(config, caller, visibility, existing?.id ?? null);
  if (existing) await assertRefile(config, caller, existing, organizationID, filing);
  assertVisibilityFor(caller, organizationID, visibility, !existing || existing.owner_id === caller.principal.id);
  const warnings = input.stored?.warnings ?? scanForSecrets(files);
  if (visibility === "public") {
    refuseSecrets(warnings);
    if (existing && existing.visibility !== "public") await refuseSecretsInHistory(config, existing.id);
  }
  const bytes = input.stored ? input.stored.files.reduce((sum, file) => sum + file.bytes, 0) : files.reduce((sum, file) => sum + file.bytes.length, 0);
  const quotaCharges = await assertWithinQuotas(config, caller, { organizationID, bytes, newArtifacts: existing ? 0 : 1, releasing: approval?.requestID });

  const id = existing?.id ?? input.newID ?? randomID("art");
  const resource = existing ? artifactResource(existing) : newArtifactResource(caller.principal.id, id, organizationID, placement.chain, visibility);
  const version = (existing?.current_version ?? 0) + 1;
  const prefix = input.stored?.prefix ?? `artifacts/${id}/${randomID("up")}`;
  const uploads = input.stored?.files ?? storeFiles(config, prefix, files);
  const [review, manifest] = await Promise.all([
    approval ? null : publishReview(config, caller, { current: existing?.visibility ?? null, visibility, chain: placement.chain, resource }),
    uploads
  ]).catch(async (error: unknown) => {
    // WHY: a review that fails first leaves uploads still writing, so the cleanup waits for them rather than miss one.
    await Promise.allSettled([uploads]);
    if (!input.stored) await deleteBlobs(config, prefix);
    throw error;
  });
  if (review && input.claim) {
    if (!input.stored) await deleteBlobs(config, prefix);
    throw input.claim.cannotWait;
  }
  // A version whose widening waits goes out as the page is now, a new one private.
  const published = review?.waits === "widen" ? (existing?.visibility ?? "private") : visibility;
  const next = {
    title: title || existing?.title || "",
    description: description ?? existing?.description ?? "",
    visibility: published,
    organizationID
  };
  const page: HeldPage = { id, organizationID, projectID: filing.projectID ?? existing?.project_id ?? null, title: next.title };

  if (review?.waits === "content") {
    // The visibility it was reviewed at, not whatever the page has when it is approved.
    const asked = {
      artifactID: input.artifactID,
      projectID: input.projectID,
      title: input.title,
      description: input.description,
      message: input.message,
      visibility,
      provenance: input.provenance,
      event: input.event,
      entry: input.entry,
      ...(existing ? { expectedVersion: existing.current_version } : { newID: id })
    };
    let pending: PendingReview;
    try {
      pending = await hold(
        config,
        caller,
        pageHold(page, {
          change: "publish",
          version,
          visibility,
          base: existing && { version: existing.current_version, visibility: existing.visibility },
          replay: { call: "publish", input: asked, warnings },
          upload: { prefix, files: manifest, owned: true },
          reasons: review.reasons
        }),
        now
      );
    } catch (error) {
      await deleteBlobs(config, prefix);
      throw error;
    }
    return { ...(existing ? await summarizeOne(config, existing, reader) : { id }), warnings, pending_review: pending };
  }

  const decoded = new Map(files.map((file) => [file.path, file.bytes]));
  const [link, widening, statements, textWrites] = await Promise.all([
    linkForPublic(config, caller, id, existing, published, now),
    review?.waits === "widen" ? holdStatements(config, caller, widenHold(page, { version, visibility: published }, visibility, review.reasons), now) : null,
    versionWrites(config, caller, { existing, id, version, prefix, manifest, message, next, filing, origin: { provenance: input.provenance }, warnings }, now),
    indexWrites(config.store, id, version, next.title, () =>
      input.stored ? storedVersionText(config.blobs, prefix, manifest) : versionText(manifest, async (path) => decoded.get(path) ?? null)
    )
  ]);
  const entry = input.entry && !existing ? [entryRow(id, input.entry)] : [];
  try {
    await config.store.batch([
      ...(approval?.statements ?? []),
      ...(input.claim?.before ?? []),
      ...statements,
      ...entry,
      ...versionEvent(caller, id, version, input.event, now),
      ...textWrites,
      ...link,
      ...quotaCharges,
      ...(widening?.statements ?? []),
      ...(input.claim?.after ?? [])
    ]);
  } catch (error) {
    // The files a review request holds stay its own until it is decided.
    if (!input.stored) await deleteBlobs(config, prefix);
    throw raceLostOr(config.store, error);
  }
  const written = await getLiveArtifact(config, id, caller.principal.id);
  if (!written) throw new Error(`artifact ${id} missing right after publish`);
  return { ...(await summarizeOne(config, written, reader)), warnings, ...(widening ? { pending_review: widening.pending } : {}) };
}

/** Writes decoded files under `prefix`, and the manifest that names them. */
export async function storeFiles(config: Config, prefix: string, files: DecodedFile[]): Promise<FileEntry[]> {
  // WHY: every write settles first, so a failure leaves nothing still writing for the cleanup to miss.
  const stored = await Promise.allSettled(
    files.map(async (file): Promise<FileEntry> => {
      await config.blobs.put(`${prefix}/${file.path}`, file.bytes, file.contentType).catch((error: unknown) => {
        throw sizeRefusal(file, error);
      });
      return { path: file.path, content_type: file.contentType, bytes: file.bytes.length, sha256: await sha256Hex(file.bytes) };
    })
  );
  return stored.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

/**
 * A store's refusal of `file` for its size, as a 413 naming it and the most the store takes when it says; any other
 * error as it is. EntityTooLarge is a 413 from Supabase Storage and a 400 from AWS; a proxy may send its own 413.
 */
function sizeRefusal(file: DecodedFile, error: unknown): unknown {
  if (!(error instanceof S3Error) || (error.status !== 413 && error.code !== "EntityTooLarge")) return error;
  const most = error.maxBytes === null ? "" : `, which takes at most ${formatBytes(error.maxBytes)} a file`;
  return tooLarge(`"${file.path}" is ${formatBytes(file.bytes.length)}, too large for this instance's file storage${most}`);
}

/** A version whose files are already stored under `prefix`, about to be written. */
type NewVersion = {
  /** The artifact as it was, or null for a new one. */
  existing: ArtifactRow | null;
  id: string;
  version: number;
  prefix: string;
  manifest: FileEntry[];
  message: string;
  next: { title: string; description: string; visibility: Visibility; organizationID: string | null };
  filing: Filing;
  origin: Origin;
  warnings: SecretFinding[];
};

/** The writes that publish `written`: its artifact's row, the version and their events, for one batch. */
async function versionWrites(config: Config, caller: Caller, written: NewVersion, now: string): Promise<Statement[]> {
  const { existing, id, version, next, filing, origin } = written;
  const settings = { title: next.title, description: next.description, visibility: next.visibility, organization_id: next.organizationID };
  const artifactWrite = existing
    ? updateStatement(
        "artifacts",
        { current_version: version, ...settings, updated_by: caller.actor.id, updated_at: now, ...projectColumn(filing) },
        "id = ? AND current_version = ?",
        id,
        existing.current_version
      )
    : insertStatement("artifacts", {
        id,
        ...settings,
        owner_id: caller.principal.id,
        current_version: 1,
        created_by: caller.actor.id,
        created_at: now,
        updated_by: caller.actor.id,
        updated_at: now,
        ...projectColumn(filing)
      });
  const versionWrite = await versionInsert(
    config,
    caller,
    {
      artifact_id: id,
      version,
      title: next.title,
      blob_prefix: written.prefix,
      files: JSON.stringify(written.manifest),
      bytes: written.manifest.reduce((sum, file) => sum + file.bytes, 0),
      message: written.message,
      created_at: now
    },
    origin
  );
  // WHY: the artifact row references the version only by number, so for a new artifact it goes first;
  // for an update the version insert goes first so a racing publisher fails on its primary key.
  const statements = existing ? [versionWrite, artifactWrite] : [artifactWrite, versionWrite];
  const subscription = existing ? [] : await subscribePublisher(config, caller, next.organizationID, id, now);
  return [
    ...filing.statements,
    ...statements,
    eventStatement(
      caller,
      existing ? "artifact.publish" : "artifact.create",
      id,
      {
        version,
        visibility: next.visibility,
        organization_id: next.organizationID,
        ...(existing && existing.organization_id !== next.organizationID ? { from_organization_id: existing.organization_id } : {}),
        ...projectColumn(filing),
        ...(origin.forkedFrom ? { forked_from: origin.forkedFrom } : {}),
        ...(origin.provenance ? { provenance: origin.provenance } : {})
      },
      now
    ),
    ...(written.warnings.length > 0 ? [eventStatement(caller, "artifact.secret_warning", id, { version, findings: written.warnings }, now)] : []),
    ...subscription
  ];
}

/** `newID` is the id the copy gets: the one its review request set aside. */
export type ForkInput = { version?: number; projectID?: string; title?: string; visibility?: Visibility; provenance?: Provenance; newID?: string };

/**
 * Copies one version of an artifact the caller can open into a new artifact the caller owns, at a new
 * link, filed where publishing would file it. The copy starts private unless `visibility` says
 * otherwise and keeps the source's title unless given one; its first version records which version
 * it copied.
 */
export async function forkArtifact(config: Config, caller: Caller, id: string, input: ForkInput, approval?: Approval): Promise<PublishResult | HeldPublish> {
  const now = new Date().toISOString();
  const [reading, placing] = await Promise.allSettled([
    artifactVersion(config, caller, id, input.version),
    authorizeNewArtifact(config, caller, input.projectID, now, "fork")
  ]);
  if (reading.status === "rejected") throw reading.reason;
  if (placing.status === "rejected") throw placing.reason;
  const source = reading.value;
  const { organizationID, filing, reader } = placing.value;
  const title = boundedText(input.title, "title", MAX_TITLE) || undefined;
  const visibility = input.visibility ?? "private";
  await assertVisibilityCap(config, caller, visibility, null);
  assertVisibilityFor(caller, organizationID, visibility, true);
  if (source.files.length > config.limits.files) throw tooManyFiles(config.limits);
  if (source.version.bytes > config.limits.bytes) throw tooManyBytes(config.limits);
  const quotaCharges = await assertWithinQuotas(config, caller, { organizationID, bytes: source.version.bytes, newArtifacts: 1 });
  const copyID = input.newID ?? randomID("art");
  const review = approval
    ? null
    : await publishReview(config, caller, { current: null, visibility, chain: placing.value.chain, resource: newArtifactResource(caller.principal.id, copyID, organizationID, placing.value.chain, visibility) });
  const page: HeldPage = { id: copyID, organizationID, projectID: filing.projectID ?? null, title: title ?? source.artifact.title };
  if (review?.waits === "content") {
    // The source's files stand in for the copy's until it is approved, which copies them then.
    const replay: Replay = { call: "fork", source: id, input: { ...input, version: source.version.version, newID: copyID, visibility } };
    const upload = { prefix: source.blobPrefix, files: source.files, owned: false };
    const pending = await hold(config, caller, pageHold(page, { change: "publish", version: 1, visibility, base: null, replay, upload, reasons: review.reasons }), now);
    return { id: copyID, warnings: [], pending_review: pending };
  }
  const widens = review?.waits === "widen";
  const [forks, widening] = await Promise.all([
    prepareForks(config, caller, [source], { organizationID, filing, visibility: widens ? "private" : visibility, asked: visibility, provenance: input.provenance, title, id: copyID }, now),
    widens ? holdStatements(config, caller, widenHold(page, { version: 1, visibility: "private" }, visibility, review.reasons), now) : null
  ]);
  try {
    await config.store.batch([...(approval?.statements ?? []), ...forks[0].statements, ...quotaCharges, ...(widening?.statements ?? [])]);
  } catch (error) {
    await discardForks(config, forks);
    throw error;
  }
  const copy = await getLiveArtifact(config, forks[0].id, caller.principal.id);
  if (!copy) throw new Error(`artifact ${forks[0].id} missing right after fork`);
  return { ...(await summarizeOne(config, copy, reader)), warnings: forks[0].findings, ...(widening ? { pending_review: widening.pending } : {}) };
}

/**
 * Where forks go and how they start; `title` names a single copy, which otherwise keeps its source's, and `id` is its
 * id. `asked` is the visibility asked for when a copy starts less visible while that waits for review.
 */
export type ForkPlacement = { organizationID: string | null; filing: Filing; visibility: Visibility; asked?: Visibility; provenance?: Provenance; title?: string; id?: string };

/** One version's files copied under a new artifact's prefix, and the writes that make that artifact. */
export type Fork = { id: string; prefix: string; findings: SecretFinding[]; statements: Statement[] };

/** Removes what forks copied, for a batch that did not write them. */
export async function discardForks(config: Config, forks: Pick<Fork, "prefix">[]): Promise<void> {
  await Promise.all(forks.map((fork) => deleteBlobs(config, fork.prefix)));
}

/**
 * Copies each source's files into a new artifact of the caller's and returns, for one batch, the
 * writes that make each one and record the fork on its source. What it copied is removed again if
 * it fails, and the caller discards it if the batch does. A public copy may hold no secrets.
 */
export async function prepareForks(config: Config, caller: Caller, sources: ArtifactDetail[], placement: ForkPlacement, now: string): Promise<Fork[]> {
  const copies = sources.map((source) => {
    const id = (sources.length === 1 && placement.id) || randomID("art");
    return { source, id, prefix: `artifacts/${id}/${randomID("up")}` };
  });
  try {
    const copied = await copyFiles(config, copies);
    if ((placement.asked ?? placement.visibility) === "public") for (const { findings } of copied) refuseSecrets(findings);
    return await Promise.all(
      copies.map(async ({ source, id, prefix }, index) => {
        const { manifest, findings } = copied[index];
        const forkedFrom = `${source.artifact.id}@${source.version.version}`;
        const next = {
          title: placement.title ?? source.artifact.title,
          description: source.artifact.description,
          visibility: placement.visibility,
          organizationID: placement.organizationID
        };
        const statements = await versionWrites(
          config,
          caller,
          { existing: null, id, version: 1, prefix, manifest, message: "", next, filing: placement.filing, origin: { provenance: placement.provenance, forkedFrom }, warnings: findings },
          now
        );
        const [link, textWrites] = await Promise.all([
          linkForPublic(config, caller, id, null, placement.visibility, now),
          indexWrites(config.store, id, 1, next.title, () => storedVersionText(config.blobs, prefix, manifest))
        ]);
        return {
          id,
          prefix,
          findings,
          statements: [...statements, ...textWrites, eventStatement(caller, "artifact.fork", source.artifact.id, { version: source.version.version, to: id }, now), ...link]
        };
      })
    );
  } catch (error) {
    await discardForks(config, copies);
    throw error;
  }
}

/** How many files forks copy at a time, so they never hold more than a few of them in memory. */
const COPYING_AT_ONCE = 8;

/**
 * Copies every source's files under its copy's prefix, a few files at a time across all of them,
 * reading and writing each once. A copy's manifest is its source's, with a digest for any file that
 * had none, and the secret scan reads each file from that same read.
 */
async function copyFiles(
  config: Config,
  copies: { source: ArtifactDetail; prefix: string }[]
): Promise<{ manifest: FileEntry[]; findings: SecretFinding[] }[]> {
  const manifests: FileEntry[][] = copies.map(() => []);
  const findings: SecretFinding[][][] = copies.map(() => []);
  const files = copies.flatMap((copy, at) => copy.source.files.map((file, index) => ({ copy, at, index, file })));
  for (let start = 0; start < files.length; start += COPYING_AT_ONCE) {
    // WHY: every copy in flight settles first, so a failure leaves nothing still writing for the cleanup to miss.
    const copied = await Promise.allSettled(
      files.slice(start, start + COPYING_AT_ONCE).map(async ({ copy, at, index, file }) => {
        const bytes = await readFileBytes(config, copy.source, file.path);
        await config.blobs.put(`${copy.prefix}/${file.path}`, bytes, file.content_type);
        manifests[at][index] = { ...file, sha256: file.sha256 ?? (await sha256Hex(bytes)) };
        findings[at][index] = scanForSecrets([{ path: file.path, contentType: file.content_type, bytes }]);
      })
    );
    const failed = copied.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  }
  return copies.map((_, at) => ({ manifest: manifests[at], findings: findings[at].flat().slice(0, MAX_FINDINGS) }));
}

export type RestoreInput = { version: number; message?: string; expectedVersion?: number; provenance?: Provenance; event?: VersionEvent };

/**
 * Publishes an earlier version again as the next one. Versions are immutable and all live under the
 * artifact's own prefix, so the new version points at the old one's files and no bytes are copied.
 * Only the current version changes: title, description, visibility and organization stay as they are.
 */
export async function restoreVersion(config: Config, caller: Caller, id: string, input: RestoreInput, approval?: Approval): Promise<ArtifactSummary & { pending_review?: PendingReview }> {
  const { artifact, reader } = await authorizeArtifact(config, caller, "restore", id);
  await assertVisibilityCap(config, caller, artifact.visibility, id);
  if (input.expectedVersion === undefined && artifact.entry_format) throw badRequest(PIN_REQUIRED);
  const message = boundedText(input.message, "message", MAX_MESSAGE) || `Restored v${input.version}`;
  assertExpectedVersion(artifact, input.expectedVersion);
  const [current, restored] = await Promise.all([versionDetail(config, reader, artifact), versionDetail(config, reader, artifact, input.version)]);
  if (restored.blobPrefix === current.blobPrefix) {
    throw badRequest(
      input.version === artifact.current_version
        ? `Version ${input.version} is already the current version`
        : `Version ${artifact.current_version} already serves the files of version ${input.version}`
    );
  }
  const now = new Date().toISOString();
  const version = artifact.current_version + 1;
  const resource = artifactResource(artifact);
  const review = approval ? null : await publishReview(config, caller, { current: artifact.visibility, visibility: artifact.visibility, chain: resource.chain, resource });
  if (review) {
    const page: HeldPage = { id, organizationID: artifact.organization_id, projectID: artifact.project_id ?? null, title: artifact.title };
    const replay: Replay = { call: "restore", input: { ...input, message, expectedVersion: artifact.current_version } };
    const upload = { prefix: restored.blobPrefix, files: restored.files, owned: false };
    const base = { version: artifact.current_version, visibility: artifact.visibility };
    const pending = await hold(config, caller, pageHold(page, { change: "publish", version, visibility: artifact.visibility, base, replay, upload, reasons: review.reasons }), now);
    return { ...(await summarizeOne(config, artifact, reader)), pending_review: pending };
  }
  const [versionWrite, textWrites] = await Promise.all([
    versionInsert(
      config,
      caller,
      {
        artifact_id: id,
        version,
        title: artifact.title,
        blob_prefix: restored.blobPrefix,
        files: JSON.stringify(restored.files),
        bytes: restored.version.bytes,
        message,
        created_at: now
      },
      { provenance: input.provenance, restoredFrom: input.version }
    ),
    indexWrites(config.store, id, version, artifact.title, () => storedVersionText(config.blobs, restored.blobPrefix, restored.files))
  ]);
  // WHY: unlike a publish, a lost race leaves nothing to clean up: the files belong to the restored version.
  try {
    await config.store.batch([
      ...(approval?.statements ?? []),
      versionWrite,
      statement("UPDATE artifacts SET current_version = ?, updated_by = ?, updated_at = ? WHERE id = ? AND current_version = ?", [
        version,
        caller.actor.id,
        now,
        id,
        artifact.current_version
      ]),
      ...textWrites,
      eventStatement(caller,
        "artifact.restore",
        id,
        { version, restored_from: input.version, ...(input.provenance ? { provenance: input.provenance } : {}) },
        now
      ),
      ...versionEvent(caller, id, version, input.event, now)
    ]);
  } catch (error) {
    throw raceLostOr(config.store, error);
  }
  const updated = await getLiveArtifact(config, id, caller.principal.id);
  if (!updated) throw new Error(`artifact ${id} missing right after restore`);
  return summarizeOne(config, updated, reader);
}

/**
 * commentsMode null clears the artifact's own setting, so it takes its project's again. state null turns saved
 * state off; a rule it leaves out stays as it is, or is editors when saved state was off.
 * embedSites null turns embedding off; ["*"] is any site.
 */
export type SettingsPatch = {
  title?: string;
  description?: string;
  visibility?: Visibility;
  isTemplate?: boolean;
  commentsMode?: CommentsMode | null;
  embedSites?: string[] | null;
  state?: Partial<StateRules> | null;
};

/**
 * Its title and description are an editor's to change, and editing them is publishing, which
 * MEMBERS_PUBLISH can take away; who can see it, who can comment, who reads and saves its data, whether
 * it is a template, and where it is embedded, are an admin's.
 */
const SETTING_ACTIONS: Record<keyof SettingsPatch, Action> = {
  title: "edit",
  description: "edit",
  visibility: "visibility",
  isTemplate: "template",
  commentsMode: "moderate",
  embedSites: "embed",
  state: "state_rules"
};

/** A change that makes a page more visible where a key or a folder asks for review waits whole as a review request; `approval` makes it. */
export async function updateSettings(
  config: Config,
  caller: Caller,
  id: string,
  patch: SettingsPatch,
  approval?: Approval
): Promise<ArtifactSummary & { pending_review?: PendingReview }> {
  if (patch.isTemplate !== undefined) await assertTemplatesEnabled(config);
  if (patch.commentsMode !== undefined && !(await config.store.hasColumn("artifacts", "comments_mode"))) {
    throw notEnabled(COMMENTS_NOT_ENABLED);
  }
  if (patch.embedSites !== undefined) await assertEmbedsEnabled(config);
  if (patch.state !== undefined && !(await config.store.hasColumn("artifacts", "state_read"))) throw notEnabled(STATE_NOT_ENABLED);
  // Before migration 0036 there is no column to write, and every page's localStorage is its viewers' own.
  const localStorageColumn = patch.state !== undefined && (await config.store.hasColumn("artifacts", "state_local_storage"));
  if (patch.state?.local_storage === "shared" && !localStorageColumn) throw notEnabled(LOCAL_STORAGE_NOT_ENABLED);
  const [first, ...more] = actionsFor(patch, SETTING_ACTIONS, "edit");
  const { artifact, reader } = await authorizeArtifact(config, caller, first, id);
  for (const action of more) await authorize(config, caller, action, artifactResource(artifact));
  const title = boundedText(patch.title, "title", MAX_TITLE);
  if (title === "") throw badRequest("title cannot be empty");
  const description = boundedText(patch.description, "description", MAX_DESCRIPTION);
  const state = patch.state && {
    read: patch.state.read ?? artifact.state_read ?? "editors",
    write: patch.state.write ?? artifact.state_write ?? "editors",
    local_storage: patch.state.local_storage ?? (artifact.state_read ? artifact.state_local_storage : null) ?? "private"
  };
  const next = {
    title: title ?? artifact.title,
    description: description ?? artifact.description,
    visibility: patch.visibility ?? artifact.visibility,
    // Before migration 0019 there is no column to compare or write, and nothing asks for it.
    ...(patch.isTemplate === undefined ? {} : { is_template: Number(patch.isTemplate) }),
    ...(patch.commentsMode === undefined ? {} : { comments_mode: patch.commentsMode }),
    ...(state === undefined ? {} : { state_read: state?.read ?? null, state_write: state?.write ?? null }),
    ...(localStorageColumn ? { state_local_storage: state?.local_storage === "shared" ? "shared" : null } : {})
  };
  const embed = patch.embedSites === undefined ? null : embedChange(artifact, patch.embedSites);
  if (embed?.widens && next.visibility !== "public") throw badRequest("Only a public page can be embedded: make it public first");
  // Lowering who can see a page, or where it is embedded, is always allowed: it shows no more than it did. A call that
  // changes anything else as well is capped like any other change at the visibility it leaves.
  const narrowsOnly =
    patch.title === undefined && patch.description === undefined && patch.isTemplate === undefined && patch.commentsMode === undefined && patch.state === undefined && !embed?.widens;
  const lowering = narrowsOnly && (OPENNESS[next.visibility] < OPENNESS[artifact.visibility] || (next.visibility === artifact.visibility && embed !== null));
  if (!lowering) await assertVisibilityCap(config, caller, next.visibility, id);
  const changed: Record<string, unknown> = Object.fromEntries(
    Object.entries(next).filter(([field, value]) => (artifact[field as keyof typeof next] ?? null) !== value)
  );
  // A visibility change records the organization it now opens to.
  const organizationID = "visibility" in changed ? recordedOrganization(caller, artifact) : artifact.organization_id;
  assertVisibilityFor(caller, organizationID, next.visibility, artifact.owner_id === caller.principal.id);
  // A rule of org with no organization would let nobody in, so it is refused whether it is set now or kept.
  const rules = state === undefined ? stateRulesOf(artifact) : state;
  if (rules && organizationID === null && (rules.read === "org" || rules.write === "org")) {
    throw badRequest("Without a team, this artifact's saved state takes editors or viewers, not org");
  }
  if (next.visibility === "public" && artifact.visibility !== "public") await refuseSecretsInHistory(config, id);
  const now = new Date().toISOString();
  if ("visibility" in changed) changed.organization_id = organizationID;
  if (organizationID !== artifact.organization_id) changed.from_organization_id = artifact.organization_id;
  const filing = await fileArtifact(config, organizationID, artifact, now);
  await assertRefile(config, caller, artifact, organizationID, filing);
  if (filing.projectID !== undefined && filing.projectID !== artifact.project_id) changed.project_id = filing.projectID;
  const reasons = approval
    ? []
    : await widenReview(config, caller, { from: artifact.visibility, to: next.visibility, chain: filedChain(artifact, filing), resource: artifactResource(artifact) });
  if (reasons.length > 0) {
    const page: HeldPage = { id, organizationID, projectID: filing.projectID ?? artifact.project_id ?? null, title: artifact.title };
    const replay: Replay = { call: "settings", patch };
    const base = { version: artifact.current_version, visibility: artifact.visibility };
    const pending = await hold(config, caller, pageHold(page, { change: "visibility", version: artifact.current_version, visibility: next.visibility, base, replay, upload: null, reasons }), now);
    return { ...(await summarizeOne(config, artifact, reader)), pending_review: pending };
  }
  if (Object.keys(changed).length > 0 || embed) {
    const { is_template: template, ...settings } = changed;
    const link = await linkForPublic(config, caller, id, artifact, next.visibility, now);
    await writeLinks(config, [
      ...(approval?.statements ?? []),
      ...filing.statements,
      updateStatement(
        "artifacts",
        {
          ...next,
          organization_id: organizationID,
          updated_by: caller.actor.id,
          updated_at: now,
          ...projectColumn(filing),
          ...(embed ? { embed_sites: embed.sites && JSON.stringify(embed.sites) } : {})
        },
        "id = ?",
        id
      ),
      ...("title" in changed ? await retitleWrites(config.store, id, next.title) : []),
      ...(Object.keys(settings).length > 0 ? [eventStatement(caller, "artifact.settings", id, settings, now)] : []),
      ...(template === undefined ? [] : [eventStatement(caller, "template.set", id, { resource_type: "artifact", template: template === 1 }, now)]),
      ...(embed ? [eventStatement(caller, embed.previous === null ? "embed.enable" : embed.sites === null ? "embed.disable" : "embed.update", id, { sites: embed.sites, previous: embed.previous }, now)] : []),
      ...link
    ]);
  } else if (approval) {
    await config.store.batch(approval.statements);
  }
  const updated = await getLiveArtifact(config, id, caller.principal.id);
  if (!updated) throw new Error(`artifact ${id} missing right after update`);
  return summarizeOne(config, updated, reader);
}

const DAY_MS = 86_400_000;

/** The trash needs migration 0005's columns. Before them a delete keeps the files and records its purge date only in its event. */
export function recordsTrash(store: Store): Promise<boolean> {
  return store.hasColumn("artifacts", "purged_at");
}

/**
 * An admin of the artifact files it in a project of the organization it lives in, one they may
 * add to. Its link and visibility stay.
 */
export async function moveArtifact(config: Config, caller: Caller, id: string, projectID: string): Promise<ArtifactSummary> {
  const [moving, target] = await Promise.allSettled([
    authorizeArtifact(config, caller, "move", id),
    authorizeProject(config, caller, "file", projectID, () => ({ doing: "Moving an artifact into this project" }))
  ]);
  if (moving.status === "rejected") throw moving.reason;
  if (target.status === "rejected") throw target.reason;
  const { artifact, reader } = moving.value;
  if (artifact.organization_id === null) throw badRequest("This artifact has no team, so it is not filed in a project");
  const project = assertInOrganization(target.value.project, artifact.organization_id);
  if (project.id !== artifact.project_id) {
    const lost = await reviewLost(config, caller, artifactResource(artifact), readChain(artifact), project.chain);
    if (lost.length > 0) await refuse(config, caller, "artifact.move", leavingReview(lost), { to: project.id }, id);
    const now = new Date().toISOString();
    // WHY: a project deleted since it was read takes nothing in, and then nothing is logged.
    const [moved] = await config.store.batch([
      statement("UPDATE artifacts SET project_id = ? WHERE id = ? AND EXISTS (SELECT 1 FROM projects WHERE id = ? AND deleted_at IS NULL)", [
        project.id,
        id,
        project.id
      ]),
      eventStatement(caller, "artifact.move", id, { from: artifact.project_id ?? null, to: project.id }, now, artifactIn(id, { where: "project_id = ?", values: [project.id] }))
    ]);
    if (moved.changes === 0) throw notFound("project");
  }
  const moved = await getLiveArtifact(config, id, caller.principal.id);
  if (!moved) throw new Error(`artifact ${id} missing right after move`);
  return summarizeOne(config, moved, reader);
}

/** Stars an artifact for the caller, or unstars it, which also works on one in the trash or taken down. */
export async function favoriteArtifact(config: Config, caller: Caller, id: string, favorite: boolean): Promise<FavoriteState> {
  await assertFavoritesEnabled(config);
  await authorizeArtifact(config, caller, "favorite", id, { trashed: !favorite });
  return writeFavorite(config, caller, "artifact", id, favorite);
}

async function assertTrashEnabled(config: Config): Promise<void> {
  if (!(await recordsTrash(config.store))) {
    throw notEnabled("The trash is not enabled yet: this server's database is waiting for migration 0005_trash.sql");
  }
}

export type TrashState = { purge_after: string | null; purged_at: string | null };

function trashState(artifact: ArtifactRow): TrashState {
  return { purge_after: artifact.purge_after ?? null, purged_at: artifact.purged_at?.startsWith("claiming:") ? null : artifact.purged_at ?? null };
}

/** The trash window of an artifact's organization: its trash_days setting, which migration 0011 keeps, or else TRASH_DAYS. */
async function trashDaysOf(config: Config, organizationID: string | null): Promise<number> {
  if (organizationID === null || !(await recordsMembers(config.store))) return config.trashDays;
  const row = await config.store.first<{ settings: string }>("SELECT settings FROM organizations WHERE id = ?", [organizationID]);
  // WHY: parsed here, since SQLite's json_extract reads true as 1 and would make it a day.
  const days = row ? (JSON.parse(row.settings) as { trash_days?: unknown }).trash_days : undefined;
  return typeof days === "number" ? (trashDaysFrom(days) ?? config.trashDays) : config.trashDays;
}

/**
 * Moves an artifact to the trash: it answers 410 at once, and its files stay until the purge job
 * removes them after purge_after. Only its admins delete, the instance's admins no more than anyone;
 * deleting again changes nothing.
 */
export async function deleteArtifact(config: Config, caller: Caller, id: string): Promise<TrashState> {
  const { artifact } = await authorizeArtifact(config, caller, "delete", id, { trashed: true });
  if (artifact.deleted_at !== null) return trashState(artifact);
  const now = new Date();
  const at = now.toISOString();
  const purgeAfter = new Date(now.getTime() + (await trashDaysOf(config, artifact.organization_id)) * DAY_MS).toISOString();
  const live: Condition = { where: "deleted_at IS NULL", values: [] };
  const trash = (await recordsTrash(config.store))
    ? statement(`UPDATE artifacts SET deleted_at = ?, purge_after = ?, updated_by = ?, updated_at = ? WHERE id = ? AND ${live.where}`, [
        at,
        purgeAfter,
        caller.actor.id,
        at,
        id
      ])
    : statement(`UPDATE artifacts SET deleted_at = ?, updated_by = ?, updated_at = ? WHERE id = ? AND ${live.where}`, [at, caller.actor.id, at, id]);
  // WHY: before migration 0005 the event is the only record of the purge date, and the migration copies it from there.
  const event = eventStatement(caller, "artifact.delete", id, { title: artifact.title, purge_after: purgeAfter }, at, artifactIn(id, live));
  const [, trashed] = await config.store.batch([event, trash]);
  if (trashed.changes === 0) return trashState(await getArtifact(config, id, null));
  return { purge_after: purgeAfter, purged_at: null };
}

/** Restorable until purge_after: from then on the purge job may be deleting the files, and a restore could bring back a page without them. */
function restorableAt(artifact: ArtifactRow, now: string): boolean {
  return !artifact.purged_at && !!artifact.purge_after && artifact.purge_after > now;
}

function purgedRefusal(artifact: ArtifactRow): HTTPError {
  if (artifact.purged_at?.startsWith("claiming:")) return gone("This artifact is being purged; it cannot be restored");
  return gone(`This artifact was purged on ${day(artifact.purged_at ?? artifact.purge_after ?? artifact.deleted_at ?? "")}; it cannot be restored`);
}

/** Brings an artifact back from the trash with every version, until its purge date. Its admins only; restoring a live one changes nothing. */
export async function restoreArtifact(config: Config, caller: Caller, id: string): Promise<ArtifactSummary> {
  await assertTrashEnabled(config);
  const { artifact, reader } = await authorizeArtifact(config, caller, "restore_from_trash", id, { trashed: true, starred: true });
  if (artifact.deleted_at === null) return summarizeOne(config, artifact, reader);
  const now = new Date().toISOString();
  if (!restorableAt(artifact, now)) throw purgedRefusal(artifact);
  await assertVisibilityCap(config, caller, artifact.visibility, id);
  const restorable: Condition = { where: "deleted_at IS NOT NULL AND purged_at IS NULL AND purge_after > ?", values: [now] };
  // A project deleted while the artifact was in the trash no longer takes it, so it comes back to General.
  const filing = await fileArtifact(config, artifact.organization_id, artifact, now);
  await assertRefile(config, caller, artifact, artifact.organization_id, filing);
  await config.store.batch([
    eventStatement(caller, "artifact.restore_from_trash", id, { title: artifact.title, deleted_at: artifact.deleted_at }, now, artifactIn(id, restorable)),
    ...filing.statements,
    updateStatement(
      "artifacts",
      { deleted_at: null, purge_after: null, updated_by: caller.actor.id, updated_at: now, ...projectColumn(filing) },
      `id = ? AND ${restorable.where}`,
      id,
      ...restorable.values
    )
  ]);
  // Read back rather than trust the write: a concurrent restore, purge or delete may have got there first.
  const current = await getArtifact(config, id, caller.principal.id);
  if (current.deleted_at === null) return summarizeOne(config, current, reader);
  if (!restorableAt(current, now)) throw purgedRefusal(current);
  throw conflict("The artifact changed while it was being restored; list the trash again");
}

/**
 * Ends an artifact's trash window now, deleting it first if it is live: it can no longer be restored,
 * and the next purge run removes its files. Its admins only; asking again changes nothing.
 */
export async function purgeArtifact(config: Config, caller: Caller, id: string): Promise<TrashState> {
  await assertTrashEnabled(config);
  const { artifact } = await authorizeArtifact(config, caller, "purge", id, { trashed: true });
  const now = new Date().toISOString();
  if (artifact.purged_at || (artifact.purge_after && artifact.purge_after <= now)) return trashState(artifact);
  const pending: Condition = { where: "purged_at IS NULL AND (purge_after IS NULL OR purge_after > ?)", values: [now] };
  const [, ended] = await config.store.batch([
    eventStatement(caller, "artifact.purge_requested", id, { title: artifact.title, purge_after: now }, now, artifactIn(id, pending)),
    statement(
      `UPDATE artifacts SET deleted_at = COALESCE(deleted_at, ?), purge_after = ?, updated_by = ?, updated_at = ? WHERE id = ? AND ${pending.where}`,
      [now, now, caller.actor.id, now, id, ...pending.values]
    )
  ]);
  if (ended.changes === 0) return trashState(await getArtifact(config, id, null));
  return { purge_after: now, purged_at: null };
}

/** Deletes the objects under `prefix` a page at a time, until none are left (`done`) or `deadline` (epoch ms) passes. */
export async function deleteBlobs(config: Config, prefix: string, deadline = Infinity): Promise<{ deleted: number; done: boolean }> {
  let cursor: string | null = null;
  let deleted = 0;
  for (let page = 0; page < 1000 && Date.now() < deadline; page++) {
    const listing = await config.blobs.list(prefix, cursor);
    if (listing.keys.length > 0) await config.blobs.delete(listing.keys);
    deleted += listing.keys.length;
    if (!listing.cursor) return { deleted, done: true };
    cursor = listing.cursor;
  }
  return { deleted, done: false };
}

export const LIST_SCOPES = ["all", "mine", "org", "public", "shared", "trash"] as const;
export type ListScope = (typeof LIST_SCOPES)[number];
export const LIST_SORTS = ["updated", "created", "title", "views", "recent"] as const;
export type ListSort = (typeof LIST_SORTS)[number];

/** Which artifacts a listing holds; search_artifacts searches the same ones. */
export type ListFilter = {
  scope: ListScope;
  ownerEmail?: string;
  /** Only artifacts filed in this project, and with includeChildren (the default) in the projects inside it. */
  projectID?: string;
  includeChildren?: boolean;
  /** Only what the caller starred. */
  favorite?: boolean;
  /** Only what the caller subscribes to, directly or through a project it is filed in, which needs migration 0015. */
  subscribed?: boolean;
  /** Only templates, which need migration 0019. */
  templates?: boolean;
  /** Only pages, or only knowledge entries, which need migration 0022. */
  kind?: ArtifactKind;
};

/** updated (default) and created list newest first; recent uses the latest update or share to the caller; title lists A to Z; views uses viewRank. */
export type ListOptions = ListFilter & { query?: string; sort?: ListSort; limit: number; cursor?: string };

/** Each order, with the id breaking ties, and the key a cursor holds. */
const ORDERS: Record<Exclude<ListSort, "views" | "recent">, { by: string; after: string; key: (row: ListedRow) => string }> = {
  updated: { ...keyset("a.updated_at", "a.id", "DESC"), key: (row) => row.updated_at },
  created: { ...keyset("a.created_at", "a.id", "DESC"), key: (row) => row.created_at },
  title: { ...keyset("LOWER(a.title)", "a.id", "ASC"), key: (row) => row.sort_title }
};

/** The Most viewed order over the ranked ids as `r`: the rank, then the newest, then the id. */
const MOST_VIEWED = {
  by: "r.view_rank DESC, r.ranked_at DESC, r.id DESC",
  after: "(r.view_rank < ? OR (r.view_rank = ? AND (r.ranked_at < ? OR (r.ranked_at = ? AND r.id < ?))))"
};

/** Where a Most viewed cursor resumes, as MOST_VIEWED.after binds it, and the moment its first page was read. */
function viewedAfter(cursor: string): { values: Value[]; until: string } {
  const [key, id] = decodeCursor(cursor, "views");
  const [, rank, at, until] = key.match(/^(-1|\d+) (\S+) (\S+)$/) ?? [];
  if (rank === undefined || Number.isNaN(Date.parse(until))) throw badRequest("cursor is not one this server returned");
  return { values: [Number(rank), Number(rank), at, at, id], until };
}

/**
 * The Most viewed rank of `a`: its views in the LISTED_DAYS days up to `until` where the caller may read its analytics,
 * as get_artifact_analytics allows, and -1 anywhere else, so where a page sits never tells how often it was viewed.
 */
async function viewRank(config: Config, caller: Caller, until: string): Promise<{ sql: string; values: Value[] }> {
  const [views, members, takedowns, readers] = await Promise.all([
    recordsViews(config.store),
    recordsMembers(config.store),
    config.store.hasColumn("artifacts", "taken_down_at"),
    config.store.hasTable("analytics_readers")
  ]);
  if (!views) throw notEnabled(ANALYTICS_NOT_ENABLED);
  const own = ownerSQL(caller, members);
  const owned = readers
    ? {
        sql: `(${own.sql} OR EXISTS (SELECT 1 FROM analytics_readers r WHERE r.resource_type = 'artifact' AND r.resource_id = a.id AND r.principal_id = ?))`,
        values: [...own.values, caller.principal.id]
      }
    : own;
  const open = `a.deleted_at IS NULL${takedowns ? " AND a.taken_down_at IS NULL" : ""}`;
  return {
    sql: `CASE WHEN ${open} AND ${owned.sql} THEN (SELECT COUNT(*) FROM views v WHERE v.artifact_id = a.id AND v.at >= ? AND v.at <= ?) ELSE -1 END`,
    values: [...owned.values, daysSince(LISTED_DAYS, Date.parse(until)), until]
  };
}

/**
 * listArtifactRows in the Most viewed order. The ids are ranked from the few columns the order needs and only the
 * page's rows are read whole. A cursor keeps the moment its first page was read, so views that come in while someone
 * pages never move a page past it.
 */
async function mostViewedRows(config: Config, caller: Caller, options: ListOptions, clauses: string[], values: Value[], grants: HeldGrants) {
  const resume = options.cursor ? viewedAfter(options.cursor) : null;
  const until = resume?.until ?? new Date().toISOString();
  const rank = await viewRank(config, caller, until);
  const candidates = await artifactSelect(config, null, { only: `a.id, ${rank.sql} AS view_rank, a.updated_at AS ranked_at` });
  // WHY: a rank can be compared only once it is a column, so the candidates are read as a table.
  const ranked = `SELECT r.id, r.view_rank, r.ranked_at FROM (${candidates.sql} WHERE ${clauses.join(" AND ")}) r${resume ? ` WHERE ${MOST_VIEWED.after}` : ""} ORDER BY ${MOST_VIEWED.by} LIMIT ?`;
  const select = await artifactSelect(config, caller.principal.id, {
    listing: true,
    extra: { columns: ["r.view_rank"], joins: [`JOIN (${ranked}) r ON r.id = a.id`], values: [...rank.values, ...values, ...(resume?.values ?? []), options.limit + 1] }
  });
  const [, results] = await Promise.all([
    options.projectID === undefined ? null : assertVisibleProject(config, caller, options.projectID),
    config.store.query<ListedRow>(`${select.sql} ORDER BY ${MOST_VIEWED.by}`, select.params)
  ]);
  const { page, next_cursor } = pageOf(results, options.limit, (row) => [`${row.view_rank} ${row.updated_at} ${until}`, row.id], "views");
  return { rows: page, next_cursor, reader: { caller, grants } };
}

/**
 * Newest first unless `sort` says otherwise, paged with an opaque cursor that holds its order, so
 * concurrent publishes never repeat or skip a row and a cursor from one order is refused on another.
 * Only the caller's own artifacts, the org and public ones of its organization, and what was shared
 * with it are ever listed, and with `favorite` the public ones it starred: a public link opens for
 * anyone, but nobody outside its organization finds it here unless it was shared with them or they
 * starred it. Deleted artifacts are listed only in the trash scope, to their owner, while they can
 * still be restored.
 */
export async function listArtifacts(
  config: Config,
  caller: Caller,
  options: ListOptions
): Promise<{ artifacts: ListedArtifact[]; next_cursor: string | null }> {
  const { rows, next_cursor, reader } = await listArtifactRows(config, caller, options);
  const sources = await forkSources(config, reader, rows.map((row) => row.forked_from));
  return { artifacts: await Promise.all(rows.map((row) => listed(config, row, reader, sources))), next_cursor };
}

export type ListedWithAccess = { artifact: ListedArtifact; access: Access | null };

/** listArtifacts with the caller's access to each, or with `passable` what it could pass on, for a page that decides what to offer on them. */
export async function listArtifactsWithAccess(
  config: Config,
  caller: Caller,
  options: ListOptions,
  passable = false
): Promise<{ items: ListedWithAccess[]; next_cursor: string | null }> {
  const { rows, next_cursor, reader } = await listArtifactRows(config, caller, options);
  const sources = await forkSources(config, reader, rows.map((row) => row.forked_from));
  const items = await Promise.all(
    rows.map(async (row) => ({ artifact: await listed(config, row, reader, sources), access: accessTo(caller, artifactResource(row), reader.grants, passable) }))
  );
  return { items, next_cursor };
}

/** The conditions on `a` that keep a listing to what the caller may list under `filter`, with their values. */
async function listingClauses(config: Config, caller: Caller, filter: ListFilter): Promise<{ clauses: string[]; values: Value[]; grants: HeldGrants }> {
  if (filter.scope === "trash") await assertTrashEnabled(config);
  if (filter.favorite) await assertFavoritesEnabled(config);
  if (filter.subscribed) await assertSubscriptionsEnabled(config);
  const [grants, projects, links, members] = await Promise.all([heldGrants(config, caller), projectsEnabled(config), linksEnabled(config), recordsMembers(config.store)]);
  const now = new Date().toISOString();
  const me = caller.principal.id;
  const own = members ? `(a.owner_id = ? AND NOT ${OWNER_REMOVED})` : "a.owner_id = ?";
  const member = memberSQL(caller, grants, "a.organization_id", now);
  const shared = sharedSQL(caller, grants, projects ? MAX_DEPTH : 0, now);
  const orgShared = { clause: `a.visibility IN ('org', 'public') AND ${member.sql}`, values: member.values };
  // Whoever starred a public page had its link already, so listing it tells them nothing new.
  const starredPublic = filter.favorite ? " OR a.visibility = 'public'" : "";
  const scopes: Record<ListScope, { clause: string; values: (string | null)[] }> = {
    all: { clause: `(${own} OR (${orgShared.clause}) OR ${shared.sql}${starredPublic})`, values: [me, ...orgShared.values, ...shared.values] },
    mine: { clause: own, values: [me] },
    org: orgShared,
    public: { clause: `a.visibility = 'public' AND (${own} OR ${member.sql}${starredPublic})`, values: [me, ...member.values] },
    shared: { clause: `a.owner_id <> ? AND ${shared.sql}`, values: [me, ...shared.values] },
    trash: { clause: `${own} AND a.purged_at IS NULL AND a.purge_after > ?`, values: [me, now] }
  };
  const clauses = [filter.scope === "trash" ? "a.deleted_at IS NOT NULL" : "a.deleted_at IS NULL", scopes[filter.scope].clause];
  const values: Value[] = [...scopes[filter.scope].values];
  const sponsorSees = sponsorSeesSQL(caller, grants, projects ? MAX_DEPTH : 0, now, links);
  if (sponsorSees) {
    clauses.push(sponsorSees.sql);
    values.push(...sponsorSees.values);
  }
  for (const ceiling of [keyProjectsSQL(caller, "a.project_id", projects ? MAX_DEPTH : 0), keyArtifactsSQL(caller, "a.id")]) {
    if (!ceiling) continue;
    clauses.push(ceiling.sql);
    values.push(...ceiling.values);
  }
  if (filter.favorite) {
    const starred = starredSQL("artifact", "a.id", me);
    clauses.push(starred.sql);
    values.push(...starred.values);
  }
  if (filter.subscribed) {
    const watched = watchedSQL("a.id", "a.project_id", me);
    clauses.push(watched.sql);
    values.push(...watched.values);
  }
  // A page an admin took down forks for no one, so it is no template to start from until reinstated.
  if (filter.templates) clauses.push("a.is_template = 1 AND a.taken_down_at IS NULL");
  const kind = filter.kind && (await kindSQL(config, filter.kind));
  if (kind) clauses.push(kind);
  if (filter.ownerEmail) {
    clauses.push("o.email = ?");
    values.push(filter.ownerEmail.toLowerCase());
  }
  if (filter.projectID !== undefined) {
    await assertProjectsEnabled(config);
    clauses.push(filter.includeChildren === false ? "a.project_id = ?" : `a.project_id IN (${SUBTREE_IDS})`);
    values.push(filter.projectID);
  }
  return { clauses, values, grants };
}

async function recentActivitySelect(config: Config, caller: Caller, grants: HeldGrants): Promise<SelectExtra> {
  if (!grants.enabled || !actsForItself(caller)) return { columns: ["a.updated_at AS recent_at"], joins: [], values: [] };
  const projects = await projectsEnabled(config);
  const ancestors = Array.from({ length: MAX_DEPTH }, (_, level) => `pc${level}.id`).join(", ");
  const projectGrant = projects ? ` OR (g.resource_type = 'project' AND g.resource_id IN (${ancestors}))` : "";
  return {
    columns: [`COALESCE((SELECT MAX(g.created_at) FROM grants g
      WHERE g.principal_id = ? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > ?)
        AND g.created_at > a.updated_at AND a.owner_id <> g.principal_id
        AND ((g.resource_type = 'artifact' AND g.resource_id = a.id)${projectGrant})), a.updated_at) AS recent_at`],
    joins: [],
    values: [caller.principal.id, new Date().toISOString()]
  };
}

async function listArtifactRows(config: Config, caller: Caller, options: ListOptions): Promise<{ rows: ListedRow[]; next_cursor: string | null; reader: Reader }> {
  const { clauses, values, grants } = await listingClauses(config, caller, options);
  if (options.query) {
    clauses.push(config.store.containsText("a.title"));
    values.push(options.query);
  }
  const sort = options.sort ?? "updated";
  if (sort === "views") return mostViewedRows(config, caller, options, clauses, values, grants);
  const recent = sort === "recent";
  const order = recent ? { ...keyset("recent_at", "id", "DESC"), key: (row: ListedRow) => row.recent_at } : ORDERS[sort];
  const extra = recent ? await recentActivitySelect(config, caller, grants) : undefined;
  const select = await artifactSelect(config, caller.principal.id, { listing: true, extra });
  let sql = `${select.sql} WHERE ${clauses.join(" AND ")}`;
  const params = [...select.params, ...values];
  if (recent) sql = `SELECT * FROM (${sql}) recent`;
  // WHY: cursors in the default order carry no order, so the ones handed out before sorting existed still work.
  const named = sort === "updated" ? undefined : sort;
  if (options.cursor) {
    const [key, id] = decodeCursor(options.cursor, named);
    sql += `${recent ? " WHERE" : " AND"} ${order.after}`;
    params.push(key, key, id);
  }
  // The project check runs beside the listing, which is discarded when the project cannot be seen.
  const [, results] = await Promise.all([
    options.projectID === undefined ? null : assertVisibleProject(config, caller, options.projectID),
    config.store.query<ListedRow>(`${sql} ORDER BY ${order.by} LIMIT ?`, [...params, options.limit + 1])
  ]);
  const { page, next_cursor } = pageOf(results, options.limit, (row) => [order.key(row), row.id], named);
  return { rows: page, next_cursor, reader: { caller, grants } };
}

export type SearchOptions = ListFilter & { query: TextQuery; limit: number; cursor?: string };

/**
 * A list item that matched, words of its text around the match as HTML (none while an admin has it
 * taken down, since its content is not served), and its place in the ranking from 1.
 */
export type FoundArtifact = ListedArtifact & { snippet: string | null; rank: number };

/**
 * What listArtifacts would list under the same filter whose title or text matches, best first. The
 * listing's conditions pick the candidates and only those are ranked, so nothing the caller cannot
 * list is ever scored or quoted. A ranking has no sort key to resume from, so pages go by offset.
 */
export async function searchArtifacts(
  config: Config,
  caller: Caller,
  options: SearchOptions
): Promise<{ artifacts: FoundArtifact[]; next_cursor: string | null }> {
  const { items, next_cursor } = await searchArtifactsWithAccess(config, caller, options);
  return { artifacts: items.map((item) => item.artifact), next_cursor };
}

/** searchArtifacts with the caller's access to each, as listArtifactsWithAccess gives it. */
export async function searchArtifactsWithAccess(
  config: Config,
  caller: Caller,
  options: SearchOptions
): Promise<{ items: { artifact: FoundArtifact; access: Access | null }[]; next_cursor: string | null }> {
  await assertSearchEnabled(config.store);
  const offset = options.cursor ? decodeOffset(options.cursor) : 0;
  const { clauses, values, grants } = await listingClauses(config, caller, options);
  const candidates = { sql: `${(await artifactSelect(config, null, { only: "a.id" })).sql} WHERE ${clauses.join(" AND ")}`, params: values };
  const [, matches] = await Promise.all([
    options.projectID === undefined ? null : assertVisibleProject(config, caller, options.projectID),
    config.store.searchArtifacts(options.query, candidates, options.limit + 1, offset)
  ]);
  const page = matches.slice(0, options.limit);
  const ids = page.map((match) => match.artifact_id);
  // The listing's conditions again, so one deleted or unshared since it was ranked drops out.
  const select = await artifactSelect(config, caller.principal.id, { listing: true });
  const rows = ids.length
    ? await config.store.query<ListedRow>(`${select.sql} WHERE a.id IN (${ids.map(() => "?").join(", ")}) AND ${clauses.join(" AND ")}`, [...select.params, ...ids, ...values])
    : [];
  const byID = new Map(rows.map((row) => [row.id, row]));
  const reader = { caller, grants };
  const sources = await forkSources(config, reader, rows.map((row) => row.forked_from));
  const results = await Promise.all(
    page.map(async (match, index) => {
      const row = byID.get(match.artifact_id);
      if (!row) return null;
      const artifact = { ...(await listed(config, row, reader, sources)), snippet: row.taken_down_at ? null : snippetHTML(match.snippet), rank: offset + index + 1 };
      return { artifact, access: accessTo(caller, artifactResource(row), grants) };
    })
  );
  const items = results.filter((item) => item !== null);
  return { items, next_cursor: matches.length > options.limit ? offsetCursor(offset + options.limit) : null };
}

const VERSION_SELECT = `SELECT v.*, c.name AS created_by_name, c.email AS created_by_email, c.kind AS created_by_kind, b.name AS on_behalf_of_name, b.email AS on_behalf_of_email
  FROM versions v JOIN principals c ON c.id = v.created_by LEFT JOIN principals b ON b.id = v.on_behalf_of`;

/** Everyone who can see a version learns who made it and how it arrived; only staff get the rest of the provenance. */
function summarizeVersion(config: Config, row: VersionRow, caller: Caller | null, sources: ForkSources): VersionSummary {
  const provenance = readStoredProvenance(row.provenance);
  return {
    version: row.version,
    title: row.title,
    bytes: row.bytes,
    message: row.message,
    // WHY: what opens for anyone, a public page or a share link, never shows the address of a person with no name; it
    // leaves out one a service published for, so the page names the service alone rather than a blank.
    published_by: caller ? displayName(row.created_by_name, row.created_by_email, row.created_by) : row.created_by_name,
    on_behalf_of: row.on_behalf_of ? (caller ? displayName(row.on_behalf_of_name, row.on_behalf_of_email, row.on_behalf_of) : row.on_behalf_of_name || null) : null,
    created_at: row.created_at,
    surface: row.surface ?? null,
    made_by: madeBy(provenance),
    ...(caller?.role === "staff" ? { provenance } : {}),
    restored_from: row.restored_from ?? null,
    forked_from: forkedFrom(row.forked_from, sources)
  };
}

export type VersionEntry = VersionSummary & { blobPrefix: string };

export async function listVersionEntries(config: Config, caller: Caller | null, id: string): Promise<VersionEntry[]> {
  const { artifact, reader } = await authorizeArtifact(config, caller, "read", id);
  return versionEntries(config, reader, artifact);
}

/** The versions of an artifact `reader` was authorized to read, newest first, for a page that already read it. */
export async function versionEntries(config: Config, reader: Reader, artifact: ArtifactRow): Promise<VersionEntry[]> {
  // Only a fork's first version records a source, the one its artifact row carries.
  const [results, sources] = await Promise.all([
    config.store.query<VersionRow>(`${VERSION_SELECT} WHERE v.artifact_id = ? ORDER BY v.version DESC`, [artifact.id]),
    forkSources(config, reader, [artifact.forked_from])
  ]);
  return results.map((row) => ({ ...summarizeVersion(config, row, reader.caller, sources), blobPrefix: row.blob_prefix }));
}

export async function listVersions(config: Config, caller: Caller | null, id: string): Promise<VersionSummary[]> {
  return (await listVersionEntries(config, caller, id)).map(({ blobPrefix, ...summary }) => summary);
}

export type ArtifactDetail = {
  artifact: ArtifactRow;
  summary: ArtifactSummary;
  version: VersionSummary;
  files: FileEntry[];
  blobPrefix: string;
};

const noSuchVersion = (version: number | undefined, current: number) => badRequest(`Version ${version} does not exist; the current version is ${current}`);

async function versionRow<Row = VersionRow>(config: Config, artifact: ArtifactRow, sql: string, version?: number): Promise<Row> {
  const row = await config.store.first<Row>(sql, [artifact.id, version ?? artifact.current_version]);
  if (!row) throw noSuchVersion(version, artifact.current_version);
  return row;
}

async function detailOf(config: Config, reader: Reader, artifact: ArtifactRow, row: VersionRow, sources: ForkSources): Promise<ArtifactDetail> {
  return {
    artifact,
    summary: await summarize(config, artifact, reader, sources),
    version: summarizeVersion(config, row, reader.caller, sources),
    files: JSON.parse(row.files) as FileEntry[],
    blobPrefix: row.blob_prefix
  };
}

/** The artifact at `version`, or its current version when that is omitted, with the caller's access to it; `through` and `starred` as for authorizeArtifact. */
export async function artifactVersion(
  config: Config,
  caller: Caller | null,
  id: string,
  version?: number,
  options: { through?: Through; starred?: boolean } = {}
): Promise<ArtifactDetail & { access: Authorized; reader: Reader }> {
  const { artifact, access, reader } = await authorizeArtifact(config, caller, "read", id, options);
  return { ...(await versionDetail(config, reader, artifact, version)), access, reader };
}

/** What a view token's request read in one query: the artifact, the person the token names with their grants on it, and the version's manifest, null when there is no such version. */
export type View = { artifact: ArtifactRow; viewer: Principal | null; grants: HeldGrants | null; manifest: Manifest | null };

type ViewRow = ArtifactRow & ArtifactGrantColumns & Record<string, unknown> & { version_found: number | null; version_files?: string; version_blob_prefix?: string };

/**
 * What a view token reads on the content origin, in one query, since every file of a page asks: the artifact, the
 * person `viewerID` names with their live grants on it and on the projects and organization above it, and the
 * version's files unless `known` already holds them, which never change. authorizeView then decides.
 */
export async function readView(config: Config, id: string, version: number, viewerID: string | null, known: Manifest | null): Promise<View> {
  const [grants, projects] = await Promise.all([viewerID ? grantsEnabled(config) : false, projectsEnabled(config)]);
  const extra: SelectExtra = {
    columns: ["v.version AS version_found", ...(known ? [] : ["v.files AS version_files", "v.blob_prefix AS version_blob_prefix"])],
    joins: ["LEFT JOIN versions v ON v.artifact_id = a.id AND v.version = ?"],
    values: [version]
  };
  if (viewerID) {
    extra.columns.push(principalColumns("vp", "viewer_"));
    extra.joins.push("LEFT JOIN principals vp ON vp.id = ?");
    extra.values.push(viewerID);
    if (grants) {
      const read = artifactGrantsSQL(viewerID, projects ? MAX_DEPTH : 0, new Date().toISOString());
      extra.columns.push(read.columns);
      extra.joins.push(read.join);
      extra.values.push(...read.values);
    }
  }
  const select = await artifactSelect(config, null, { extra });
  const rows = await config.store.query<ViewRow>(`${select.sql} WHERE a.id = ?`, [...select.params, id]);
  const [row] = rows;
  if (!row) throw notFound();
  const files = row.version_found === null ? null : known ?? { files: JSON.parse(row.version_files ?? "[]") as FileEntry[], blobPrefix: row.version_blob_prefix ?? "" };
  const viewer = viewerID ? principalFrom(row, "viewer_") : null;
  return { artifact: row, viewer, grants: grants ? artifactGrantsRead(rows) : null, manifest: files };
}

/**
 * Whether `caller`, the person the view token was minted for or null for an anonymous one, may read the version
 * readView read, decided by authorize() as every read is: an anonymous token also reads an artifact that opens only
 * through its share links while its public link is live, since only a page anyone could open mints one, and a token
 * a link's page minted, `linkID`, reads it while that link is neither revoked nor expired. An embed's token also needs
 * embedding on, and gives the sites that may frame it. Every other read goes through artifactVersion. So a change of
 * visibility, a revoked or expired link, a revoked grant, a takedown, a delete or an embed turned off refuses the next
 * request, cached or not.
 */
export async function authorizeView(
  config: Config,
  caller: Caller | null,
  view: View,
  version: number,
  via: { linkID?: string; embed?: { linkID: string | null } } = {}
): Promise<Manifest & { embedSites: string[] }> {
  // An embed by id reads only a page that opens by its id; one through a link, only while that link stays live.
  const through: Through | undefined = via.embed ? (via.embed.linkID === null ? undefined : "token") : via.linkID ? { link: via.linkID } : "token";
  await authorizeRow(config, caller, "read", view.artifact, { through, grants: view.grants ?? undefined });
  const embedSites = via.embed ? assertEmbeddable(view.artifact, via.embed.linkID) : [];
  if (!view.manifest) throw noSuchVersion(version, view.artifact.current_version);
  return { ...view.manifest, embedSites };
}

/** The current version of an artifact the caller was just authorized on, with its files, for a change that starts from it. */
export function currentVersion(config: Config, found: ArtifactAccess): Promise<ArtifactDetail> {
  return versionDetail(config, found.reader, found.artifact);
}

/** An earlier version of an artifact the caller was just authorized on, for a change merged from it onto the current one. */
export function versionOf(config: Config, found: ArtifactAccess, version: number): Promise<ArtifactDetail> {
  return versionDetail(config, found.reader, found.artifact, version);
}

async function versionDetail(config: Config, reader: Reader, artifact: ArtifactRow, version?: number): Promise<ArtifactDetail> {
  const [row, sources] = await Promise.all([
    versionRow(config, artifact, `${VERSION_SELECT} WHERE v.artifact_id = ? AND v.version = ?`, version),
    forkSources(config, reader, [artifact.forked_from])
  ]);
  return await detailOf(config, reader, artifact, row, sources);
}

/** artifactVersion plus who wrote the version, for read_artifact; the viewer page skips the key lookup, and the content origin reads only files. */
export async function readArtifactVersion(
  config: Config,
  caller: Caller | null,
  id: string,
  version?: number
): Promise<ArtifactDetail & { provenance: ReadProvenance }> {
  const { artifact, reader } = await authorizeArtifact(config, caller, "read", id, { starred: true });
  const [row, sources] = await Promise.all([
    versionRow<PublishedVersionRow>(
      config,
      artifact,
      `SELECT d.*, k.id AS key_id, k.name AS key_name, k.revoked_at AS key_revoked_at
       FROM (${VERSION_SELECT} WHERE v.artifact_id = ? AND v.version = ?) d
       LEFT JOIN api_keys k ON k.id = (${publishingKeyID(config.store, "d.artifact_id", "d.version")})`,
      version
    ),
    forkSources(config, reader, [artifact.forked_from])
  ]);
  const detail = await detailOf(config, reader, artifact, row, sources);
  const declared = readStoredProvenance(row.provenance);
  return {
    ...detail,
    provenance: {
      owner: { name: detail.summary.owner.name, kind: detail.summary.owner.kind },
      published_by: { kind: row.created_by_kind, name: displayName(row.created_by_name, row.created_by_email, row.created_by) },
      key: publishingKey(row.key_id, row.key_name, row.key_revoked_at),
      agent: declared?.agent ?? null,
      model: declared?.model ?? null,
      surface: row.surface ?? null,
      version_at: row.created_at
    }
  };
}

/**
 * A read_artifact or diff_versions call, so what an agent reads is attributed to the key and agent that read
 * it. Recorded once migration 0011 records where calls come from; browser views are not events.
 */
export async function recordRead(config: Config, caller: Caller, artifactID: string, detail: Record<string, unknown>): Promise<void> {
  if (!caller.origin) return;
  const event = eventStatement(caller, "artifact.read", artifactID, detail, new Date().toISOString());
  await config.store.run(event.sql, event.params);
}

export async function readFileBytes(config: Config, detail: ArtifactDetail, path: string): Promise<Uint8Array<ArrayBuffer>> {
  if (!detail.files.some((file) => file.path === path)) {
    throw badRequest(`No file "${path}" in version ${detail.version.version}; files: ${detail.files.map((file) => file.path).join(", ")}`);
  }
  const object = await config.blobs.get(`${detail.blobPrefix}/${path}`);
  if (!object) throw new Error(`blob ${detail.blobPrefix}/${path} is in the manifest but not in storage`);
  return new Uint8Array(await object.arrayBuffer());
}

export type FileStatus = "added" | "removed" | "changed" | "same";
export type FileChange = { path: string; status: FileStatus; bytes_from: number | null; bytes_to: number | null };

export type VersionDiff = {
  artifact: ArtifactRow;
  access: Authorized;
  files: FileChange[];
  /** The file compared line by line. */
  change: FileChange;
  /** null for a binary file or one over 1 MB, which get a status only, with the reason in `note`. */
  hunks: Hunk[] | null;
  note: string | null;
};

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false;
  return true;
}

/** By the hashes in the manifests; only versions published before those were recorded need their bytes read. */
async function sameContent(config: Config, from: ArtifactDetail, to: ArtifactDetail, before: FileEntry, after: FileEntry): Promise<boolean> {
  // A restored version shares its files with the one it restored, so the same prefix means the same bytes.
  if (from.blobPrefix === to.blobPrefix) return true;
  if (before.bytes !== after.bytes) return false;
  if (before.sha256 && after.sha256) return before.sha256 === after.sha256;
  const [a, b] = await Promise.all([readFileBytes(config, from, before.path), readFileBytes(config, to, after.path)]);
  return equalBytes(a, b);
}

/** Every file of two versions with how it changed, and `path` line by line when it is text of up to 1 MB. */
export async function diffVersions(
  config: Config,
  caller: Caller | null,
  id: string,
  fromVersion: number,
  toVersion: number,
  path = ENTRY_FILE
): Promise<VersionDiff> {
  const { artifact, access, reader } = await authorizeArtifact(config, caller, "read", id);
  const [from, to] = await Promise.all([versionDetail(config, reader, artifact, fromVersion), versionDetail(config, reader, artifact, toVersion)]);
  const fromFiles = new Map(from.files.map((file) => [file.path, file]));
  const toFiles = new Map(to.files.map((file) => [file.path, file]));
  const paths = [...new Set([...fromFiles.keys(), ...toFiles.keys()])].sort();
  const compared = toFiles.get(path) ?? fromFiles.get(path);
  if (!compared) throw badRequest(`No file "${path}" in version ${fromVersion} or ${toVersion}; files: ${paths.join(", ")}`);
  const files: FileChange[] = [];
  for (const file of paths) {
    const before = fromFiles.get(file);
    const after = toFiles.get(file);
    files.push({
      path: file,
      status: !before ? "added" : !after ? "removed" : (await sameContent(config, from, to, before, after)) ? "same" : "changed",
      bytes_from: before?.bytes ?? null,
      bytes_to: after?.bytes ?? null
    });
  }

  const change = files[paths.indexOf(path)];
  const note = !TEXTUAL.test(compared.content_type)
    ? "Binary file: compared by status only."
    : Math.max(change.bytes_from ?? 0, change.bytes_to ?? 0) > MAX_DIFF_BYTES
      ? "Larger than 1 MB: compared by status only."
      : null;
  const text = async (detail: ArtifactDetail, bytes: number | null) =>
    bytes === null ? "" : new TextDecoder().decode(await readFileBytes(config, detail, path));
  const hunks =
    note !== null ? null : change.status === "same" ? [] : diffText(await text(from, change.bytes_from), await text(to, change.bytes_to));
  return { artifact, access, files, change, hunks, note };
}
