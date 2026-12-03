import type { FileEntry } from "./artifacts";
import type { Config } from "./config";
import { badRequest, notEnabled } from "./errors";
import { escapeHTML } from "./html";
import type { Job } from "./jobs";
import type { Blobs } from "./store/blobs";
import { MATCH_END, MATCH_START, statement, type Statement, type Store, type TextQuery } from "./store/store";
import { versionText } from "./text_extract";

export const MAX_QUERY = 1000;
export const MAX_WORDS = 32;
const WORD = /[\p{L}\p{N}\p{M}]+/gu;

/** Search needs migration 0017's table. Until a person applies it, publishing indexes nothing and searching answers 503. */
export function textIndexed(store: Store): Promise<boolean> {
  return store.hasTable("artifact_text");
}

export async function assertSearchEnabled(store: Store): Promise<void> {
  if (!(await textIndexed(store))) {
    throw notEnabled("Search is not enabled yet: this server's database is waiting for migration 0017_artifact_text.sql");
  }
}

/** The distinct words of what someone typed, in lower case: the first 32 runs of letters and digits. */
export function searchWords(text: string): string[] {
  return [...new Set(text.toLowerCase().match(WORD) ?? [])].slice(0, MAX_WORDS);
}

export function parseQuery(text: string, match: TextQuery["match"]): TextQuery {
  if (text.length > MAX_QUERY) throw badRequest(`query is longer than ${MAX_QUERY} characters`);
  const terms = searchWords(text);
  if (terms.length === 0) throw badRequest("query needs a word to search for: letters or digits");
  return { terms, match };
}

/** A store's snippet as HTML: the text escaped, each match in <mark>. */
export function snippetHTML(snippet: string): string {
  return escapeHTML(snippet).replaceAll(MATCH_START, "<mark>").replaceAll(MATCH_END, "</mark>");
}

const unindex = (artifactID: string) => statement("DELETE FROM artifact_text WHERE artifact_id = ?", [artifactID]);

/**
 * Makes an artifact's row hold `version`'s text, for the batch that writes the version, so the two never
 * drift. Before migration 0017 it writes nothing and reads no text.
 */
export async function indexWrites(store: Store, artifactID: string, version: number, title: string, text: () => Promise<string>): Promise<Statement[]> {
  if (!(await textIndexed(store))) return [];
  return [unindex(artifactID), statement("INSERT INTO artifact_text (artifact_id, version, title, body) VALUES (?, ?, ?, ?)", [artifactID, version, title, await text()])];
}

export async function retitleWrites(store: Store, artifactID: string, title: string): Promise<Statement[]> {
  return (await textIndexed(store)) ? [statement("UPDATE artifact_text SET title = ? WHERE artifact_id = ?", [title, artifactID])] : [];
}

export async function unindexWrites(store: Store, artifactID: string): Promise<Statement[]> {
  return (await textIndexed(store)) ? [unindex(artifactID)] : [];
}

/** The text of a version already stored, read from its files. */
export function storedVersionText(blobs: Blobs, blobPrefix: string, files: FileEntry[]): Promise<string> {
  return versionText(files, async (path) => {
    const object = await blobs.get(`${blobPrefix}/${path}`);
    return object ? new Uint8Array(await object.arrayBuffer()) : null;
  });
}

type Stores = Pick<Config, "store" | "blobs">;
type Indexable = { id: string; current_version: number; blob_prefix: string; files: string };

// The trash included, so its search finds what was deleted before migration 0017 too.
const INDEXABLE = `SELECT a.id, a.current_version, v.blob_prefix, v.files FROM artifacts a
  JOIN versions v ON v.artifact_id = a.id AND v.version = a.current_version WHERE a.purged_at IS NULL`;
const UNINDEXED = "(a.id, a.current_version) NOT IN (SELECT artifact_id, version FROM artifact_text)";

const logFailure = (message: string, artifactID: string, error: unknown) =>
  console.error(JSON.stringify({ message, artifact_id: artifactID, error: error instanceof Error ? (error.stack ?? error.message) : String(error) }));

/**
 * Writes an artifact's row from its current version's files, unless a publish, restore or purge got
 * there first. One whose files cannot be read is indexed by its title alone, so it never holds up the
 * rest; its next publish, or marking its row behind, reads them again.
 */
async function indexArtifact({ store, blobs }: Stores, row: Indexable): Promise<boolean> {
  let body = "";
  try {
    body = await storedVersionText(blobs, row.blob_prefix, JSON.parse(row.files) as FileEntry[]);
  } catch (error) {
    logFailure("reading text to index failed; indexing the title alone", row.id, error);
  }
  try {
    const current = "id = ? AND current_version = ? AND purged_at IS NULL";
    const [, written] = await store.batch([
      statement(`DELETE FROM artifact_text WHERE artifact_id = ? AND EXISTS (SELECT 1 FROM artifacts WHERE ${current})`, [row.id, row.id, row.current_version]),
      statement(`INSERT INTO artifact_text (artifact_id, version, title, body) SELECT id, current_version, title, ? FROM artifacts WHERE ${current}`, [
        body,
        row.id,
        row.current_version
      ])
    ]);
    return written.changes > 0;
  } catch (error) {
    logFailure("indexing failed", row.id, error);
    return false;
  }
}

const BATCH = 50;
const BUDGET_MS = 30_000;

/**
 * Indexes up to 50 artifacts not yet purged whose row is missing or holds an older version than their
 * current one, most recently updated first: what was published before migration 0017, and what a
 * publish left behind while it was being applied.
 */
async function indexStaleArtifacts(config: Config, _now: Date, deadline: number): Promise<Record<string, unknown>> {
  if (!(await textIndexed(config.store))) return { skipped: "migration 0017_artifact_text.sql is not applied" };
  const stale = await config.store.query<Indexable>(`${INDEXABLE} AND ${UNINDEXED} ORDER BY a.updated_at DESC LIMIT ?`, [BATCH]);
  let indexed = 0;
  for (const row of stale) {
    if (Date.now() >= deadline) break;
    if (await indexArtifact(config, row)) indexed++;
  }
  return { stale: stale.length, indexed };
}

export const INDEX_TEXT: Job = { name: "index-text", budgetMs: BUDGET_MS, run: indexStaleArtifacts };

/** Indexes every artifact not yet purged that the index lacks or holds an older version of, or with `all` every one again. */
export async function reindexArtifacts(stores: Stores, all: boolean): Promise<{ indexed: number; skipped: number }> {
  await assertSearchEnabled(stores.store);
  let indexed = 0;
  let skipped = 0;
  let after = "";
  for (;;) {
    const page = await stores.store.query<Indexable>(`${INDEXABLE} AND a.id > ?${all ? "" : ` AND ${UNINDEXED}`} ORDER BY a.id LIMIT ?`, [after, BATCH]);
    for (const row of page) {
      if (await indexArtifact(stores, row)) indexed++;
      else skipped++;
    }
    const last = page.at(-1);
    if (!last) return { indexed, skipped };
    after = last.id;
  }
}
