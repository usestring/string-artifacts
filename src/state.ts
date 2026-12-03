import { parseJsonExact } from "./exact_json";
import { allows, STATE_NOT_ENABLED, STATE_RULES, STATE_SCOPES, type StateRules, type StateScope } from "./access";
import { authorizeArtifact, stateRulesOf, type ArtifactAccess } from "./artifacts";
import type { Caller } from "./auth";
import { MAX_DOCUMENT_BYTES } from "./browser/messages";
import { STORAGE_COLLECTION, storageItem } from "./browser/storage_ids";
import type { Config } from "./config";
import { randomID, sha256Hex } from "./crypto_helpers";
import { decodeCursor, pageOf } from "./cursor";
import {
  addedDataFileStatements,
  assertDataFileSize,
  dataContent,
  dataFilesToAdd,
  dropBlob,
  MAX_DATA_FILES,
  parseDataPath,
  reachToWrite,
  savedDataFiles,
  storeDataBlobs,
  type ImportedDataFile,
  type SavedDataFile
} from "./data_files";
import { badRequest, conflict, gone, HTTPError, notEnabled, oneOf, tooLarge, tooManyRequests } from "./errors";
import { eventStatement, type EventGuard } from "./events";
import { formatBytes } from "./html";
import { displayName, type Principal } from "./identity";
import { insertRows, statement, type Statement, type Store, type Value } from "./store/store";

/** What one viewer's own area on one page may hold. */
export const MAX_PRIVATE_BYTES = 64 * 1024;
export const MAX_PRIVATE_DOCUMENTS = 100;
const COLLECTION = /^(?!\.+$)[\w.-]{1,64}$/;
const DOCUMENT_ID = /^(?!\.+$)[\w.-]{1,128}$/;
// WHY: a listing's cursor names where it stopped in this order, so a cursor from any other listing is refused.
const ORDER = "state";
const WRITE_ATTEMPTS = 3;

export function stateEnabled(config: Config): Promise<boolean> {
  return config.store.hasTable("artifact_state");
}

async function assertStateEnabled(config: Config): Promise<void> {
  if (!(await stateEnabled(config))) throw notEnabled(STATE_NOT_ENABLED);
}

export const parseScope = (value: unknown): StateScope => (value === undefined || value === null || value === "" ? "shared" : oneOf(STATE_SCOPES, value, "scope"));

export function parseCollection(value: unknown): string {
  if (typeof value !== "string" || !COLLECTION.test(value)) throw badRequest("collection must be 1 to 64 letters, digits, _, . or -");
  return value;
}

export function parseDocumentID(value: unknown): string {
  if (typeof value !== "string" || !DOCUMENT_ID.test(value)) throw badRequest("doc_id must be 1 to 128 letters, digits, _, . or -");
  return value;
}

/**
 * The state setting update_artifact_settings takes: { read, write, local_storage }, which turns saved state on with a
 * field left out staying as it is, or { enabled: false }, which turns it off and is null here.
 */
export function parseStateSetting(value: unknown): Partial<StateRules> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw badRequest("state must be { read, write }, each editors, org or viewers, or { enabled: false } to turn saved state off");
  }
  const fields = value as Record<string, unknown>;
  const unknown = Object.keys(fields).find((field) => !["enabled", "read", "write", "local_storage"].includes(field));
  if (unknown !== undefined) throw badRequest(`state takes enabled, read, write and local_storage, not ${unknown}`);
  if (fields.enabled !== undefined && typeof fields.enabled !== "boolean") throw badRequest("state.enabled must be true or false");
  const rules: Partial<StateRules> = {
    ...(fields.read === undefined ? {} : { read: oneOf(STATE_RULES, fields.read, "state.read") }),
    ...(fields.write === undefined ? {} : { write: oneOf(STATE_RULES, fields.write, "state.write") }),
    ...(fields.local_storage === undefined ? {} : { local_storage: oneOf(STATE_SCOPES, fields.local_storage, "state.local_storage") })
  };
  if (fields.enabled !== false) return rules;
  if (Object.keys(rules).length > 0) throw badRequest("Turning saved state off takes no rules");
  return null;
}

/** The document as JSON and its size in UTF-8, once it fits. */
function encodeData(data: unknown): { json: string; bytes: number } {
  const json = data === undefined ? undefined : JSON.stringify(data);
  if (json === undefined) throw badRequest("data is required: any JSON value");
  const bytes = new TextEncoder().encode(json).length;
  if (bytes > MAX_DOCUMENT_BYTES) throw tooLarge(`A document is at most ${MAX_DOCUMENT_BYTES / 1024} KB of JSON, and this one is ${formatBytes(bytes)}`);
  return { json, bytes };
}

let lastMade = 0;

/** An id that sorts in the order it was made: the time in base 36, a millisecond on from the last one made, then random. */
function newDocumentID(): string {
  lastMade = Math.max(Date.now(), lastMade + 1);
  return `${lastMade.toString(36).padStart(9, "0")}${randomID("").slice(1, 13)}`;
}

export type StateWriter = { id: string; name: string; kind: Principal["kind"] };

export type StateDocument = {
  collection: string;
  id: string;
  scope: StateScope;
  data: unknown;
  /** How many writes it has had, from 1; expected_version names it to refuse overwriting a write made meanwhile. */
  version: number;
  bytes: number;
  created_at: string;
  updated_at: string;
  created_by: StateWriter;
  updated_by: StateWriter;
};

type StateRow = {
  artifact_id: string;
  owner_id: string;
  collection: string;
  doc_id: string;
  data: string;
  bytes: number;
  version: number;
  created_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
  creator_name: string;
  creator_email: string | null;
  creator_kind: Principal["kind"];
  updater_name: string;
  updater_email: string | null;
  updater_kind: Principal["kind"];
};

const STATE_SELECT = `SELECT s.*, c.name AS creator_name, c.email AS creator_email, c.kind AS creator_kind, u.name AS updater_name, u.email AS updater_email,
  u.kind AS updater_kind FROM artifact_state s JOIN principals c ON c.id = s.created_by JOIN principals u ON u.id = s.updated_by`;
const DOCUMENT = "artifact_id = ? AND owner_id = ? AND collection = ? AND doc_id = ?";
const SELECTED_DOCUMENT = `${STATE_SELECT} WHERE s.artifact_id = ? AND s.owner_id = ? AND s.collection = ? AND s.doc_id = ?`;
const LIVE = "EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND deleted_at IS NULL)";

function documentOf(row: StateRow): StateDocument {
  if (!Number.isSafeInteger(row.version)) throw badRequest("Saved state version exceeds the safe integer range");
  return {
    collection: row.collection,
    id: row.doc_id,
    scope: row.owner_id === "" ? "shared" : "private",
    data: parseJsonExact(row.data),
    version: row.version,
    bytes: row.bytes,
    created_at: row.created_at,
    updated_at: row.updated_at,
    created_by: { id: row.created_by, name: displayName(row.creator_name, row.creator_email, row.created_by), kind: row.creator_kind },
    updated_by: { id: row.updated_by, name: displayName(row.updater_name, row.updater_email, row.updated_by), kind: row.updater_kind }
  };
}

/** The saved state a call reaches: an artifact's shared collections, whose owner is '', or the caller's own area. */
type Reached = ArtifactAccess & { scope: StateScope; owner: string };

/**
 * The artifact once the caller may read or write the state `scope` names. A call from the page spends one of the
 * artifact's saved-state calls a minute; an agent's counts against its key's own limits instead, so a busy page
 * never locks out the agent acting on what it saved.
 */
async function reach(config: Config, caller: Caller, action: "state_read" | "state_write", artifactID: string, scope: StateScope): Promise<Reached> {
  await assertStateEnabled(config);
  const reached = await authorizeArtifact(config, caller, action, artifactID, { state: scope });
  await spend(config, caller, reached.artifact.id, action === "state_write");
  return { ...reached, scope, owner: scope === "private" ? caller.principal.id : "" };
}

async function spend(config: Config, caller: Caller, artifactID: string, writes: boolean): Promise<void> {
  if (caller.surface !== "browser") return;
  if (!(await config.rateLimits[writes ? "state_writes" : "state_reads"].limit(artifactID))) {
    throw tooManyRequests(`This artifact's saved state is over its per-minute limit for ${writes ? "writes" : "reads"}; wait a minute and try again`);
  }
}

export type StateUsage = { documents: number; bytes: number };

/**
 * One budget a write counts against: the rows `where` selects, at most `documents` of them and `bytes` in all.
 * `key` names it among an artifact's budgets: shared, private for every viewer's own area together, or the owner.
 */
type Area = { key: string; where: string; values: Value[]; documents: number; bytes: number; full: { documents: string; bytes: string } };

/**
 * The budgets of `owner`'s rows of an artifact: the shared collections for '', and for a viewer every viewer's own
 * area together and theirs, so viewers filling their own areas never take the room the shared collections need.
 */
function areasOf(config: Config, artifactID: string, owner: string): Area[] {
  const most = { documents: config.state.documents, bytes: config.state.bytes };
  if (owner === "") {
    return [
      {
        key: "shared",
        where: "artifact_id = ? AND owner_id = ''",
        values: [artifactID],
        ...most,
        full: {
          documents: `This artifact's shared collections hold their most, ${most.documents} documents; delete some first`,
          bytes: `This artifact's shared collections would pass their most, ${formatBytes(most.bytes)}; delete some first`
        }
      }
    ];
  }
  return [
    {
      key: "private",
      where: "artifact_id = ? AND owner_id <> ''",
      values: [artifactID],
      ...most,
      full: {
        documents: `Its viewers' own areas on this artifact hold their most, ${most.documents} documents in all`,
        bytes: `Its viewers' own areas on this artifact would pass their most, ${formatBytes(most.bytes)} in all`
      }
    },
    {
      key: owner,
      where: "artifact_id = ? AND owner_id = ?",
      values: [artifactID, owner],
      documents: MAX_PRIVATE_DOCUMENTS,
      bytes: MAX_PRIVATE_BYTES,
      full: {
        documents: `Your own area on this artifact holds its most, ${MAX_PRIVATE_DOCUMENTS} documents`,
        bytes: `Your own area on this artifact would pass its most, ${formatBytes(MAX_PRIVATE_BYTES)}`
      }
    }
  ];
}

async function usageOf(store: Store, area: Pick<Area, "where" | "values">): Promise<StateUsage> {
  const row = await store.first<{ documents: number; bytes: number | null }>(`SELECT COUNT(*) AS documents, SUM(bytes) AS bytes FROM artifact_state WHERE ${area.where}`, area.values);
  return { documents: Number(row?.documents ?? 0), bytes: Number(row?.bytes ?? 0) };
}

/** What an artifact's shared collections hold, for its admins' page. */
export function stateUsage(config: Config, artifactID: string): Promise<StateUsage> {
  return usageOf(config.store, areasOf(config, artifactID, "")[0]);
}

export type StateLimits = { document_bytes: number; bytes: number; documents: number; private_bytes: number; private_documents: number };

const limitsOf = (config: Config): StateLimits => ({
  document_bytes: MAX_DOCUMENT_BYTES,
  bytes: config.state.bytes,
  documents: config.state.documents,
  private_bytes: MAX_PRIVATE_BYTES,
  private_documents: MAX_PRIVATE_DOCUMENTS
});

export type StateQuery = { artifactID: string; scope: StateScope; collection?: string; limit: number; cursor?: string };

type DocumentPage = { documents: StateDocument[]; next_cursor: string | null };

async function documentsOf(store: Store, reached: Reached, query: StateQuery): Promise<DocumentPage> {
  const clauses = ["s.artifact_id = ?", "s.owner_id = ?"];
  const values: Value[] = [reached.artifact.id, reached.owner];
  if (query.collection !== undefined) {
    clauses.push("s.collection = ?");
    values.push(query.collection);
  }
  if (query.cursor) {
    const [collection, id] = decodeCursor(query.cursor, ORDER);
    clauses.push("(s.collection > ? OR (s.collection = ? AND s.doc_id > ?))");
    values.push(collection, collection, id);
  }
  const rows = await store.query<StateRow>(`${STATE_SELECT} WHERE ${clauses.join(" AND ")} ORDER BY s.collection, s.doc_id LIMIT ?`, [...values, query.limit + 1]);
  const { page, next_cursor } = pageOf(rows, query.limit, (row) => [row.collection, row.doc_id], ORDER);
  return { documents: page.map(documentOf), next_cursor };
}

/** The documents of the shared collections, or of the caller's own area, by collection and then id: what the page's script lists. */
export async function listStateDocuments(config: Config, caller: Caller, query: StateQuery): Promise<DocumentPage> {
  return documentsOf(config.store, await reach(config, caller, "state_read", query.artifactID, query.scope), query);
}

export type StateListing = DocumentPage & {
  artifact_id: string;
  scope: StateScope;
  /** Who besides its editors reads and writes its shared collections; null while saved state is off. */
  state: StateRules | null;
  collections: { name: string; documents: number; bytes: number }[];
  /** What the scope listed holds in all, and the most it may: the shared collections, or the caller's own area. */
  usage: StateUsage & { limits: { documents: number; bytes: number } };
  untrusted: true;
};

/** listStateDocuments with each collection's size and how full the scope is, for agents. */
export async function listState(config: Config, caller: Caller, query: StateQuery): Promise<StateListing> {
  const reached = await reach(config, caller, "state_read", query.artifactID, query.scope);
  const { store } = config;
  const area = areasOf(config, reached.artifact.id, reached.owner).at(-1) as Area;
  const [page, collections, usage] = await Promise.all([
    documentsOf(store, reached, query),
    store.query<{ name: string; documents: number; bytes: number }>(
      "SELECT collection AS name, COUNT(*) AS documents, SUM(bytes) AS bytes FROM artifact_state WHERE artifact_id = ? AND owner_id = ? GROUP BY collection ORDER BY collection",
      [reached.artifact.id, reached.owner]
    ),
    usageOf(store, area)
  ]);
  return {
    artifact_id: reached.artifact.id,
    scope: reached.scope,
    state: stateRulesOf(reached.artifact),
    collections: collections.map((row) => ({ name: row.name, documents: Number(row.documents), bytes: Number(row.bytes) })),
    ...page,
    usage: { ...usage, limits: { documents: area.documents, bytes: area.bytes } },
    untrusted: true
  };
}

export type DocumentRef = { artifactID: string; scope: StateScope; collection: string; docID: string };

export type ReadDocument = { artifact_id: string; scope: StateScope; collection: string; doc_id: string; document: StateDocument | null; untrusted: true };

export async function readState(config: Config, caller: Caller, ref: DocumentRef): Promise<ReadDocument> {
  const reached = await reach(config, caller, "state_read", ref.artifactID, ref.scope);
  const row = await config.store.first<StateRow>(SELECTED_DOCUMENT, [reached.artifact.id, reached.owner, ref.collection, ref.docID]);
  return { artifact_id: reached.artifact.id, scope: reached.scope, collection: ref.collection, doc_id: ref.docID, document: row ? documentOf(row) : null, untrusted: true };
}

const versionConflict = (version: number) =>
  conflict(version === 0 ? "This document does not exist (version 0); read it again before writing" : `This document is at version ${version}; read it again before writing`);

/** The guard under which a write's event is recorded: the document as that write leaves it. */
const writtenAs = (key: Value[], version: number, now: string, by: string): EventGuard => ({
  sql: `EXISTS (SELECT 1 FROM artifact_state WHERE ${DOCUMENT} AND version = ? AND updated_at = ? AND updated_by = ?)`,
  values: [...key, version, now, by]
});

/** What a write may add without passing its areas' limits, as SQL its own statement checks; `before` is the bytes of the document it replaces. */
function roomFor(areas: Area[], bytes: number, before: number | null): { sql: string; values: Value[] } {
  const checks = areas.flatMap((area) => [
    { sql: `(SELECT COALESCE(SUM(bytes), 0) FROM artifact_state WHERE ${area.where}) + ? <= ?`, values: [...area.values, bytes - (before ?? 0), area.bytes] },
    ...(before === null ? [{ sql: `(SELECT COUNT(*) FROM artifact_state WHERE ${area.where}) < ?`, values: [...area.values, area.documents] }] : [])
  ]);
  return { sql: checks.map((check) => check.sql).join(" AND "), values: checks.flatMap((check) => check.values) };
}

/** Why a write that changed nothing did not land, when it was not that another write came first: a limit, or the artifact deleted meanwhile. */
async function refusedWrite(config: Config, artifactID: string, areas: Area[], bytes: number, before: number | null): Promise<HTTPError | null> {
  const { store } = config;
  if (!(await store.first(`SELECT 1 AS live WHERE ${LIVE}`, [artifactID]))) return gone("This artifact was deleted");
  for (const area of areas) {
    const used = await usageOf(store, area);
    if (before === null && used.documents >= area.documents) return tooLarge(area.full.documents);
    if (used.bytes + bytes - (before ?? 0) > area.bytes) return tooLarge(area.full.bytes);
  }
  return null;
}

export type StateWrite = DocumentRef & { data: unknown; expectedVersion?: number };
export type StateWriteInput = Omit<StateWrite, "docID"> & { docID?: string };
export type WrittenDocument = { artifact_id: string; created: boolean; document: StateDocument };

/**
 * Creates or replaces a document whole; without docID it adds one with a new id. expectedVersion refuses to
 * overwrite a write made meanwhile, 0 for a document that must not exist yet. Each write is an event, without
 * the data.
 */
export async function writeState(config: Config, caller: Caller, input: StateWriteInput): Promise<WrittenDocument> {
  const { json, bytes } = encodeData(input.data);
  const reached = await reach(config, caller, "state_write", input.artifactID, input.scope);
  const { store } = config;
  const id = reached.artifact.id;
  const docID = input.docID ?? newDocumentID();
  const key: Value[] = [id, reached.owner, input.collection, docID];
  const by = caller.principal.id;
  const areas = areasOf(config, id, reached.owner);
  const detail = { collection: input.collection, doc_id: docID, scope: reached.scope, bytes };
  // WHY: Postgres reads each statement of a batch afresh, so taking the artifact's row first queues every other write
  // to its saved state behind this one, whose limits then count what they wrote; D1 and SQLite run one batch at a time.
  const queue = statement("UPDATE artifacts SET current_version = current_version WHERE id = ?", [id]);
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const existing = await store.first<{ version: number; bytes: number }>(`SELECT version, bytes FROM artifact_state WHERE ${DOCUMENT}`, key);
    if (input.expectedVersion !== undefined && (existing?.version ?? 0) !== input.expectedVersion) throw versionConflict(existing?.version ?? 0);
    const before = existing?.bytes ?? null;
    const room = roomFor(areas, bytes, before);
    const now = new Date().toISOString();
    const version = (existing?.version ?? 0) + 1;
    if (!Number.isSafeInteger(version)) throw badRequest("Saved state version exceeds the safe integer range");
    const write: Statement = existing
      ? statement(`UPDATE artifact_state SET data = ?, bytes = ?, version = ?, updated_by = ?, updated_at = ? WHERE ${DOCUMENT} AND version = ? AND ${LIVE} AND ${room.sql}`, [
          json,
          bytes,
          version,
          by,
          now,
          ...key,
          existing.version,
          id,
          ...room.values
        ])
      : statement(
          `INSERT INTO artifact_state (artifact_id, owner_id, collection, doc_id, data, bytes, version, created_by, created_at, updated_by, updated_at)
           SELECT ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM artifact_state WHERE ${DOCUMENT}) AND ${LIVE} AND ${room.sql}`,
          [...key, json, bytes, by, now, by, now, ...key, id, ...room.values]
        );
    let changes = 0;
    try {
      [, { changes }] = await store.batch([queue, write, eventStatement(caller, "state.write", id, { ...detail, version }, now, writtenAs(key, version, now, by))]);
    } catch (error) {
      // WHY: on Postgres two inserts of one new document can both pass NOT EXISTS; the second loses here and reads it again.
      if (!store.isUniqueViolation(error, "artifact_state")) throw error;
    }
    if (changes > 0) {
      const row = await store.first<StateRow>(SELECTED_DOCUMENT, key);
      if (!row) throw new Error(`state document ${docID} missing right after a write`);
      return { artifact_id: id, created: !existing, document: documentOf(row) };
    }
    const refused = await refusedWrite(config, id, areas, bytes, before);
    if (refused) throw refused;
  }
  throw conflict("This document kept changing while it was being saved; try again");
}

export type StateDelete = DocumentRef & { expectedVersion?: number };
export type DeletedDocument = { artifact_id: string; scope: StateScope; collection: string; doc_id: string; deleted: boolean };

/** Deletes a document; one that is not there changes nothing. */
export async function deleteState(config: Config, caller: Caller, input: StateDelete): Promise<DeletedDocument> {
  const reached = await reach(config, caller, "state_write", input.artifactID, input.scope);
  const { store } = config;
  const key: Value[] = [reached.artifact.id, reached.owner, input.collection, input.docID];
  const done = (deleted: boolean): DeletedDocument => ({ artifact_id: reached.artifact.id, scope: reached.scope, collection: input.collection, doc_id: input.docID, deleted });
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const existing = await store.first<{ version: number }>(`SELECT version FROM artifact_state WHERE ${DOCUMENT}`, key);
    if (input.expectedVersion !== undefined && (existing?.version ?? 0) !== input.expectedVersion) throw versionConflict(existing?.version ?? 0);
    if (!existing) return done(false);
    const now = new Date().toISOString();
    const at = { sql: `${DOCUMENT} AND version = ?`, values: [...key, existing.version] };
    const [, removed] = await store.batch([
      eventStatement(caller, "state.delete", reached.artifact.id, { collection: input.collection, doc_id: input.docID, scope: reached.scope, version: existing.version }, now, {
        sql: `EXISTS (SELECT 1 FROM artifact_state WHERE ${at.sql})`,
        values: at.values
      }),
      statement(`DELETE FROM artifact_state WHERE ${at.sql}`, at.values)
    ]);
    if (removed.changes > 0) return done(true);
  }
  throw conflict("This document kept changing while it was being deleted; try again");
}

/** A saved document as an export carries it. Who wrote it stays behind: an import writes it as whoever imports. */
export type SavedDocument = { collection: string; id: string; data: unknown; version: number; created_at: string; updated_at: string };

/** An artifact's shared saved data and its data files, as download_artifact's include_state returns them for importState to put back. */
export type SavedState = { rules: StateRules | null; documents: SavedDocument[]; data_files: SavedDataFile[] };

/**
 * An artifact's shared collections, whole, and its data files with their bytes, for its editors to keep with its files:
 * no more than the collections' and the data files' limits hold. Each viewer's own area is theirs and stays behind.
 */
export async function savedState(config: Config, caller: Caller, artifactID: string): Promise<SavedState> {
  const { artifact } = await authorizeArtifact(config, caller, "state_export", artifactID);
  const data_files = await savedDataFiles(config, artifact.id);
  if (!(await stateEnabled(config))) return { rules: null, documents: [], data_files };
  const rows = await config.store.query<StateRow>(`${STATE_SELECT} WHERE s.artifact_id = ? AND s.owner_id = '' ORDER BY s.collection, s.doc_id`, [artifact.id]);
  const documents = rows.map(documentOf).map(({ collection, id, data, version, created_at, updated_at }) => ({ collection, id, data, version, created_at, updated_at }));
  return { rules: stateRulesOf(artifact), documents, data_files };
}

/** How many documents one import takes: what an artifact's shared collections hold by default, in one call's writes. */
export const MAX_IMPORT_DOCUMENTS = 1000;

const STATE_COLUMNS = ["artifact_id", "owner_id", "collection", "doc_id", "data", "bytes", "version", "created_by", "created_at", "updated_by", "updated_at"];

type ImportedDocument = { collection: string; id: string; json: string; bytes: number; version: number; created_at: string | null; updated_at: string | null };

function timeOf(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) throw badRequest(`${name} must be a time, such as 2026-11-19T09:30:00.000Z`);
  return new Date(value).toISOString();
}

/** The version and times an import gives a document or a data file: version 1, made now and changed when made, unless it says. */
function importedHistory(fields: Record<string, unknown>): { version: number; created_at: string | null; updated_at: string | null } {
  const version = fields.version ?? 1;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) throw badRequest("version must be a whole number from 1");
  return { version, created_at: timeOf(fields.created_at, "created_at"), updated_at: timeOf(fields.updated_at, "updated_at") };
}

/** What `parse` makes of each item of an import's list, which is `shape`; a refusal names the list and the item's index. */
function eachOf<T>(list: string, shape: string, items: unknown[], parse: (fields: Record<string, unknown>) => T): T[] {
  return items.map((item, index) => {
    try {
      if (typeof item !== "object" || item === null || Array.isArray(item)) throw badRequest(`a ${shape}`);
      return parse(item as Record<string, unknown>);
    } catch (error) {
      if (error instanceof HTTPError) error.message = `${list}[${index}]: ${error.message}`;
      throw error;
    }
  });
}

function importedDocuments(value: unknown): ImportedDocument[] {
  if (!Array.isArray(value)) throw badRequest("documents is required: a list of { collection, id, data }, as download_artifact's include_state returns them");
  if (value.length > MAX_IMPORT_DOCUMENTS) throw tooLarge(`An import takes at most ${MAX_IMPORT_DOCUMENTS} documents; send the rest in another`);
  const seen = new Set<string>();
  return eachOf("documents", "document is { collection, id, data }", value, (fields) => {
    const collection = parseCollection(fields.collection);
    if (typeof fields.id !== "string" || !DOCUMENT_ID.test(fields.id)) throw badRequest("id must be 1 to 128 letters, digits, _, . or -");
    const key = JSON.stringify([collection, fields.id]);
    if (seen.has(key)) throw badRequest(`${collection} ${fields.id} is there twice`);
    seen.add(key);
    return { collection, id: fields.id, ...importedHistory(fields), ...encodeData(fields.data) };
  });
}

/** An import's data files, each checked as write_data_file checks one; null when it brings none, as a call from before them sends. */
async function importedDataFiles(value: unknown): Promise<ImportedDataFile[] | null> {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw badRequest("data_files must be a list of { path, content }, as download_artifact's include_state returns them");
  if (value.length > MAX_DATA_FILES) throw tooLarge(`An import takes at most ${MAX_DATA_FILES} data files, as many as an artifact holds`);
  const seen = new Set<string>();
  const files = eachOf("data_files", "data file is { path, content }", value, (fields) => {
    const path = parseDataPath(fields.path);
    if (seen.has(path)) throw badRequest(`${path} is there twice`);
    seen.add(path);
    const bytes = dataContent(fields.content, fields.encoding);
    assertDataFileSize(bytes.length);
    return { path, bytes, ...importedHistory(fields) };
  });
  return Promise.all(files.map(async (file) => ({ ...file, sha256: await sha256Hex(file.bytes) })));
}

/** How many of an import's data files it added, and how many were there already and stayed as they were. */
export type DataFileImport = { imported: number; skipped: number };
/** `data_files` is there when the import brought a list of them. */
export type StateImport = { artifact_id: string; imported: number; skipped: number; data_files?: DataFileImport };

/** How many times an import reads the collections again after another write added some of its documents first. */
const IMPORT_ATTEMPTS = 3;

/**
 * Adds an export's documents to an artifact's shared collections, each under its collection and id, and its data files,
 * each at its path, with the version and times it had, written by the caller. One already there stays as it is, so an
 * import sent again adds nothing. It lands whole or not at all: one that would pass the collections' limits or the data
 * files' is refused. Its `state.import` event counts the documents it added, and each data file it adds is a
 * `data.write`, as every write of one is.
 */
export async function importState(config: Config, caller: Caller, artifactID: string, value: unknown, dataFiles?: unknown): Promise<StateImport> {
  await assertStateEnabled(config);
  const documents = importedDocuments(value);
  const files = await importedDataFiles(dataFiles);
  const { artifact } = await authorizeArtifact(config, caller, "state_import", artifactID);
  // WHY: a data file reaches everyone the page does at once, so one an import brings passes what write_data_file passes.
  if (files?.length) await reachToWrite(config, caller, artifact.id);
  const blobKeys = new Map<string, string>();
  const landedKeys = new Set<string>();
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        const done = await importOnce(config, caller, artifact.id, documents, files ?? [], blobKeys);
        for (const key of done.blobs) landedKeys.add(key);
        return { artifact_id: artifact.id, imported: done.imported, skipped: done.skipped, ...(files ? { data_files: done.data_files } : {}) };
      } catch (error) {
        // WHY: another write, such as this import sent again, added some of these documents or data files after they were
        // read, so the batch failed whole; reading again finds them, and the import adds and records only the rest.
        if (!config.store.isUniqueViolation(error, "artifact_state") && !config.store.isUniqueViolation(error, "artifact_data")) throw error;
        if (attempt === IMPORT_ATTEMPTS) throw conflict("This artifact's saved data kept changing during the import; send it again");
      }
    }
  } finally {
    await Promise.all([...blobKeys.values()].filter((key) => !landedKeys.has(key)).map((key) => dropBlob(config, key)));
  }
}

/** What one try of an import added, and the blobs its rows name. */
type ImportTry = { imported: number; skipped: number; data_files: DataFileImport; blobs: string[] };

/** `blobKeys` names, by path, the blob each data file is stored in, kept from earlier tries. */
async function importOnce(config: Config, caller: Caller, id: string, documents: ImportedDocument[], files: ImportedDataFile[], blobKeys: Map<string, string>): Promise<ImportTry> {
  const { store } = config;
  const held = await store.query<{ collection: string; doc_id: string; bytes: number }>("SELECT collection, doc_id, bytes FROM artifact_state WHERE artifact_id = ? AND owner_id = ''", [
    id
  ]);
  const present = new Set(held.map((row) => JSON.stringify([row.collection, row.doc_id])));
  const added = documents.filter((document) => !present.has(JSON.stringify([document.collection, document.id])));
  const bytes = added.reduce((sum, document) => sum + document.bytes, 0);
  const [area] = areasOf(config, id, "");
  if (held.length + added.length > area.documents) {
    throw tooLarge(`This import would pass this artifact's shared collections' most, ${area.documents} documents; delete some first`);
  }
  if (held.reduce((sum, row) => sum + Number(row.bytes), 0) + bytes > area.bytes) {
    throw tooLarge(`This import would pass this artifact's shared collections' most, ${formatBytes(area.bytes)}; delete some first`);
  }
  const addedFiles = files.length ? await dataFilesToAdd(store, id, files) : [];
  const counts = { imported: added.length, skipped: documents.length - added.length, data_files: { imported: addedFiles.length, skipped: files.length - addedFiles.length } };
  if (added.length === 0 && addedFiles.length === 0) return { ...counts, blobs: [] };
  await storeDataBlobs(config, id, addedFiles, blobKeys);
  const now = new Date().toISOString();
  const by = caller.principal.id;
  const rows = added.map((document) => {
    const created = document.created_at ?? now;
    return [id, "", document.collection, document.id, document.json, document.bytes, document.version, by, created, by, document.updated_at ?? created];
  });
  await store.batch([
    // WHY: takes the artifact's row first, as writeState and writeDataFile do, so on Postgres a write queued behind the
    // import counts what it added.
    statement("UPDATE artifacts SET current_version = current_version WHERE id = ?", [id]),
    ...insertRows("artifact_state", STATE_COLUMNS, rows),
    ...(added.length ? [eventStatement(caller, "state.import", id, { scope: "shared", documents: added.length, bytes }, now)] : []),
    ...addedDataFileStatements(caller, id, addedFiles, blobKeys, now)
  ]);
  return { ...counts, blobs: addedFiles.flatMap((file) => blobKeys.get(file.path) ?? []) };
}

export type StateInfo = {
  artifact_id: string;
  /** Who besides its editors reads and writes its shared collections; null while saved state is off. */
  state: StateRules | null;
  /** Whether the caller may read and write the shared collections; its own area it may whenever saved state is on. */
  can_read: boolean;
  can_write: boolean;
  limits: StateLimits;
};

/** What the page's script asks first: whether saved state is on and what the viewer may do with it. */
export async function stateInfo(config: Config, caller: Caller, artifactID: string): Promise<StateInfo> {
  await assertStateEnabled(config);
  const { artifact, access, resource } = await authorizeArtifact(config, caller, "read", artifactID, { state: "shared" });
  await spend(config, caller, artifact.id, false);
  return {
    artifact_id: artifact.id,
    state: stateRulesOf(artifact),
    can_read: allows(caller, access, "state_read", resource, access.grants),
    can_write: allows(caller, access, "state_write", resource, access.grants),
    limits: limitsOf(config)
  };
}

/** How many events one poll for changes reads, which keeps its document query under D1's 100 bound values. */
const CHANGES_PAGE = 50;
/**
 * How old an event must be before a poll's cursor passes it. On Postgres an event can commit after one with a higher id,
 * so changes this recent are sent again on the next poll rather than skipped, and the page's script tells each once.
 */
const SETTLED_MS = 5000;

// WHY: revision, the id of the newest event behind a change, tells apart a document deleted and written again, whose
// version starts at 1 again.
export type StateChange = { collection: string; id: string; scope: StateScope; revision: number; document: StateDocument | null };
export type StateChanges = { changes: StateChange[]; cursor: string; more: boolean };

/**
 * What changed in the saved state the caller may read since `cursor`: the shared collections when it may read them,
 * and its own area, each change with the document as it is now, null once deleted. Read from the state.write and
 * state.delete events, so it needs no table of its own. With no cursor it answers where the changes start.
 */
export async function stateChanges(config: Config, caller: Caller, artifactID: string, cursor?: string, collection?: string): Promise<StateChanges> {
  await assertStateEnabled(config);
  const { artifact, access, resource } = await authorizeArtifact(config, caller, "state_read", artifactID, { state: "private" });
  await spend(config, caller, artifact.id, false);
  const shared = allows(caller, access, "state_read", { ...resource, state: { rules: stateRulesOf(artifact), scope: "shared" } }, access.grants);
  const { store } = config;
  if (cursor === undefined) {
    const last = await store.first<{ id: number | null }>("SELECT MAX(id) AS id FROM events WHERE artifact_id = ?", [artifact.id]);
    return { changes: [], cursor: String(last?.id ?? 0), more: false };
  }
  if (!/^\d{1,15}$/.test(cursor)) throw badRequest("cursor must be what the last call for changes returned");
  const events = await store.query<{ id: number; at: string; owner: string; detail: string }>(
    `SELECT id, at, COALESCE(on_behalf_of, actor_id) AS owner, detail FROM events
     WHERE artifact_id = ? AND id > ? AND action IN ('state.write', 'state.delete') ORDER BY id LIMIT ?`,
    [artifact.id, Number(cursor), CHANGES_PAGE + 1]
  );
  const more = events.length > CHANGES_PAGE;
  const page = events.slice(0, CHANGES_PAGE);
  const settled = new Date(Date.now() - SETTLED_MS).toISOString();
  const passed = more ? page : page.filter((event) => event.at <= settled);
  const next = String(passed.reduce((highest, event) => Math.max(highest, Number(event.id)), Number(cursor)));
  const changed = new Map<string, Omit<StateChange, "document">>();
  for (const event of page) {
    const detail = JSON.parse(event.detail) as { collection?: unknown; doc_id?: unknown; scope?: unknown };
    const scope = detail.scope === "private" ? "private" : "shared";
    if (typeof detail.collection !== "string" || typeof detail.doc_id !== "string" || (collection !== undefined && detail.collection !== collection)) continue;
    if (scope === "shared" ? !shared : event.owner !== caller.principal.id) continue;
    changed.set(`${scope}/${detail.collection}/${detail.doc_id}`, { collection: detail.collection, id: detail.doc_id, scope, revision: Number(event.id) });
  }
  const wanted = [...changed.values()];
  const rows = wanted.length
    ? await store.query<StateRow>(
        `${STATE_SELECT} WHERE s.artifact_id = ? AND s.owner_id IN ('', ?) AND s.collection || '/' || s.doc_id IN (${wanted.map(() => "?").join(", ")})`,
        [artifact.id, caller.principal.id, ...wanted.map((change) => `${change.collection}/${change.id}`)]
      )
    : [];
  const now = new Map(rows.map((row) => [`${row.owner_id === "" ? "shared" : "private"}/${row.collection}/${row.doc_id}`, documentOf(row)]));
  return { changes: wanted.map((change) => ({ ...change, document: now.get(`${change.scope}/${change.collection}/${change.id}`) ?? null })), cursor: next, more };
}

/**
 * What a page's localStorage starts from for one viewer, the scope it saves to, whether that viewer may save there, and
 * the cursor its changes are asked for from.
 */
export type StorageSnapshot = { scope: StateScope; items: [string, string][]; writable: boolean; cursor: string };

/**
 * The page's localStorage for the content host to start the page with: the viewer's own area, or the shared collections
 * when the artifact's local_storage says so. Null where saved state is not enabled, off, or not the viewer's to read,
 * where the page's localStorage then lasts while it is open; reading it spends one of the page's reads.
 */
export async function storageSnapshot(config: Config, caller: Caller, artifactID: string): Promise<StorageSnapshot | null> {
  if (!(await stateEnabled(config))) return null;
  try {
    const { artifact, access, resource } = await authorizeArtifact(config, caller, "read", artifactID);
    const scope: StateScope = artifact.state_local_storage === "shared" ? "shared" : "private";
    const scoped = { ...resource, state: { rules: stateRulesOf(artifact), scope } };
    if (!allows(caller, access, "state_read", scoped, access.grants)) return null;
    await spend(config, caller, artifact.id, false);
    // WHY: the cursor is read first, so a write landing between the two reads comes again as a change rather than not at all.
    const last = await config.store.first<{ id: number | null }>("SELECT MAX(id) AS id FROM events WHERE artifact_id = ?", [artifact.id]);
    const rows = await config.store.query<{ doc_id: string; data: string }>(
      "SELECT doc_id, data FROM artifact_state WHERE artifact_id = ? AND owner_id = ? AND collection = ? ORDER BY doc_id LIMIT ?",
      [artifact.id, scope === "private" ? caller.principal.id : "", STORAGE_COLLECTION, scope === "private" ? MAX_PRIVATE_DOCUMENTS : config.state.documents]
    );
    const items = rows.flatMap((row) => {
      const item = storageItem(row.doc_id, JSON.parse(row.data));
      return item ? [item] : [];
    });
    return { scope, items, writable: allows(caller, access, "state_write", scoped, access.grants), cursor: String(last?.id ?? 0) };
  } catch (error) {
    if (error instanceof HTTPError) return null;
    throw error;
  }
}

/** The budgets an import counts a document against, by owner: the same as a write's, without the SQL. */
export function stateBudgets(config: Config, owner: string): Pick<Area, "key" | "documents" | "bytes">[] {
  return areasOf(config, "", owner).map(({ key, documents, bytes }) => ({ key, documents, bytes }));
}

/** The statements that remove an artifact's saved state, for the purge; none before migration 0025. */
export async function stateWipes(store: Store, artifactID: string): Promise<Statement[]> {
  return (await store.hasTable("artifact_state")) ? [statement("DELETE FROM artifact_state WHERE artifact_id = ?", [artifactID])] : [];
}
