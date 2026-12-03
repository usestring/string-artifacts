import { authorizeArtifact, liveArtifact, updateStatement } from "./artifacts";
import type { Caller } from "./auth";
import { TEAM, type Config } from "./config";
import { renderURL } from "./content";
import { readToken, signToken } from "./crypto_helpers";
import { badRequest, notFound } from "./errors";
import type { Job } from "./jobs";
import { linkByToken, linkOpensForAnyone } from "./links";
import { BrowserGone, OPEN_MS, within, type Viewport } from "./renderer";
import type { Statement, Store } from "./store/store";
import { marks, queryIn, statement } from "./store/store";

/** What a thumbnail pictures: the top of the page at a common desktop width, in the shape link previews show. */
export const THUMBNAIL_SIZE: Viewport = { width: 1200, height: 630 };

const CONTENT_TYPE = "image/jpeg";
const PER_RUN = 6;
const BUDGET_MS = 30_000;
/** The longest one picture may take, cut to what is left of the run; a run starts none with less than MIN_SHOT_MS left. */
const SHOT_MS = 20_000;
const MIN_SHOT_MS = 5_000;
const CLOSE_MS = 5_000;
const MAX_ATTEMPTS = 3;
const RETRY_MS = 3_600_000;
/** How long a render may stay claimed before another run takes it over, as from a run that stopped. */
const STALE_MS = 600_000;
/** How long a signed picture link, the kind Slack fetches, keeps working. */
const SIGNED_SECONDS = 30 * 86_400;

function thumbnailsEnabled(store: Store): Promise<boolean> {
  return store.hasTable("thumbnails");
}

/** Where a version's picture is kept: under the artifact's own prefix, so purging the artifact removes it. */
const blobKey = (artifactID: string, version: number) => `artifacts/${artifactID}/thumbnails/${version}.jpg`;

type Due = { id: string; version: number; owner_id: string; status: "rendering" | "failed" | null; updated_at: string | null };

/**
 * The versions due a picture, newest first: the current version of each live artifact that has none, one that failed
 * an hour ago or more and has tries left, and one a run that stopped left claimed. Each is pictured as its owner
 * opens it, so a disabled owner's pages wait until someone else owns them.
 */
function dueVersions(config: Config, now: Date, limit: number): Promise<Due[]> {
  return config.store.query<Due>(
    `SELECT a.id, a.current_version AS version, a.owner_id, t.status, t.updated_at FROM artifacts a
     JOIN principals o ON o.id = a.owner_id AND o.disabled_at IS NULL
     LEFT JOIN thumbnails t ON t.artifact_id = a.id AND t.version = a.current_version
     WHERE a.deleted_at IS NULL AND a.taken_down_at IS NULL
       AND (t.artifact_id IS NULL OR (t.attempts < ? AND ((t.status = 'failed' AND t.updated_at <= ?) OR (t.status = 'rendering' AND t.updated_at <= ?))))
     ORDER BY a.updated_at DESC, a.id LIMIT ?`,
    [MAX_ATTEMPTS, new Date(now.getTime() - RETRY_MS).toISOString(), new Date(now.getTime() - STALE_MS).toISOString(), limit]
  );
}

/** Takes a version for this run, so overlapping runs never render one twice. */
async function claim(config: Config, due: Due, now: string): Promise<boolean> {
  const claimed =
    due.status === null
      ? await config.store.run("INSERT INTO thumbnails (artifact_id, version, status, attempts, updated_at) VALUES (?, ?, 'rendering', 1, ?) ON CONFLICT (artifact_id, version) DO NOTHING", [
          due.id,
          due.version,
          now
        ])
      : await config.store.run(
          "UPDATE thumbnails SET status = 'rendering', attempts = attempts + 1, error = NULL, updated_at = ? WHERE artifact_id = ? AND version = ? AND status = ? AND updated_at = ?",
          [now, due.id, due.version, due.status, due.updated_at]
        );
  return claimed.changes === 1;
}

const settle = (config: Config, due: Due, columns: Record<string, string | number | null>) => {
  const { sql, params } = updateStatement("thumbnails", columns, "artifact_id = ? AND version = ? AND status = 'rendering'", due.id, due.version);
  return config.store.run(sql, params);
};

/**
 * Renders what is due through the configured browser, opened only when something is: each version's entry page on
 * the content host, inside the content sandbox, as its owner opens it. A version whose page failed to load, or took
 * too long, is marked failed and tried again later. When the browser itself goes away the try is not counted against
 * the page, and the run stops.
 */
export async function renderThumbnails(config: Config, now: Date, deadline: number): Promise<Record<string, unknown>> {
  if (!(await thumbnailsEnabled(config.store))) return { skipped: "thumbnails wait for migration 0024_notifications.sql" };
  if (!config.renderer) return { skipped: "no browser: bind BROWSER or set BROWSER_URL" };
  const due = await dueVersions(config, now, PER_RUN);
  if (due.length === 0 || deadline - Date.now() < MIN_SHOT_MS) return { due: due.length, rendered: 0, failed: 0 };
  const renderer = await within(config.renderer(), OPEN_MS, `The browser did not open within ${OPEN_MS / 1000} seconds`);
  let rendered = 0;
  let failed = 0;
  try {
    for (const version of due) {
      const left = deadline - Date.now();
      if (left < MIN_SHOT_MS) break;
      if (!(await claim(config, version, new Date().toISOString()))) continue;
      try {
        const url = await renderURL(config, version.id, version.version, version.owner_id);
        const limit = Math.min(SHOT_MS, left);
        const picture = await within(renderer.screenshot(url, THUMBNAIL_SIZE), limit, `The browser did not picture the page within ${Math.round(limit / 1000)} seconds`);
        const key = blobKey(version.id, version.version);
        await config.blobs.put(key, picture, CONTENT_TYPE);
        const at = new Date().toISOString();
        await settle(config, version, { status: "ready", blob_key: key, content_type: CONTENT_TYPE, width: THUMBNAIL_SIZE.width, height: THUMBNAIL_SIZE.height, error: null, updated_at: at });
        rendered++;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const gone = error instanceof BrowserGone;
        await config.store.run(
          `UPDATE thumbnails SET status = 'failed', error = ?, updated_at = ?${gone ? ", attempts = attempts - 1" : ""} WHERE artifact_id = ? AND version = ? AND status = 'rendering'`,
          [message.slice(0, 500), new Date().toISOString(), version.id, version.version]
        );
        console.error(JSON.stringify({ message: "thumbnail failed", artifact_id: version.id, version: version.version, error: message }));
        failed++;
        if (gone) break;
      }
    }
  } finally {
    await within(renderer.close(), CLOSE_MS, "The browser did not close").catch(() => {});
  }
  return { due: due.length, rendered, failed };
}

export const RENDER_THUMBNAILS: Job = { name: "render-thumbnails", budgetMs: BUDGET_MS, run: renderThumbnails };

export type Thumbnail = { version: number; blob_key: string; content_type: string; width: number; height: number };

/** The picture of one version of an artifact, while that version is its current one or older; null when it has none yet, and before migration 0024. */
export async function thumbnailOf(config: Config, artifactID: string, version: number): Promise<Thumbnail | null> {
  if (!(await thumbnailsEnabled(config.store))) return null;
  return config.store.first<Thumbnail>(
    `SELECT t.version, t.blob_key, t.content_type, t.width, t.height FROM thumbnails t JOIN artifacts a ON a.id = t.artifact_id
     WHERE t.artifact_id = ? AND t.version = ? AND t.version <= a.current_version AND t.status = 'ready'`,
    [artifactID, version]
  );
}

/** The artifacts among `ids` whose current version has its picture, which none shows before it does. */
export async function thumbnailVersions(config: Config, ids: string[]): Promise<Map<string, number>> {
  if (ids.length === 0 || !(await thumbnailsEnabled(config.store))) return new Map();
  const rows = await queryIn<{ artifact_id: string; version: number }>(config.store, ids, (slice) =>
    statement(
      `SELECT t.artifact_id, t.version FROM thumbnails t JOIN artifacts a ON a.id = t.artifact_id AND t.version = a.current_version
       WHERE t.status = 'ready' AND t.artifact_id IN (${marks(slice)})`,
      slice
    )
  );
  return new Map(rows.map((row) => [row.artifact_id, Number(row.version)]));
}

/** The app path of a version's picture, for a signed-in viewer, or anyone when the page opens for everyone at its address. */
export const thumbnailPath = (artifactID: string, version: number) => `/a/${artifactID}/thumbnail?v=${version}`;

export const thumbnailURL = (config: Config, artifactID: string, version: number) => `${config.appOrigin}${thumbnailPath(artifactID, version)}`;

/** The picture of what a share link opens, for whoever holds the link. */
export const linkThumbnailURL = (config: Config, token: string) => `${config.appOrigin}/s/${token}/thumbnail`;

/**
 * A picture link for an audience that holds no session, such as a Slack workspace an organization connected: it shows
 * the version while the page is still org or public in that organization, checked on every request, for 30 days.
 */
export async function signedThumbnailURL(config: Config, artifactID: string, version: number, organizationID: string, now = Date.now()): Promise<string> {
  return `${config.appOrigin}/thumbnails/${await signToken(config.signingKey, "thumbnail", [artifactID, String(version), organizationID], SIGNED_SECONDS, now)}`;
}

async function pictureResponse(config: Config, thumbnail: Thumbnail | null): Promise<Response> {
  const object = thumbnail ? await config.blobs.get(thumbnail.blob_key) : null;
  if (!thumbnail || !object) throw notFound();
  return new Response(object.body, { headers: { "content-type": thumbnail.content_type, "cache-control": "private, max-age=300", "x-content-type-options": "nosniff" } });
}

function requestedVersion(url: URL): number | undefined {
  const requested = url.searchParams.get("v");
  if (requested === null) return undefined;
  const version = Number(requested);
  if (!Number.isInteger(version) || version < 1) throw badRequest("v must be a version number");
  return version;
}

/** A version's picture, for whoever may open the artifact, as the viewer page decides; the same not-found for anyone else. */
export async function artifactThumbnail(config: Config, caller: Caller | null, id: string, url: URL): Promise<Response> {
  const version = requestedVersion(url);
  const { artifact } = await authorizeArtifact(config, caller, "read", id);
  return pictureResponse(config, await thumbnailOf(config, artifact.id, version ?? artifact.current_version));
}

/** The current picture of what a share link opens, while it previews: the link opens for anyone with nothing to give or spend. */
export async function linkThumbnail(config: Config, token: string): Promise<Response> {
  const link = await linkByToken(config, token);
  if (!link || !linkOpensForAnyone(link, new Date().toISOString())) throw notFound();
  const { artifact } = await authorizeArtifact(config, null, "read", link.artifact_id, { through: "link" });
  return pictureResponse(config, await thumbnailOf(config, artifact.id, artifact.current_version));
}

/**
 * A signed picture link: only while this server still has a Slack app, which serves the team it was signed for, and
 * the page it shows is still org or public in the team.
 */
export async function signedThumbnail(config: Config, token: string): Promise<Response> {
  const [artifactID, version, organizationID] = (await readToken(config.signingKey, "thumbnail", token, 3)) ?? [];
  if (!config.slack || organizationID !== TEAM.id) throw notFound();
  const artifact = await liveArtifact(config, artifactID);
  if (!artifact || artifact.visibility === "private" || artifact.organization_id !== organizationID) throw notFound();
  return pictureResponse(config, await thumbnailOf(config, artifact.id, Number(version)));
}

/** The rows of a purged artifact's pictures, whose files go with its prefix. */
export async function thumbnailPurgeWrites(store: Store, artifactID: string): Promise<Statement[]> {
  return (await thumbnailsEnabled(store)) ? [statement("DELETE FROM thumbnails WHERE artifact_id = ?", [artifactID])] : [];
}
