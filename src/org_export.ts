import { authorize, LIVE_GRANT, type StateRule, type StateScope } from "./access";
import { deleteBlobs, ENTRY_FILE, stateRulesOf, updateStatement, type FileEntry, type PublicMode, type Visibility } from "./artifacts";
import { buildCaller, forRequest, type Caller } from "./auth";
import type { Config } from "./config";
import { randomID, readToken, signToken } from "./crypto_helpers";
import { badRequest, conflict, forbidden, HTTPError, notEnabled, notFound } from "./errors";
import { eventStatement } from "./events";
import { parseJsonExact } from "./exact_json";
import { plain } from "./html";
import { getHolder, getPrincipal, principalsByID, type KeyScope, type Principal } from "./identity";
import type { Job } from "./jobs";
import { exportedEntries } from "./knowledge";
import { limitsEnabled, liveSQL } from "./links";
import {
  countsOf,
  EXPORT_FORMAT,
  EXPORT_FORMAT_VERSION,
  filePath,
  MANIFEST_FILE,
  type Manifest,
  type ManifestArtifact,
  type ManifestComment,
  type ManifestEvent,
  type ManifestFavorite,
  type ManifestGrant,
  type ManifestPrincipal,
  type ManifestProject,
  type ManifestState,
  type ManifestVersion,
  type Skipped
} from "./manifest";
import { isDefault, MAX_DEPTH } from "./projects";
import { readStoredProvenance, type Provenance, type Surface } from "./provenance";
import { keyRestrictions } from "./restrictions";
import { reviewsEnabled, storedReviewKinds } from "./reviews";
import { chunks, IN_LIST, insertRows, marks, queryIn, statement, type Store } from "./store/store";

const DAY_MS = 86_400_000;
/** How long an export's files stay in the file store. */
export const EXPORT_DAYS = 7;
const DOWNLOAD_SECONDS = 24 * 3600;
/** How long a call that asks for or reads an export works on it before answering. */
const STEP_MS = 10_000;
/** How long a runner holds an export; past it, another may take over. */
const CLAIM_MS = 60_000;
const PARALLEL_COPIES = 8;
// WHY: a copy holds its whole file in memory, and a Worker has 128 MB; one larger file goes alone.
const COPY_BYTES_AT_ONCE = 32 * 1024 * 1024;
// WHY: each copy is a read and a write, and a Worker invocation makes at most 1,000 subrequests.
const COPIES_PER_STEP = 200;
const ARTIFACTS_PER_PAGE = 20;
const EXPORTS_PER_WEEK = 10;
const MAX_EVENTS = 50_000;
const MAX_FAILURES = 5;
const RETRY_MS = 30_000;
const MAX_SKIPPED = 1000;

/** Every table of the schema is exported or left out on purpose, so a new one cannot be forgotten. */
export const EXPORTED_TABLES = [
  "principals",
  "organizations",
  "organization_members",
  "projects",
  "artifacts",
  "versions",
  "grants",
  "favorites",
  "comments",
  "artifact_state",
  "knowledge_entries",
  "events"
];
export const EXCLUDED_TABLES: Record<string, string> = {
  api_keys: "key digests are secrets; keys are made again where the team is imported",
  sessions: "secrets; people sign in again",
  rate_limits: "counters of this instance",
  abuse_reports: "this instance's moderation records, with reporters' addresses",
  organization_settings: "quotas this instance's admins set; the importing instance sets its own",
  artifact_data:
    "data files the agents that keep them write again, with keys made where the team is imported; until then each page reads its version's file at the same path",
  share_links:
    "a link's token comes from this instance's signing key and its password is a secret, so an import makes new links; each artifact's public_mode and live public link go in the manifest, and recipients' links stay behind",
  artifact_text: "the search index of each artifact's files, which the importing instance builds again",
  comment_mentions: "whom a comment's body names, which the body keeps; who may see the thread decides that where it goes",
  subscriptions:
    "what each person and agent follows in the events feed, whose events stay where they happened; they subscribe again where the team is imported",
  exports: "this export's own bookkeeping",
  export_items: "this export's own bookkeeping",
  imports: "an import's own bookkeeping",
  import_items: "an import's own bookkeeping",
  oauth_clients: "apps this instance fetched the details of or let register; each connects again where the team is imported",
  oauth_codes: "authorization codes, by digest, which are secrets and live for minutes",
  oauth_tokens: "access and refresh tokens, by digest, which are secrets; each connection is made again where the team is imported",
  device_codes: "device logins, by the digests of their codes, which live for minutes; an agent logs in again where the team is imported",
  views: "who opened each page on this instance, kept for the team's analytics_days; analytics start afresh where it is imported",
  analytics_readers: "whom each owner lets see their analytics, which start afresh where it is imported; owners share them again there",
  thumbnails: "pictures this instance rendered of each version, which the importing instance renders again",
  notifications: "this instance's outbox of Slack messages and emails, sent or due",
  page_errors: "what each page threw as people viewed it here, kept 30 days for its editors; pages report afresh where it is imported",
  notification_settings: "how each person hears about what happens here; people choose again where the team is imported",
  notification_cursor: "how far this instance's notify job has read its own event log",
  webhooks: "endpoints this instance sends events to, each signed with a secret its signing key makes; admins add them again where the team is imported",
  webhook_deliveries: "this instance's log of what it sent to each webhook",
  knowledge_leases: "advisory claims on entries, which last minutes and belong to sessions on this instance; agents claim again where the team is imported",
  review_requests:
    "changes waiting for a person's review here, whose replay names this instance's keys and files; whoever asked asks again where the team is imported, and each folder's review setting goes with its project",
  unclaimed_pages: "pages published with no key, which belong to no team until someone claims one, and then go as the artifact it became",
  unclaimed_reports: "this instance's moderation records of unclaimed pages, with reporters' addresses",
  passwords: "password hashes and set-password links, which are secrets; an admin gives each person password sign-in again where the team is imported"
};

/** Migration 0021 adds exports and imports; a database that has it has the migrations shipped before it, 0011 to 0017 among them. */
export function transfersEnabled(store: Store): Promise<boolean> {
  return store.hasTable("exports");
}

export async function assertTransfersEnabled(config: Config): Promise<void> {
  if (!(await transfersEnabled(config.store))) {
    throw notEnabled("Exports and imports are not enabled yet: this server's database is waiting for migration 0021_exports.sql");
  }
}

type ExportRow = {
  id: string;
  organization_id: string;
  status: "running" | "done" | "failed";
  manifest_key: string | null;
  created_by: string;
  created_at: string;
  finished_at: string | null;
  error: string | null;
  since: string | null;
  include_events: number;
  full_provenance: number;
  progress: string;
  claimed_until: string | null;
  purged_at: string | null;
};

/** Where a running export is: the last artifact copied in full, and the one being copied, up to which version and file. */
type Progress = {
  after?: string;
  current?: { artifact_id: string; through: number; version?: number; path?: string };
  artifacts: number;
  files: number;
  bytes: number;
  missing: Skipped[];
  failures?: number;
};

/** What a step may still copy; the scheduled job shares one among the exports it carries on with. */
type CopyBudget = { copies: number };

export type ExportSummary = {
  id: string;
  organization_id: string;
  status: "running" | "done" | "failed" | "expired";
  since: string | null;
  include_events: boolean;
  created_at: string;
  finished_at: string | null;
  /** When its files are removed from this instance. */
  expires_at: string;
  error: string | null;
  progress: { artifacts: number; files: number; bytes: number };
  /** Once it is done: links for whoever asked, for a day. A file is at files_url + <artifact id>/<version>/<path>. */
  download: { manifest_url: string; files_url: string; expires_at: string } | null;
};

const prefixOf = (row: Pick<ExportRow, "id" | "organization_id">) => `exports/${row.organization_id}/${row.id}/`;
const NO_KEY = "session";
const readProgress = (row: ExportRow): Progress => ({ artifacts: 0, files: 0, bytes: 0, missing: [], ...(JSON.parse(row.progress) as Partial<Progress>) });
const fileKey = (artifactID: string, version: number, path: string) => `${artifactID} ${version} ${path}`;

function getExportRow(store: Store, id: string): Promise<ExportRow | null> {
  return store.first<ExportRow>("SELECT * FROM exports WHERE id = ?", [id]);
}

async function requireExportRow(store: Store, id: string): Promise<ExportRow> {
  const row = await getExportRow(store, id);
  if (!row) throw notFound("export");
  return row;
}

function summarize(row: ExportRow, download: ExportSummary["download"] = null): ExportSummary {
  const progress = readProgress(row);
  return {
    id: row.id,
    organization_id: row.organization_id,
    status: row.purged_at && row.status === "done" ? "expired" : row.status,
    since: row.since,
    include_events: row.include_events === 1,
    created_at: row.created_at,
    finished_at: row.finished_at,
    expires_at: new Date(Date.parse(row.created_at) + EXPORT_DAYS * DAY_MS).toISOString(),
    error: row.error,
    progress: { artifacts: progress.artifacts, files: progress.files, bytes: progress.bytes },
    download
  };
}

/**
 * The export, with links for the caller once it is done; making them is what the download event records. They
 * last as long as the key that asked for them, and one made by staff, with all of each version's provenance,
 * is for staff alone.
 */
async function withDownload(config: Config, caller: Caller, row: ExportRow): Promise<ExportSummary> {
  if (row.status !== "done" || row.purged_at) return summarize(row);
  if (row.full_provenance === 1 && caller.role !== "staff") throw forbidden("This export holds what only the instance's admins may read; export again to get one for you");
  const now = new Date();
  const token = await signToken(config.signingKey, "export", [row.id, caller.principal.id, caller.key?.id ?? NO_KEY], DOWNLOAD_SECONDS, now.getTime());
  const event = eventStatement(caller, "org.export.download", null, { export_id: row.id, organization_id: row.organization_id }, now.toISOString());
  await config.store.run(event.sql, event.params);
  return summarize(row, {
    manifest_url: `${config.contentOrigin}/x/${token}/${MANIFEST_FILE}`,
    files_url: `${config.contentOrigin}/x/${token}/files/`,
    expires_at: new Date(now.getTime() + DOWNLOAD_SECONDS * 1000).toISOString()
  });
}

export function parseSince(value: string | undefined): string | null {
  if (value === undefined || value === "") return null;
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) throw badRequest("since must be a time, such as 2026-10-01T00:00:00Z");
  return at.toISOString();
}

/**
 * Starts an export of the caller's organization, for its admins, and works on it for a few seconds: a small
 * one is done, with its links, when this returns, and get_export carries on with a large one. One runs at a
 * time per organization, and at most ten a week.
 */
export async function createExport(config: Config, caller: Caller, options: { since: string | null; includeEvents: boolean }): Promise<ExportSummary> {
  await assertTransfersEnabled(config);
  const organizationID = caller.viewer.organizationID;
  if (organizationID === null) throw badRequest(`${caller.principal.email ?? caller.principal.name} has no team, so there is nothing to export`);
  await authorize(config, caller, "export", { type: "org", id: organizationID });
  const now = new Date();
  const recent = await config.store.first<{ n: number }>("SELECT COUNT(*) AS n FROM exports WHERE organization_id = ? AND created_at > ?", [
    organizationID,
    new Date(now.getTime() - EXPORT_DAYS * DAY_MS).toISOString()
  ]);
  if ((recent?.n ?? 0) >= EXPORTS_PER_WEEK) {
    throw conflict(`This team has made ${EXPORTS_PER_WEEK} exports in the last ${EXPORT_DAYS} days; use one of those, or wait for the oldest to expire`);
  }
  const id = randomID("exp");
  const at = now.toISOString();
  try {
    await config.store.batch([
      statement(
        "INSERT INTO exports (id, organization_id, status, created_by, created_at, since, include_events, full_provenance) VALUES (?, ?, 'running', ?, ?, ?, ?, ?)",
        [id, organizationID, caller.principal.id, at, options.since, options.includeEvents ? 1 : 0, caller.role === "staff" ? 1 : 0]
      ),
      eventStatement(caller, "org.export", null, { export_id: id, organization_id: organizationID, since: options.since, include_events: options.includeEvents }, at)
    ]);
  } catch (error) {
    if (config.store.isUniqueViolation(error, "exports")) {
      const running = await config.store.first<{ id: string }>("SELECT id FROM exports WHERE organization_id = ? AND status = 'running'", [organizationID]);
      throw conflict(`An export of this team is running${running ? `, ${running.id}` : ""}; follow it with get_export`);
    }
    throw error;
  }
  await advanceExport(config, id, Date.now() + STEP_MS);
  return withDownload(config, caller, await requireExportRow(config.store, id));
}

/** An export of the caller's organization, worked on for a few seconds first while it runs, with links to download it once done. */
export async function getExport(config: Config, caller: Caller, id: string): Promise<ExportSummary> {
  await assertTransfersEnabled(config);
  let row = await getExportRow(config.store, id);
  if (!row) throw notFound("export");
  await authorize(config, caller, "export", { type: "org", id: row.organization_id }, { unseen: notFound("export") });
  if (row.status === "running") {
    await advanceExport(config, id, Date.now() + STEP_MS);
    row = await requireExportRow(config.store, id);
  }
  return withDownload(config, caller, row);
}

/** Takes the export for this runner unless another holds it; the claim names this runner, so only it saves or releases. */
async function claim(store: Store, id: string, now: Date): Promise<string | null> {
  const token = `${new Date(now.getTime() + CLAIM_MS).toISOString()} ${randomID("claim")}`;
  const { changes } = await store.run(
    "UPDATE exports SET claimed_until = ? WHERE id = ? AND status = 'running' AND (claimed_until IS NULL OR substr(claimed_until, 1, 24) < ?)",
    [token, id, now.toISOString()]
  );
  return changes ? token : null;
}

class LostClaim extends Error {}

/** More files are missing from the file store than a manifest names, which no retry brings back. */
class TooManyMissing extends Error {}

/**
 * Copies files until `deadline` passes or `budget` is spent, then saves where it got to; once every live
 * artifact is copied it writes the manifest. A failure is retried on the next step, and the fifth in a row
 * fails the export.
 */
export async function advanceExport(config: Config, id: string, deadline: number, budget: CopyBudget = { copies: COPIES_PER_STEP }): Promise<void> {
  const { store } = config;
  const token = await claim(store, id, new Date());
  if (!token) return;
  const row = await requireExportRow(store, id);
  const progress = readProgress(row);
  const save = async (values: Record<string, string | number | null> = {}) => {
    const saved = values.status === "done" || values.status === "failed" ? { ...progress, missing: [] } : progress;
    const update = updateStatement("exports", { progress: JSON.stringify(saved), ...values }, "id = ? AND claimed_until = ?", id, token);
    if ((await store.run(update.sql, update.params)).changes === 0) throw new LostClaim();
  };
  try {
    const finished = await copyFiles(config, row, progress, save, deadline, budget);
    if (finished) await finishExport(config, row, progress);
    delete progress.failures;
    await save(finished ? { status: "done", manifest_key: `${prefixOf(row)}${MANIFEST_FILE}`, finished_at: new Date().toISOString(), claimed_until: null } : { claimed_until: null });
  } catch (error) {
    if (error instanceof LostClaim) return;
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ message: "export step failed", export_id: id, error: error instanceof Error ? (error.stack ?? message) : message }));
    progress.failures = (progress.failures ?? 0) + 1;
    const failed = error instanceof TooManyMissing || progress.failures >= MAX_FAILURES;
    // WHY: each failed step holds the export a little longer than the last, so polling through a burst of storage errors cannot spend every try at once.
    const retryAt = `${new Date(Date.now() + RETRY_MS * progress.failures).toISOString()} retry`;
    await save(failed ? { status: "failed", error: message, finished_at: new Date().toISOString(), claimed_until: null } : { claimed_until: retryAt }).catch((lost: unknown) => {
      if (!(lost instanceof LostClaim)) throw lost;
    });
  }
}

type Upload = { version: number; prefix: string; files: FileEntry[] };

/** The files of an artifact's versions up to `through`, each upload once, under the first version that has it. */
async function uploadsOf(store: Store, artifactID: string, through: number): Promise<Upload[]> {
  const versions = await store.query<{ version: number; blob_prefix: string; files: string }>(
    "SELECT version, blob_prefix, files FROM versions WHERE artifact_id = ? AND version <= ? ORDER BY version",
    [artifactID, through]
  );
  const seen = new Set<string>();
  const uploads: Upload[] = [];
  for (const version of versions) {
    if (seen.has(version.blob_prefix)) continue;
    seen.add(version.blob_prefix);
    const files = (JSON.parse(version.files) as FileEntry[]).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    uploads.push({ version: version.version, prefix: version.blob_prefix, files });
  }
  return uploads;
}

const after = (a: { version: number; path: string }, b: { version?: number; path?: string }) =>
  b.version === undefined || a.version > b.version || (a.version === b.version && a.path > (b.path ?? ""));

/** The next files to copy at once from `start`: up to eight, and no more bytes than fit in memory together, one file at least. */
function nextBatch<T extends { file: FileEntry }>(pending: T[], start: number, copies: number): T[] {
  const batch: T[] = [];
  let bytes = 0;
  for (const next of pending.slice(start, start + Math.min(PARALLEL_COPIES, copies))) {
    if (batch.length > 0 && bytes + next.file.bytes > COPY_BYTES_AT_ONCE) break;
    batch.push(next);
    bytes += next.file.bytes;
  }
  return batch;
}

/**
 * Copies the next files in artifact id order, a page of artifacts at a time, while time and `budget` last; true
 * once there are none left. Each artifact's row goes in before its first copy, so purging it finds every copy.
 */
async function copyFiles(
  config: Config,
  row: ExportRow,
  progress: Progress,
  save: () => Promise<void>,
  deadline: number,
  budget: CopyBudget
): Promise<boolean> {
  const { store, blobs } = config;
  const spent = () => Date.now() >= deadline || budget.copies <= 0;
  while (!spent()) {
    const resumed = progress.current;
    // WHY: one this export began stays in it, deleted since or not, so its row never names an artifact without copies.
    const page = await store.query<{ id: string; current_version: number }>(
      `SELECT a.id, a.current_version FROM artifacts a WHERE a.organization_id = ? AND a.id > ? AND a.purged_at IS NULL
         AND ((a.deleted_at IS NULL AND a.taken_down_at IS NULL) OR EXISTS (SELECT 1 FROM export_items i WHERE i.export_id = ? AND i.artifact_id = a.id))
       ORDER BY a.id LIMIT ?`,
      [row.organization_id, resumed?.artifact_id ?? progress.after ?? "", row.id, ARTIFACTS_PER_PAGE]
    );
    const targets: NonNullable<Progress["current"]>[] = [...(resumed ? [resumed] : []), ...page.map((artifact) => ({ artifact_id: artifact.id, through: artifact.current_version }))];
    if (targets.length === 0) return true;
    await store.batch(
      insertRows(
        "export_items",
        ["export_id", "artifact_id", "through_version"],
        targets.map((target) => [row.id, target.artifact_id, target.through]),
        " ON CONFLICT (export_id, artifact_id) DO NOTHING"
      )
    );
    for (const target of targets) {
      progress.current = target;
      const pending = (await uploadsOf(store, target.artifact_id, target.through))
        .flatMap((upload) => upload.files.map((file) => ({ version: upload.version, path: file.path, from: `${upload.prefix}/${file.path}`, file })))
        .filter((file) => after(file, target));
      for (let start = 0; start < pending.length; ) {
        if (spent()) {
          await save();
          return false;
        }
        const batch = nextBatch(pending, start, budget.copies);
        // WHY: counted only once the whole batch is in, so a batch that fails and runs again counts nothing twice.
        const copied = await Promise.all(
          batch.map(async ({ version, path, from, file }) => {
            const object = await blobs.get(from);
            if (!object) return { missing: { artifact_id: target.artifact_id, version, path, reason: "missing from the file store" } };
            await blobs.put(`${prefixOf(row)}${filePath(target.artifact_id, version, path)}`, new Uint8Array(await object.arrayBuffer()), file.content_type);
            return { bytes: file.bytes };
          })
        );
        for (const outcome of copied) {
          if (outcome.missing) progress.missing.push(outcome.missing);
          else progress.files++;
          progress.bytes += outcome.bytes ?? 0;
        }
        if (progress.missing.length > MAX_SKIPPED) throw new TooManyMissing(`More than ${MAX_SKIPPED} files are missing from the file store`);
        budget.copies -= batch.length;
        start += batch.length;
        const last = batch[batch.length - 1];
        target.version = last.version;
        target.path = last.path;
      }
      progress.after = target.artifact_id;
      progress.artifacts++;
      delete progress.current;
    }
    await save();
  }
  return false;
}

type CopiedRow = {
  id: string;
  title: string;
  description: string;
  visibility: Visibility;
  public_mode: PublicMode;
  is_template: number;
  comments_mode: string | null;
  owner_id: string;
  project_id: string | null;
  current_version: number;
  created_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
  organization_id: string | null;
  deleted_at: string | null;
  taken_down_at: string | null;
  /** Absent before migration 0025. */
  state_read?: StateRule | null;
  state_write?: StateRule | null;
  /** Absent before migration 0036. */
  state_local_storage?: StateScope | null;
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
  surface: Surface | null;
  provenance: string | null;
  restored_from: number | null;
  forked_from: string | null;
};

/** What a version declared, all of it for staff and otherwise only the agent and model, as reading it shows. */
function declared(stored: string | null, full: boolean): Provenance | null {
  const provenance = readStoredProvenance(stored);
  if (!provenance || full) return provenance;
  const shown: Provenance = {};
  if (provenance.agent) shown.agent = provenance.agent;
  if (provenance.model) shown.model = provenance.model;
  return Object.keys(shown).length ? shown : null;
}

/** Parents before children, so an import always has a project's parent first. */
function parentsFirst(projects: ManifestProject[]): ManifestProject[] {
  const byID = new Map(projects.map((project) => [project.id, project]));
  const depth = (project: ManifestProject): number => {
    let level = 0;
    for (let parent = project.parent_id && byID.get(project.parent_id); parent && level < MAX_DEPTH; parent = parent.parent_id && byID.get(parent.parent_id)) level++;
    return level;
  };
  return projects.map((project) => ({ project, level: depth(project) })).sort((a, b) => a.level - b.level || (a.project.id < b.project.id ? -1 : 1)).map(({ project }) => project);
}

/** Events about the organization since `since`, oldest first, at most MAX_EVENTS: those the audit log holds under it. */
async function eventsOf(config: Config, row: ExportRow): Promise<{ events: ManifestEvent[]; truncated: boolean }> {
  const rows = await config.store.query<Record<string, unknown>>(
    `SELECT e.* FROM events e WHERE e.organization_id = ?${row.since ? " AND e.at >= ?" : ""} ORDER BY e.id LIMIT ?`,
    [row.organization_id, ...(row.since ? [row.since] : []), MAX_EVENTS + 1]
  );
  const full = row.full_provenance === 1;
  const events = rows.slice(0, MAX_EVENTS).map((event) => {
    const detail = JSON.parse(String(event.detail)) as Record<string, unknown>;
    if (!full && detail.provenance) detail.provenance = declared(JSON.stringify(detail.provenance), false);
    return { ...event, detail } as ManifestEvent;
  });
  return { events, truncated: rows.length > MAX_EVENTS };
}

type ProjectRow = Omit<ManifestProject, "is_template" | "general" | "review"> & { is_template: number; review?: string | null };
type CommentRow = Omit<ManifestComment, "anchor" | "internal" | "external"> & { anchor: string | null; internal: number; external: number };
type StateRow = Omit<ManifestState, "owner_id" | "data"> & { owner_id: string; data: string };

/**
 * The manifest of what was copied, as it is now: an artifact deleted, taken down or moved away since is dropped
 * with its copies, and a file the store had lost is left out of its versions and named in skipped.
 */
async function finishExport(config: Config, row: ExportRow, progress: Progress): Promise<void> {
  const { store } = config;
  // Migration 0025 comes after the exports' own, so a database may have exports and no saved state yet.
  const [saved, localStorage] = await Promise.all([store.hasTable("artifact_state"), store.hasColumn("artifacts", "state_local_storage")]);
  const copied = await store.query<CopiedRow>(
    `SELECT a.id, a.title, a.description, a.visibility, a.public_mode, a.is_template, a.comments_mode, a.owner_id, a.project_id, a.created_by, a.created_at,
       a.updated_by, a.updated_at, a.organization_id, a.deleted_at, a.taken_down_at, i.through_version AS current_version${saved ? ", a.state_read, a.state_write" : ""}${localStorage ? ", a.state_local_storage" : ""}
     FROM export_items i JOIN artifacts a ON a.id = i.artifact_id WHERE i.export_id = ? ORDER BY a.id`,
    [row.id]
  );
  const now = new Date().toISOString();
  const versionRows = await store.query<VersionRow>(
    `SELECT v.artifact_id, v.version, v.title, v.blob_prefix, v.files, v.bytes, v.message, v.created_by, v.on_behalf_of, v.created_at, v.surface, v.provenance, v.restored_from,
       v.forked_from
     FROM export_items i JOIN versions v ON v.artifact_id = i.artifact_id AND v.version <= i.through_version
     WHERE i.export_id = ? ORDER BY v.artifact_id, v.version`,
    [row.id]
  );
  const full = row.full_provenance === 1;
  const missing = new Set(progress.missing.map((file) => fileKey(file.artifact_id, file.version ?? 0, file.path ?? "")));
  const versionsOf = new Map<string, ManifestVersion[]>();
  const firstWith = new Map<string, number>();
  const unreadable = new Map<string, number>();
  for (const version of versionRows) {
    const shared = `${version.artifact_id} ${version.blob_prefix}`;
    if (!firstWith.has(shared)) firstWith.set(shared, version.version);
    const filesVersion = firstWith.get(shared) ?? version.version;
    const stored = JSON.parse(version.files) as FileEntry[];
    const files = stored.filter((file) => !missing.has(fileKey(version.artifact_id, filesVersion, file.path)));
    if (!files.some((file) => file.path === ENTRY_FILE) && !unreadable.has(version.artifact_id)) unreadable.set(version.artifact_id, version.version);
    const list = versionsOf.get(version.artifact_id) ?? [];
    list.push({
      version: version.version,
      title: version.title,
      message: version.message,
      bytes: files.length === stored.length ? version.bytes : files.reduce((sum, file) => sum + file.bytes, 0),
      created_by: version.created_by,
      on_behalf_of: version.on_behalf_of,
      created_at: version.created_at,
      surface: version.surface,
      provenance: declared(version.provenance, full),
      restored_from: version.restored_from,
      forked_from: version.forked_from,
      files_version: filesVersion,
      files
    });
    versionsOf.set(version.artifact_id, list);
  }
  // WHY: an import takes no version without its index.html, so one that lost it leaves its artifact out, named in skipped.
  const live = copied.filter(
    (artifact) => artifact.deleted_at === null && artifact.taken_down_at === null && artifact.organization_id === row.organization_id && !unreadable.has(artifact.id)
  );
  const keep = new Set(live.map((artifact) => artifact.id));
  for (const dropped of copied.filter((artifact) => !keep.has(artifact.id))) {
    await deleteBlobs(config, `${prefixOf(row)}files/${dropped.id}/`);
    await store.run("DELETE FROM export_items WHERE export_id = ? AND artifact_id = ?", [row.id, dropped.id]);
  }

  const reviewing = await reviewsEnabled(config);
  // Each artifact's live public link; recipients' links, which have labels, stay behind with their passwords.
  const limits = await limitsEnabled(config);
  const [liveLinks, projectRows, grantRows, favoriteRows, commentRows, stateRows, window, organization, members, left, entries] = await Promise.all([
    store.query<{ artifact_id: string; expires_at: string | null; password: number | boolean; max_uses: number | null }>(
      `SELECT l.artifact_id, l.expires_at, l.password_hash IS NOT NULL AS password, ${limits ? "l.max_uses" : "NULL AS max_uses"} FROM share_links l
       JOIN export_items i ON i.artifact_id = l.artifact_id WHERE i.export_id = ? AND ${liveSQL(limits, "l")}${limits ? " AND l.label IS NULL" : ""}`,
      [row.id, now]
    ),
    store.query<ProjectRow>(
      `SELECT id, parent_id, name, description, is_template, comments_mode, ${reviewing ? "review, " : ""}created_by, created_at, updated_at FROM projects WHERE organization_id = ? AND deleted_at IS NULL`,
      [row.organization_id]
    ),
    store.query<ManifestGrant>(
      `SELECT g.principal_id, g.resource_type, g.resource_id, g.role, g.expires_at, g.granted_by, g.created_at FROM grants g
       WHERE ${LIVE_GRANT} AND (
         (g.resource_type = 'org' AND g.resource_id = ?)
         OR (g.resource_type = 'project' AND g.resource_id IN (SELECT id FROM projects WHERE organization_id = ? AND deleted_at IS NULL))
         OR (g.resource_type = 'artifact' AND g.resource_id IN (SELECT artifact_id FROM export_items WHERE export_id = ?)))
       ORDER BY g.created_at, g.id`,
      [now, row.organization_id, row.organization_id, row.id]
    ),
    store.query<ManifestFavorite>(
      `SELECT f.principal_id, f.resource_type, f.resource_id, f.created_at FROM favorites f
       WHERE (f.resource_type = 'artifact' AND f.resource_id IN (SELECT artifact_id FROM export_items WHERE export_id = ?))
         OR (f.resource_type = 'project' AND f.resource_id IN (SELECT id FROM projects WHERE organization_id = ? AND deleted_at IS NULL))
       ORDER BY f.created_at, f.principal_id, f.resource_id`,
      [row.id, row.organization_id]
    ),
    store.query<CommentRow>(
      `SELECT c.id, c.artifact_id, c.version, c.parent_id, c.author_id, c.body, c.anchor, c.internal, c.external, c.resolved_at, c.resolved_by, c.created_at,
         c.updated_at FROM comments c JOIN export_items i ON i.artifact_id = c.artifact_id
       WHERE i.export_id = ? AND c.deleted_at IS NULL ORDER BY c.created_at, c.id`,
      [row.id]
    ),
    saved
      ? store.query<StateRow>(
          `SELECT s.artifact_id, s.owner_id, s.collection, s.doc_id, s.data, s.version, s.created_by, s.created_at, s.updated_by, s.updated_at
           FROM artifact_state s JOIN export_items i ON i.artifact_id = s.artifact_id WHERE i.export_id = ? ORDER BY s.artifact_id, s.owner_id, s.collection, s.doc_id`,
          [row.id]
        )
      : [],
    row.include_events === 1 ? eventsOf(config, row) : null,
    store.first<{ name: string; settings: string }>("SELECT name, settings FROM organizations WHERE id = ?", [row.organization_id]),
    store.query<{ principal_id: string; role: string; removed_at: string | null }>(
      "SELECT principal_id, role, removed_at FROM organization_members WHERE organization_id = ? ORDER BY created_at, principal_id",
      [row.organization_id]
    ),
    store.query<{ id: string; deleted_at: string | null }>(
      `SELECT id, deleted_at FROM artifacts WHERE organization_id = ? AND ((deleted_at IS NOT NULL AND purged_at IS NULL) OR (deleted_at IS NULL AND taken_down_at IS NOT NULL)) ORDER BY id`,
      [row.organization_id]
    ),
    exportedEntries(store, row.id)
  ]);

  const linkOf = new Map(
    liveLinks.map((link) => [link.artifact_id, { expires_at: link.expires_at, password: Boolean(link.password), max_uses: link.max_uses === null ? null : Number(link.max_uses) }])
  );
  const artifacts: ManifestArtifact[] = live.map((artifact) => ({
    id: artifact.id,
    title: artifact.title,
    description: artifact.description,
    visibility: artifact.visibility,
    public_mode: artifact.public_mode,
    share_link: linkOf.get(artifact.id) ?? null,
    is_template: artifact.is_template === 1,
    comments_mode: artifact.comments_mode,
    state: stateRulesOf(artifact),
    entry: entries.get(artifact.id) ?? null,
    owner_id: artifact.owner_id,
    project_id: artifact.project_id,
    current_version: artifact.current_version,
    created_by: artifact.created_by,
    created_at: artifact.created_at,
    updated_by: artifact.updated_by,
    updated_at: artifact.updated_at,
    versions: versionsOf.get(artifact.id) ?? []
  }));
  const projects = parentsFirst(
    projectRows.map(({ review, ...project }) => ({
      ...project,
      is_template: project.is_template === 1,
      general: isDefault({ id: project.id, organization_id: row.organization_id }),
      ...(reviewing ? { review: storedReviewKinds(review) } : {})
    }))
  );
  const grants = grantRows.filter((grant) => grant.resource_type !== "artifact" || keep.has(grant.resource_id));
  const threads = new Set(commentRows.filter((comment) => comment.parent_id === null && keep.has(comment.artifact_id)).map((comment) => comment.id));
  const comments: ManifestComment[] = commentRows
    .filter((comment) => (comment.parent_id === null ? threads.has(comment.id) : threads.has(comment.parent_id)))
    .sort((a, b) => Number(a.parent_id !== null) - Number(b.parent_id !== null))
    .map((comment) => ({
      ...comment,
      anchor: typeof comment.anchor === "string" ? (JSON.parse(comment.anchor) as unknown) : null,
      internal: comment.internal === 1,
      external: comment.external === 1
    }));
  // WHY: someone's own area is theirs alone, so it leaves with the organization only when they are one of its members.
  const memberIDs = new Set(members.filter((member) => member.removed_at === null).map((member) => member.principal_id));
  const state: ManifestState[] = stateRows
    .filter((document) => keep.has(document.artifact_id) && (document.owner_id === "" || memberIDs.has(document.owner_id)))
    .map((document) => ({ ...document, owner_id: document.owner_id || null, data: parseJsonExact(document.data) }));

  const referenced = new Set<string>();
  const refer = (id: string | null | undefined) => id && referenced.add(id);
  for (const artifact of artifacts) {
    [artifact.owner_id, artifact.created_by, artifact.updated_by, artifact.entry?.verified_by].forEach(refer);
    for (const version of artifact.versions) [version.created_by, version.on_behalf_of].forEach(refer);
  }
  for (const project of projects) refer(project.created_by);
  for (const grant of grants) [grant.principal_id, grant.granted_by].forEach(refer);
  for (const member of members) refer(member.principal_id);
  for (const comment of comments) [comment.author_id, comment.resolved_by].forEach(refer);
  for (const document of state) [document.owner_id, document.created_by, document.updated_by].forEach(refer);
  for (const event of window?.events ?? []) [event.actor_id, event.on_behalf_of as string | null].forEach(refer);
  // WHY: a star names no one new, so starring a public page tells the organization nothing about a stranger.
  const favorites = favoriteRows.filter((favorite) => (favorite.resource_type !== "artifact" || keep.has(favorite.resource_id)) && referenced.has(favorite.principal_id));
  const found = await principalsByID(store, referenced);
  const sponsors = new Set([...found.values()].map((principal) => principal.sponsor_id).filter((id): id is string => !!id && !found.has(id)));
  for (const [id, sponsor] of await principalsByID(store, sponsors)) found.set(id, sponsor);
  const principals: ManifestPrincipal[] = [...found.values()]
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((principal) => ({
      id: principal.id,
      kind: principal.kind,
      email: principal.email,
      name: principal.name,
      agent_type: principal.agent_type ?? null,
      sponsor_id: principal.sponsor_id ?? null,
      disabled: principal.disabled_at !== null
    }));

  const manifest: Manifest = {
    format: EXPORT_FORMAT,
    format_version: EXPORT_FORMAT_VERSION,
    export_id: row.id,
    exported_at: now,
    source: { app_origin: config.appOrigin },
    organization: { id: row.organization_id, name: organization?.name ?? null, settings: organization ? (JSON.parse(organization.settings) as Record<string, unknown>) : null },
    principals,
    members,
    projects,
    artifacts,
    grants,
    favorites,
    comments,
    state,
    events: window?.events ?? null,
    events_window: window ? { since: row.since, truncated: window.truncated } : null,
    skipped: [
      ...left.slice(0, MAX_SKIPPED).map((artifact) => ({ artifact_id: artifact.id, reason: artifact.deleted_at ? "in the trash" : "taken down" })),
      ...[...unreadable].map(([artifactID, version]) => ({ artifact_id: artifactID, version, reason: `version ${version} lost its ${ENTRY_FILE} from the file store` })),
      ...progress.missing.filter((file) => keep.has(file.artifact_id))
    ],
    counts: countsOf(artifacts)
  };
  await config.blobs.put(`${prefixOf(row)}${MANIFEST_FILE}`, new TextEncoder().encode(JSON.stringify(manifest)), "application/json");
}

/** Takes artifacts out of a finished export's manifest, with their grants, favorites, comments, saved state, skips and counts, and adds `skipped`. */
async function dropFromManifest(config: Config, key: string, artifactIDs: Set<string>, skipped: Skipped[] = []): Promise<void> {
  const object = await config.blobs.get(key);
  if (!object) return;
  const manifest = parseJsonExact<Manifest>(new TextDecoder().decode(await object.arrayBuffer()));
  const artifacts = manifest.artifacts.filter((artifact) => !artifactIDs.has(artifact.id));
  if (artifacts.length === manifest.artifacts.length) return;
  const trimmed: Manifest = {
    ...manifest,
    artifacts,
    grants: manifest.grants.filter((grant) => grant.resource_type !== "artifact" || !artifactIDs.has(grant.resource_id)),
    favorites: manifest.favorites.filter((favorite) => favorite.resource_type !== "artifact" || !artifactIDs.has(favorite.resource_id)),
    comments: manifest.comments.filter((comment) => !artifactIDs.has(comment.artifact_id)),
    ...(manifest.state ? { state: manifest.state.filter((document) => !artifactIDs.has(document.artifact_id)) } : {}),
    skipped: [...manifest.skipped.filter((entry) => !artifactIDs.has(entry.artifact_id)), ...skipped],
    counts: countsOf(artifacts)
  };
  await config.blobs.put(key, new TextEncoder().encode(JSON.stringify(trimmed)), "application/json");
}

/**
 * Removes the files a purged artifact left in exports; false when `deadline` came first, so the purge tries
 * again. The export job then takes it out of their manifests.
 */
export async function removeExportCopies(config: Config, artifactID: string, deadline: number): Promise<boolean> {
  if (!(await transfersEnabled(config.store))) return true;
  const copies = await config.store.query<{ id: string; organization_id: string }>(
    "SELECT e.id, e.organization_id FROM export_items i JOIN exports e ON e.id = i.export_id WHERE i.artifact_id = ? AND e.purged_at IS NULL",
    [artifactID]
  );
  for (const copy of copies) {
    if (!(await deleteBlobs(config, `${prefixOf(copy)}files/${artifactID}/`, deadline)).done) return false;
  }
  return true;
}

/**
 * Takes the artifacts purged or taken down since out of each finished export's manifest, one rewrite an export,
 * with the copies of those taken down; how many it rewrote.
 */
async function trimManifests(config: Config, deadline: number): Promise<number> {
  const { store } = config;
  const gone = await store.query<{ export_id: string; organization_id: string; manifest_key: string; artifact_id: string; taken_down_at: string | null }>(
    `SELECT i.export_id, e.organization_id, e.manifest_key, i.artifact_id, a.taken_down_at FROM export_items i JOIN exports e ON e.id = i.export_id JOIN artifacts a ON a.id = i.artifact_id
     WHERE e.status = 'done' AND e.purged_at IS NULL AND ((a.purged_at IS NOT NULL AND a.purged_at NOT LIKE 'claiming:%') OR a.taken_down_at IS NOT NULL) ORDER BY i.export_id`
  );
  const byExport = new Map<string, { key: string; organizationID: string; ids: string[]; takenDown: string[] }>();
  for (const item of gone) {
    const entry = byExport.get(item.export_id) ?? { key: item.manifest_key, organizationID: item.organization_id, ids: [], takenDown: [] };
    entry.ids.push(item.artifact_id);
    if (item.taken_down_at) entry.takenDown.push(item.artifact_id);
    byExport.set(item.export_id, entry);
  }
  let trimmed = 0;
  for (const [exportID, { key, organizationID, ids, takenDown }] of byExport) {
    if (Date.now() >= deadline) break;
    let removed = true;
    for (const id of takenDown) removed = removed && (await deleteBlobs(config, `${prefixOf({ id: exportID, organization_id: organizationID })}files/${id}/`, deadline)).done;
    if (!removed) break;
    await dropFromManifest(config, key, new Set(ids), takenDown.map((id) => ({ artifact_id: id, reason: "taken down" })));
    await store.batch(chunks(ids, IN_LIST).map((slice) => statement(`DELETE FROM export_items WHERE export_id = ? AND artifact_id IN (${marks(slice)})`, [exportID, ...slice])));
    trimmed++;
  }
  return trimmed;
}

/** Removes the files of exports seven days old, and of failed ones at once, up to 20 a run. */
async function purgeExports(config: Config, now: Date, deadline: number): Promise<number> {
  const { store } = config;
  const due = await store.query<{ id: string; organization_id: string; status: string; progress: string }>(
    "SELECT id, organization_id, status, progress FROM exports WHERE purged_at IS NULL AND (created_at <= ? OR status = 'failed') ORDER BY created_at LIMIT 20",
    [new Date(now.getTime() - EXPORT_DAYS * DAY_MS).toISOString()]
  );
  let purged = 0;
  for (const row of due) {
    if (Date.now() >= deadline) break;
    const removal = await deleteBlobs(config, prefixOf(row), deadline);
    if (!removal.done) break;
    await store.batch([
      statement(
        `UPDATE exports SET purged_at = ?, claimed_until = NULL, progress = ?,
           error = CASE WHEN status = 'running' THEN 'It did not finish within ${EXPORT_DAYS} days' ELSE error END,
           status = CASE WHEN status = 'running' THEN 'failed' ELSE status END
         WHERE id = ?`,
        [now.toISOString(), JSON.stringify({ ...JSON.parse(row.progress), missing: [] }), row.id]
      ),
      statement("DELETE FROM export_items WHERE export_id = ?", [row.id])
    ]);
    purged++;
  }
  return purged;
}

/**
 * The scheduled share of exports: expire what is due, take what the purge removed out of manifests, then carry
 * on with the ones running, oldest first, sharing one step's copies between them.
 */
export async function runExports(config: Config, now: Date, deadline: number): Promise<Record<string, unknown>> {
  if (!(await transfersEnabled(config.store))) return { skipped: "migration 0021_exports.sql is not applied" };
  const purged = await purgeExports(config, now, deadline);
  const trimmed = await trimManifests(config, deadline);
  const running = await config.store.query<{ id: string }>("SELECT id FROM exports WHERE status = 'running' ORDER BY created_at LIMIT 10");
  const budget: CopyBudget = { copies: COPIES_PER_STEP };
  for (const { id } of running) {
    if (Date.now() >= deadline || budget.copies <= 0) break;
    await advanceExport(config, id, deadline, budget);
  }
  return { purged, trimmed, running: running.length };
}

export const EXPORTS: Job = { name: "exports", budgetMs: 30_000, run: runExports };

const DOWNLOAD_PATH = /^(manifest\.json|files\/[\w-]+\/\d+\/[\w.@+~-]+(?:\/[\w.@+~-]+)*)$/;

/**
 * A file of an export, on the content host, through a link get_export made: for one person, for a day, and
 * only while they may still export the organization, which every request checks again. It always downloads.
 */
export async function handleExportDownload(config: Config, request: Request, token: string, path: string): Promise<Response> {
  const grant = await readToken(config.signingKey, "export", token, 3);
  if (!grant || !DOWNLOAD_PATH.test(path) || path.split("/").some((segment) => segment === "." || segment === "..")) return plain(404, "Not found");
  const [exportID, principalID, keyID] = grant;
  if (!(await transfersEnabled(config.store))) return plain(404, "Not found");
  const [row, caller] = await Promise.all([getExportRow(config.store, exportID), linkHolder(config, request, principalID, keyID)]);
  if (!row || row.status !== "done") return plain(404, "Not found");
  if (row.purged_at) return plain(410, "This export expired");
  if (!caller) return plain(404, "Not found");
  try {
    await authorize(config, caller, "export", { type: "org", id: row.organization_id }, { unseen: notFound("export") });
    if (row.full_provenance === 1 && caller.role !== "staff") return plain(404, "Not found");
  } catch (error) {
    if (error instanceof HTTPError) return plain(404, "Not found");
    throw error;
  }
  const artifactID = path.startsWith("files/") ? path.split("/")[1] : null;
  if (artifactID) {
    const artifact = await config.store.first<{ taken_down_at: string | null }>("SELECT taken_down_at FROM artifacts WHERE id = ?", [artifactID]);
    if (!artifact || artifact.taken_down_at) return plain(404, "Not found");
  }
  const object = await config.blobs.get(`${prefixOf(row)}${path}`);
  if (!object) return plain(404, "Not found");
  if (request.method === "HEAD") await object.body.cancel();
  return new Response(request.method === "HEAD" ? null : object.body, {
    headers: {
      "content-type": path === MANIFEST_FILE ? "application/json; charset=utf-8" : "application/octet-stream",
      "content-disposition": `attachment; filename="${path.split("/").pop()}"`,
      "content-security-policy": "sandbox; default-src 'none'",
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff"
    }
  });
}

/**
 * Whom a download link was made for, as the key that asked for it would make them now, its scope and limits
 * included; none once that key is revoked or expired, or its holder or an agent's sponsor is disabled.
 */
async function linkHolder(config: Config, request: Request, principalID: string, keyID: string): Promise<Caller | null> {
  const { store } = config;
  const held = await getHolder(store, principalID);
  if (!held || held.principal.disabled_at) return null;
  const holder = held.principal;
  const sponsor = holder.kind === "agent" && holder.sponsor_id ? await getPrincipal(store, holder.sponsor_id) : null;
  if (holder.kind === "agent" && (!sponsor || sponsor.disabled_at)) return null;
  if (keyID === NO_KEY) return forRequest(config, buildCaller(config, holder, holder, "write", "rest", holder.organization_id, null, false, sponsor), request, held.memberships);
  const key = await store.first<{ id: string; name: string; scope: KeyScope; restrictions: string | null; quota_publishes_per_day: number | null }>(
    "SELECT id, name, scope, restrictions, quota_publishes_per_day FROM api_keys WHERE id = ? AND principal_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
    [keyID, principalID, new Date().toISOString()]
  );
  if (!key) return null;
  const restrictions = keyRestrictions(key.scope, key.restrictions);
  const callerKey = { id: key.id, name: key.name, quotaPublishesPerDay: key.quota_publishes_per_day ?? null, restrictions };
  return forRequest(config, buildCaller(config, holder, holder, restrictions.read_only ? "read" : "write", "rest", holder.organization_id, callerKey, false, sponsor), request, held.memberships);
}
