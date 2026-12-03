// Data files: files under data/ that an agent replaces on an artifact without publishing a new version, such as a
// dashboard's data/latest.json, which the content host serves at the same link in place of the version's file there.
// Versions stay what people review: a data file holds data a page reads, never a page, script or style, and every
// write is an event.
import { assertVisibilityCap } from "./access";
import { assertSafePath, authorizeArtifact, contentTypeFor, type ArtifactAccess, type FileEntry } from "./artifacts";
import type { Caller } from "./auth";
import type { Config } from "./config";
import { base64Encode, getBase64Decoded, randomID, sha256Hex } from "./crypto_helpers";
import { badRequest, conflict, forbidden, gone, notEnabled, oneOf, tooLarge, type HTTPError } from "./errors";
import { eventStatement, type EventGuard } from "./events";
import { formatBytes } from "./html";
import { displayName, type Principal } from "./identity";
import { publishReview } from "./reviews";
import type { BlobObject } from "./store/blobs";
import { insertRows, statement, type Statement, type Store, type Value } from "./store/store";

export const DATA_FILES_NOT_ENABLED = "Data files are not enabled yet: this server's database is waiting for migration 0038_data_files.sql";
export const WAITS_FOR_REVIEW = "Publishing to this page waits for a person's review, which a data file cannot; put the data in a new version with publish_artifact";

/** The folder data files live in, which the page reads them from as it reads its other files. */
export const DATA_FOLDER = "data/";
const MB = 1024 * 1024;
/** What one data file, and an artifact's data files together, may hold. */
export const MAX_DATA_FILE_BYTES = 5 * MB;
export const MAX_DATA_FILES = 50;
export const MAX_DATA_BYTES = 10 * MB;
/** A limit as people read it: a whole number of megabytes. */
export const megabytes = (bytes: number) => `${bytes / MB} MB`;
const WRITE_ATTEMPTS = 3;

/**
 * The kinds of file a data file may be, by extension: what a page reads as data. A page, a script, a style, an SVG or
 * anything else a browser runs or renders as a document stays in a version, where people review it.
 */
export const DATA_EXTENSIONS = ["json", "csv", "txt", "md", "png", "jpg", "jpeg", "gif", "webp", "avif"] as const;
const DATA_TYPES = new Set<string>(DATA_EXTENSIONS);

const extensionOf = (path: string) => path.split("/").pop()?.split(".").slice(1).pop()?.toLowerCase() ?? "";

/** Whether a data file may sit at `path`: what the content host looks up before the version's files. */
export const isDataPath = (path: string): boolean => path.startsWith(DATA_FOLDER) && DATA_TYPES.has(extensionOf(path));

/** A data file's path as a call names it: a file path under data/ with one of DATA_EXTENSIONS. */
export function parseDataPath(value: unknown): string {
  if (typeof value !== "string" || !value) throw badRequest("path is required: the data file's path, such as data/latest.json");
  assertSafePath(value);
  if (!isDataPath(value)) {
    throw badRequest(`A data file's path starts with ${DATA_FOLDER} and ends in .${DATA_EXTENSIONS.join(", .")}, such as data/latest.json; "${value}" does not`);
  }
  return value;
}

/** A data file's bytes from its content as a call sends it: in utf8, the default, or in base64, as an image is. */
export function dataContent(content: unknown, encoding: unknown): Uint8Array<ArrayBuffer> {
  if (typeof content !== "string") throw badRequest("content is required: the file's content");
  if (oneOf(["utf8", "base64"] as const, encoding ?? "utf8", "encoding") === "utf8") return new TextEncoder().encode(content);
  const decoded = getBase64Decoded(content);
  if (!decoded) throw badRequest("content is not valid base64");
  return decoded;
}

/** Refuses a data file past what one may hold, before anything stores it. */
export function assertDataFileSize(bytes: number): void {
  if (bytes > MAX_DATA_FILE_BYTES) throw tooLarge(`A data file is at most ${megabytes(MAX_DATA_FILE_BYTES)}, and this one is ${formatBytes(bytes)}`);
}

export function dataFilesEnabled(config: Config): Promise<boolean> {
  return config.store.hasTable("artifact_data");
}

export type DataWriter = { id: string; name: string; kind: Principal["kind"] };

export type DataFile = {
  path: string;
  content_type: string;
  bytes: number;
  sha256: string;
  /**
   * How many writes and deletes its path has had, from 1, so a file written again after a delete never repeats a version
   * of the one deleted; expected_version names it to refuse overwriting a write made meanwhile.
   */
  version: number;
  created_at: string;
  updated_at: string;
  created_by: DataWriter;
  updated_by: DataWriter;
};

type DataRow = {
  artifact_id: string;
  path: string;
  blob_key: string;
  content_type: string;
  bytes: number;
  sha256: string;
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

const DATA_SELECT = `SELECT d.*, c.name AS creator_name, c.email AS creator_email, c.kind AS creator_kind, u.name AS updater_name, u.email AS updater_email,
  u.kind AS updater_kind FROM artifact_data d JOIN principals c ON c.id = d.created_by JOIN principals u ON u.id = d.updated_by`;
const FILE = "artifact_id = ? AND path = ?";
// WHY: a delete keeps the file's row, with deleted_at set, so that its path's versions never repeat.
const PRESENT = "deleted_at IS NULL";
const LIVE = "EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND deleted_at IS NULL)";

function dataFileOf(row: DataRow): DataFile {
  return {
    path: row.path,
    content_type: row.content_type,
    bytes: Number(row.bytes),
    sha256: row.sha256,
    version: Number(row.version),
    created_at: row.created_at,
    updated_at: row.updated_at,
    created_by: { id: row.created_by, name: displayName(row.creator_name, row.creator_email, row.created_by), kind: row.creator_kind },
    updated_by: { id: row.updated_by, name: displayName(row.updater_name, row.updater_email, row.updated_by), kind: row.updater_kind }
  };
}

/** The artifact, once data files are on and the caller may list (`read`) or change (`data_write`) its data files. */
async function reach(config: Config, caller: Caller, action: "read" | "data_write", artifactID: string): Promise<ArtifactAccess> {
  if (!(await dataFilesEnabled(config))) throw notEnabled(DATA_FILES_NOT_ENABLED);
  return authorizeArtifact(config, caller, action, artifactID);
}

/** The artifact, once the caller may write its data files: by write_data_file, or by an import that brings some. */
export async function reachToWrite(config: Config, caller: Caller, artifactID: string): Promise<ArtifactAccess> {
  const reached = await reach(config, caller, "data_write", artifactID);
  const { artifact, resource } = reached;
  // WHY: a data file reaches everyone the page does at once, so it passes what a new version must before it reaches them.
  await assertVisibilityCap(config, caller, artifact.visibility, artifact.id);
  if (await publishReview(config, caller, { current: artifact.visibility, visibility: artifact.visibility, chain: resource.chain, resource })) {
    throw forbidden(WAITS_FOR_REVIEW);
  }
  return reached;
}

export type DataUsage = { files: number; bytes: number };
export type DataLimits = { file_bytes: number; files: number; bytes: number };
export const DATA_LIMITS: DataLimits = { file_bytes: MAX_DATA_FILE_BYTES, files: MAX_DATA_FILES, bytes: MAX_DATA_BYTES };

async function usageOf(store: Store, artifactID: string): Promise<DataUsage> {
  const row = await store.first<{ files: number; bytes: number | null }>(`SELECT COUNT(*) AS files, SUM(bytes) AS bytes FROM artifact_data WHERE artifact_id = ? AND ${PRESENT}`, [artifactID]);
  return { files: Number(row?.files ?? 0), bytes: Number(row?.bytes ?? 0) };
}

export type DataListing = { artifact_id: string; files: DataFile[]; usage: DataUsage & { limits: DataLimits } };

/** An artifact's data files by path, and how much they hold of what they may. */
export async function listDataFiles(config: Config, caller: Caller, artifactID: string): Promise<DataListing> {
  const { artifact } = await reach(config, caller, "read", artifactID);
  const [rows, usage] = await Promise.all([
    config.store.query<DataRow>(`${DATA_SELECT} WHERE d.artifact_id = ? AND d.${PRESENT} ORDER BY d.path LIMIT ?`, [artifact.id, MAX_DATA_FILES]),
    usageOf(config.store, artifact.id)
  ]);
  return { artifact_id: artifact.id, files: rows.map(dataFileOf), usage: { ...usage, limits: DATA_LIMITS } };
}

const versionConflict = (version: number) =>
  conflict(version === 0 ? "This data file does not exist (version 0); list it again before writing" : `This data file is at version ${version}; list it again before writing`);

/** What a write may add without passing the artifact's limits, as SQL its own statement checks; `before` is the bytes of the file it replaces. */
function roomFor(artifactID: string, bytes: number, before: number | null): { sql: string; values: Value[] } {
  const total = { sql: `(SELECT COALESCE(SUM(bytes), 0) FROM artifact_data WHERE artifact_id = ? AND ${PRESENT}) + ? <= ?`, values: [artifactID, bytes - (before ?? 0), MAX_DATA_BYTES] };
  if (before !== null) return total;
  return { sql: `${total.sql} AND (SELECT COUNT(*) FROM artifact_data WHERE artifact_id = ? AND ${PRESENT}) < ?`, values: [...total.values, artifactID, MAX_DATA_FILES] };
}

/** Why a write that changed nothing did not land, when it was not that another write came first: a limit, or the artifact deleted meanwhile. */
async function refusedWrite(config: Config, artifactID: string, bytes: number, before: number | null): Promise<HTTPError | null> {
  const { store } = config;
  if (!(await store.first(`SELECT 1 AS live WHERE ${LIVE}`, [artifactID]))) return gone("This artifact was deleted");
  const used = await usageOf(store, artifactID);
  if (before === null && used.files >= MAX_DATA_FILES) return tooLarge(`This artifact holds its most data files, ${MAX_DATA_FILES}; delete some first`);
  if (used.bytes + bytes - (before ?? 0) > MAX_DATA_BYTES) return tooLarge(`This artifact's data files would pass their most, ${megabytes(MAX_DATA_BYTES)} in all; delete some first`);
  return null;
}

/** The guard under which a write's event is recorded: the file as that write leaves it. */
const writtenAs = (key: Value[], version: number, now: string, blobKey: string): EventGuard => ({
  sql: `EXISTS (SELECT 1 FROM artifact_data WHERE ${FILE} AND version = ? AND updated_at = ? AND blob_key = ?)`,
  values: [...key, version, now, blobKey]
});

/** Lets go of a blob no row names any more; one left behind stays under the artifact's prefix until the purge. */
export async function dropBlob(config: Config, key: string): Promise<void> {
  try {
    await config.blobs.delete([key]);
  } catch (error) {
    console.error(JSON.stringify({ message: "data file blob not deleted", key, error: error instanceof Error ? error.message : String(error) }));
  }
}

export type DataFileWrite = { artifactID: string; path: string; bytes: Uint8Array<ArrayBuffer>; expectedVersion?: number };
export type WrittenDataFile = { artifact_id: string; created: boolean; file: DataFile };

/**
 * Creates or replaces a data file whole, which the artifact's page reads at its path from the next request on.
 * expectedVersion refuses to overwrite a write made meanwhile, 0 for a file that must not exist yet. Each write is an
 * event, with the file's size and digest but not its bytes.
 */
export async function writeDataFile(config: Config, caller: Caller, input: DataFileWrite): Promise<WrittenDataFile> {
  assertDataFileSize(input.bytes.length);
  const { artifact } = await reachToWrite(config, caller, input.artifactID);
  const { store } = config;
  const id = artifact.id;
  const key: Value[] = [id, input.path];
  const bytes = input.bytes.length;
  const contentType = contentTypeFor(input.path);
  const sha256 = await sha256Hex(input.bytes);
  const by = caller.principal.id;
  // WHY: a new blob for every write, so a reader that read the row before it never gets half of one file and half of another.
  const blobKey = `artifacts/${id}/data/${randomID("dt")}`;
  await config.blobs.put(blobKey, input.bytes, contentType);
  // WHY: Postgres reads each statement of a batch afresh, so taking the artifact's row first queues every other write
  // to its data files behind this one, whose limits then count what they wrote; D1 and SQLite run one batch at a time.
  const queue = statement("UPDATE artifacts SET current_version = current_version WHERE id = ?", [id]);
  let landed = false;
  try {
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
      const existing = await store.first<{ version: number; bytes: number; blob_key: string; deleted_at: string | null }>(
        `SELECT version, bytes, blob_key, deleted_at FROM artifact_data WHERE ${FILE}`,
        key
      );
      const present = existing && !existing.deleted_at ? existing : null;
      if (input.expectedVersion !== undefined && (present?.version ?? 0) !== input.expectedVersion) throw versionConflict(present?.version ?? 0);
      const before = present ? Number(present.bytes) : null;
      const room = roomFor(id, bytes, before);
      const now = new Date().toISOString();
      const version = (existing?.version ?? 0) + 1;
      // A file written where one was deleted is a new file, made by this writer now.
      const made = present ? "" : ", created_by = ?, created_at = ?, deleted_at = NULL";
      const write: Statement = existing
        ? statement(
            `UPDATE artifact_data SET blob_key = ?, content_type = ?, bytes = ?, sha256 = ?, version = ?, updated_by = ?, updated_at = ?${made} WHERE ${FILE} AND version = ? AND ${LIVE} AND ${room.sql}`,
            [blobKey, contentType, bytes, sha256, version, by, now, ...(present ? [] : [by, now]), ...key, existing.version, id, ...room.values]
          )
        : statement(
            `INSERT INTO artifact_data (artifact_id, path, blob_key, content_type, bytes, sha256, version, created_by, created_at, updated_by, updated_at)
             SELECT ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM artifact_data WHERE ${FILE}) AND ${LIVE} AND ${room.sql}`,
            [...key, blobKey, contentType, bytes, sha256, by, now, by, now, ...key, id, ...room.values]
          );
      const event = eventStatement(caller, "data.write", id, { path: input.path, bytes, sha256, version }, now, writtenAs(key, version, now, blobKey));
      let changes = 0;
      try {
        [, { changes }] = await store.batch([queue, write, event]);
      } catch (error) {
        // WHY: on Postgres two inserts of one new file can both pass NOT EXISTS; the second loses here and reads it again.
        if (!store.isUniqueViolation(error, "artifact_data")) throw error;
      }
      if (changes > 0) {
        landed = true;
        if (present) await dropBlob(config, present.blob_key);
        const row = await store.first<DataRow>(`${DATA_SELECT} WHERE d.artifact_id = ? AND d.path = ?`, key);
        if (!row) throw new Error(`data file ${input.path} missing right after a write`);
        return { artifact_id: id, created: !present, file: dataFileOf(row) };
      }
      const refused = await refusedWrite(config, id, bytes, before);
      if (refused) throw refused;
    }
    throw conflict("This data file kept changing while it was being written; try again");
  } finally {
    if (!landed) await dropBlob(config, blobKey);
  }
}

export type DataFileDelete = { artifactID: string; path: string; expectedVersion?: number };
export type DeletedDataFile = { artifact_id: string; path: string; deleted: boolean };

/** Deletes a data file, so the page reads the version's file at its path again, if it has one; one that is not there changes nothing. */
export async function deleteDataFile(config: Config, caller: Caller, input: DataFileDelete): Promise<DeletedDataFile> {
  const { artifact } = await reach(config, caller, "data_write", input.artifactID);
  const { store } = config;
  const key: Value[] = [artifact.id, input.path];
  const done = (deleted: boolean): DeletedDataFile => ({ artifact_id: artifact.id, path: input.path, deleted });
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const existing = await store.first<{ version: number; blob_key: string; deleted_at: string | null }>(`SELECT version, blob_key, deleted_at FROM artifact_data WHERE ${FILE}`, key);
    const present = existing && !existing.deleted_at ? existing : null;
    if (input.expectedVersion !== undefined && (present?.version ?? 0) !== input.expectedVersion) throw versionConflict(present?.version ?? 0);
    if (!present) return done(false);
    const now = new Date().toISOString();
    const at = { sql: `${FILE} AND version = ?`, values: [...key, present.version] };
    const [, removed] = await store.batch([
      eventStatement(caller, "data.delete", artifact.id, { path: input.path, version: present.version }, now, { sql: `EXISTS (SELECT 1 FROM artifact_data WHERE ${at.sql})`, values: at.values }),
      statement(`UPDATE artifact_data SET blob_key = '', bytes = 0, sha256 = '', version = version + 1, updated_by = ?, updated_at = ?, deleted_at = ? WHERE ${at.sql}`, [
        caller.principal.id,
        now,
        now,
        ...at.values
      ])
    ]);
    if (removed.changes > 0) {
      await dropBlob(config, present.blob_key);
      return done(true);
    }
  }
  throw conflict("This data file kept changing while it was being deleted; try again");
}

/** A data file as the content host serves it: its entry, as a version's file would have one, and its bytes. */
export type ServedDataFile = { file: FileEntry; object: BlobObject };

/**
 * The data file at `path` of an artifact the request may already read, for the content host: null when there is none,
 * so the version's file there is served, and undefined before migration 0038, when there can be none.
 */
export async function servedDataFile(config: Config, artifactID: string, path: string): Promise<ServedDataFile | null | undefined> {
  if (!(await dataFilesEnabled(config))) return undefined;
  const read = () => config.store.first<Pick<DataRow, "blob_key" | "content_type" | "bytes" | "sha256">>(`SELECT blob_key, content_type, bytes, sha256 FROM artifact_data WHERE ${FILE} AND ${PRESENT}`, [artifactID, path]);
  let row = await read();
  // WHY: a write replaces the row and then deletes the blob it named, so a blob gone missing means the row is newer now.
  for (let attempt = 0; row && attempt < WRITE_ATTEMPTS; attempt++) {
    const object = await config.blobs.get(row.blob_key);
    if (object) return { file: { path, content_type: row.content_type, bytes: Number(row.bytes), sha256: row.sha256 }, object };
    row = await read();
  }
  return null;
}

/**
 * A data file as an export carries it, its bytes in base64 so that any file comes back byte for byte. Who wrote it
 * stays behind: an import writes it as whoever imports.
 */
export type SavedDataFile = Pick<DataFile, "path" | "content_type" | "bytes" | "sha256" | "version" | "created_at" | "updated_at"> & { encoding: "base64"; content: string };

type SavedRow = Pick<DataRow, "path" | "blob_key" | "content_type" | "bytes" | "sha256" | "version" | "created_at" | "updated_at">;
const SAVED_COLUMNS = "path, blob_key, content_type, bytes, sha256, version, created_at, updated_at";

/** An artifact's data files by path, each with its bytes, for an export the caller may already make; none before migration 0038. */
export async function savedDataFiles(config: Config, artifactID: string): Promise<SavedDataFile[]> {
  if (!(await dataFilesEnabled(config))) return [];
  const { store, blobs } = config;
  const rows = await store.query<SavedRow>(`SELECT ${SAVED_COLUMNS} FROM artifact_data WHERE artifact_id = ? AND ${PRESENT} ORDER BY path`, [artifactID]);
  const saved = await Promise.all(
    rows.map(async (listed): Promise<SavedDataFile | null> => {
      let row: SavedRow | null = listed;
      // WHY: a write replaces the row and then deletes the blob it named, so a blob gone missing means the row is newer
      // now, or gone with a delete, which leaves the file out.
      for (let attempt = 0; row && attempt < WRITE_ATTEMPTS; attempt++) {
        const object = await blobs.get(row.blob_key);
        if (object) {
          const { path, content_type, bytes, sha256, version, created_at, updated_at } = row;
          const content = base64Encode(new Uint8Array(await object.arrayBuffer()));
          return { path, content_type, bytes: Number(bytes), sha256, version: Number(version), created_at, updated_at, encoding: "base64", content };
        }
        row = await store.first<SavedRow>(`SELECT ${SAVED_COLUMNS} FROM artifact_data WHERE ${FILE} AND ${PRESENT}`, [artifactID, listed.path]);
      }
      if (row) throw new Error(`data file ${listed.path} of ${artifactID} has no bytes stored`);
      return null;
    })
  );
  return saved.filter((file) => file !== null);
}

/** A data file an import brings, checked as write_data_file checks one, with the version and times it is to have. */
export type ImportedDataFile = { path: string; bytes: Uint8Array<ArrayBuffer>; sha256: string; version: number; created_at: string | null; updated_at: string | null };
/** One the artifact does not hold yet; `replaces` is the version of the deleted file's row at its path, if there is one. */
export type AddedDataFile = ImportedDataFile & { replaces: number | null };

/**
 * The files of an import that the artifact does not hold: one at a path where a file was deleted lands at a version past
 * the deleted one's, so no version names two files. Refused whole when they would pass the artifact's limits with the
 * files it holds, which count once however often an import sends them.
 */
export async function dataFilesToAdd(store: Store, artifactID: string, files: ImportedDataFile[]): Promise<AddedDataFile[]> {
  const rows = await store.query<{ path: string; version: number; bytes: number; deleted_at: string | null }>("SELECT path, version, bytes, deleted_at FROM artifact_data WHERE artifact_id = ?", [
    artifactID
  ]);
  const held = new Map(rows.map((row) => [row.path, row]));
  const present = rows.filter((row) => !row.deleted_at);
  const added = files.flatMap((file): AddedDataFile[] => {
    const row = held.get(file.path);
    if (row && !row.deleted_at) return [];
    const replaces = row ? Number(row.version) : null;
    return [{ ...file, version: replaces === null ? file.version : Math.max(file.version, replaces + 1), replaces }];
  });
  if (present.length + added.length > MAX_DATA_FILES) throw tooLarge(`This import would pass this artifact's data files' most, ${MAX_DATA_FILES} files; delete some first`);
  const bytes = present.reduce((sum, row) => sum + Number(row.bytes), 0) + added.reduce((sum, file) => sum + file.bytes.length, 0);
  if (bytes > MAX_DATA_BYTES) throw tooLarge(`This import would pass this artifact's data files' most, ${megabytes(MAX_DATA_BYTES)} in all; delete some first`);
  return added;
}

/**
 * Stores the bytes of each added file that `blobKeys` names no blob for yet, under the artifact's prefix, and names it
 * there: an import that tries again keeps them, and once it is done deletes the ones no row it landed names.
 */
export async function storeDataBlobs(config: Config, artifactID: string, added: AddedDataFile[], blobKeys: Map<string, string>): Promise<void> {
  const puts = await Promise.allSettled(
    added
      .filter((file) => !blobKeys.has(file.path))
      .map((file) => {
        const key = `artifacts/${artifactID}/data/${randomID("dt")}`;
        // WHY: named before it is stored, so a put that fails partway is deleted with the rest.
        blobKeys.set(file.path, key);
        return config.blobs.put(key, file.bytes, contentTypeFor(file.path));
      })
  );
  const failed = puts.find((put) => put.status === "rejected");
  if (failed) throw failed.reason;
}

const DATA_COLUMNS = ["artifact_id", "path", "blob_key", "content_type", "bytes", "sha256", "version", "created_by", "created_at", "updated_by", "updated_at"];

/**
 * The statements that add an import's files, at the blobs `blobKeys` names, written by the caller, each a data.write
 * as every write of a data file is. A file written meanwhile at one of their paths fails the batch whole, as a duplicate.
 */
export function addedDataFileStatements(caller: Caller, artifactID: string, added: AddedDataFile[], blobKeys: Map<string, string>, now: string): Statement[] {
  const by = caller.principal.id;
  const rows = added.map((file) => {
    const blobKey = blobKeys.get(file.path);
    if (!blobKey) throw new Error(`data file ${file.path} was not stored before its import`);
    const created = file.created_at ?? now;
    return [artifactID, file.path, blobKey, contentTypeFor(file.path), file.bytes.length, file.sha256, file.version, by, created, by, file.updated_at ?? created];
  });
  return [
    // WHY: a deleted file's row keeps its path's version, and goes only while it is still that deleted file, so a file
    // written there meanwhile makes the insert after it a duplicate.
    ...added.flatMap((file) => (file.replaces === null ? [] : [statement(`DELETE FROM artifact_data WHERE ${FILE} AND version = ? AND deleted_at IS NOT NULL`, [artifactID, file.path, file.replaces])])),
    ...insertRows("artifact_data", DATA_COLUMNS, rows),
    ...added.map((file) => eventStatement(caller, "data.write", artifactID, { path: file.path, bytes: file.bytes.length, sha256: file.sha256, version: file.version, imported: true }, now))
  ];
}

/** The statements that remove an artifact's data files' rows, for the purge, which removes their blobs with its prefix; none before migration 0038. */
export async function dataFileWipes(store: Store, artifactID: string): Promise<Statement[]> {
  return (await store.hasTable("artifact_data")) ? [statement("DELETE FROM artifact_data WHERE artifact_id = ?", [artifactID])] : [];
}

/**
 * Removes up to `limit` rows that a finished purge left, as code from before data files leaves them when a rollback runs
 * it after migration 0038, since nothing comes back to a finished purge; their blobs went with the artifact's prefix. A
 * purge still claiming its artifact removes its own.
 */
export async function wipeDataFilesOfPurged(store: Store, limit: number): Promise<number> {
  if (!(await store.hasTable("artifact_data"))) return 0;
  const { changes } = await store.run(
    `DELETE FROM artifact_data WHERE (artifact_id, path) IN (
       SELECT d.artifact_id, d.path FROM artifact_data d JOIN artifacts a ON a.id = d.artifact_id
       WHERE a.purged_at IS NOT NULL AND a.purged_at NOT LIKE 'claiming:%' LIMIT ?)`,
    [limit]
  );
  return changes;
}
