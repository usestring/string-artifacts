import { viewPurgeWrites } from "./analytics";
import { deleteBlobs, recordsTrash } from "./artifacts";
import type { Config } from "./config";
import { dataFileWipes, wipeDataFilesOfPurged } from "./data_files";
import { artifactIn, recordsAudit, systemEventStatement } from "./events";
import type { Job } from "./jobs";
import { claimWipes } from "./knowledge";
import { removeExportCopies } from "./org_export";
import { pageErrorPurgeWrites } from "./page_errors";
import { unindexWrites } from "./search";
import { stateWipes } from "./state";
import { statement } from "./store/store";
import { thumbnailPurgeWrites } from "./thumbnails";

const BATCH = 20;
const BUDGET_MS = 30_000;
/** How many data files' rows that a finished purge left one run removes. */
const LEFT_ROWS = 500;

type DueRow = { id: string; deleted_at: string; purge_after: string };

/**
 * Removes the files, data files, search text, saved state, claims, views and page errors of up to 20 artifacts whose
 * trash window has ended, oldest first, their copies in exports too, and records each purge; then some of the data
 * files' rows that a purge by code from before them left.
 */
export async function purgeDueArtifacts(config: Config, now: Date, deadline: number): Promise<Record<string, unknown>> {
  const { store } = config;
  if (!(await recordsTrash(store))) return { skipped: "migration 0005_trash.sql is not applied" };
  const at = now.toISOString();
  const expiredBefore = new Date(now.getTime() - BUDGET_MS).toISOString();
  const claimable = "(purged_at IS NULL OR (purged_at LIKE 'claiming:%' AND substr(purged_at, 10, 24) <= ?))";
  const results = await store.query<DueRow>(
    `SELECT id, deleted_at, purge_after FROM artifacts
     WHERE deleted_at IS NOT NULL AND ${claimable} AND purge_after <= ? ORDER BY purge_after LIMIT ?`,
    [expiredBefore, at, BATCH]
  );
  const audited = results.length > 0 && (await recordsAudit(store));
  let purged = 0;
  let unfinished = 0;
  for (const row of results) {
    if (Date.now() >= deadline) break;
    // WHY: a claim blocks restores, but expires after the job budget so an interrupted deletion can be retried.
    const token = `claiming:${at}:${crypto.randomUUID()}`;
    const claim = await store.run(
      `UPDATE artifacts SET purged_at = ? WHERE id = ? AND deleted_at IS NOT NULL AND ${claimable} AND purge_after <= ?`,
      [token, row.id, expiredBefore, at]
    );
    if (claim.changes === 0) continue;
    let removal = { deleted: 0, done: false };
    try {
      const files = await deleteBlobs(config, `artifacts/${row.id}/`, deadline);
      // WHY: assigned only once the export copies are gone too, so a failure there leaves the purge unfinished.
      removal = { deleted: files.deleted, done: files.done && (await removeExportCopies(config, row.id, deadline)) };
    } catch (error) {
      console.error(
        JSON.stringify({ message: "purge failed", artifact_id: row.id, error: error instanceof Error ? error.stack ?? error.message : String(error) })
      );
    }
    if (removal.done) {
      const owned = { where: "purged_at = ?", values: [token] };
      const [, completed] = await store.batch([
        systemEventStatement(
          "artifact.purge",
          row.id,
          { deleted_at: row.deleted_at, purge_after: row.purge_after, objects: removal.deleted },
          at,
          artifactIn(row.id, owned),
          audited
        ),
        statement("UPDATE artifacts SET purged_at = ? WHERE id = ? AND purged_at = ?", [at, row.id, token]),
        ...(await unindexWrites(store, row.id)),
        ...(await stateWipes(store, row.id)),
        ...(await dataFileWipes(store, row.id)),
        ...(await claimWipes(store, row.id)),
        ...(await viewPurgeWrites(store, row.id)),
        ...(await pageErrorPurgeWrites(store, row.id)),
        ...(await thumbnailPurgeWrites(store, row.id))
      ]);
      purged += completed.changes;
    } else {
      // WHY: the release keeps the artifact due, so it stays unrestorable, and moving purge_after to now
      // puts it behind every other due artifact, so one that keeps failing never holds up the rest.
      await store.run("UPDATE artifacts SET purged_at = NULL, purge_after = ? WHERE id = ? AND purged_at = ?", [at, row.id, token]);
      unfinished++;
    }
  }
  const left = Date.now() < deadline ? await wipeDataFilesOfPurged(store, LEFT_ROWS) : 0;
  return { due: results.length, purged, unfinished, ...(left > 0 ? { left_data_files: left } : {}) };
}

export const PURGE_TRASH: Job = { name: "purge-trash", budgetMs: BUDGET_MS, run: purgeDueArtifacts };
