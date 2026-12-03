import { assertAdmin, checkedReport, reporterAddress, type ReportInput } from "./abuse";
import {
  boundedText,
  decodeFiles,
  deleteBlobs,
  isHeld,
  MAX_DESCRIPTION,
  MAX_TITLE,
  publishArtifact,
  storeFiles,
  type ArtifactSummary,
  type DecodedFile,
  type FileEntry,
  type HeldPublish,
  type PublishResult,
  type UploadFile
} from "./artifacts";
import type { Caller } from "./auth";
import type { Config } from "./config";
import { hmacSign, randomID, randomSecret, readToken, sha256Hex, signToken } from "./crypto_helpers";
import { badRequest, conflict, forbidden, gone, HTTPError, notFound, tooLarge, tooManyRequests } from "./errors";
import { eventStatement, recordsAudit, systemEventStatement, type EventGuard } from "./events";
import type { Job } from "./jobs";
import type { Provenance } from "./provenance";
import { StoreRateLimiter } from "./rate_limit";
import { describeFindings, scanForSecrets } from "./secret_scan";
import { statement } from "./store/store";

/** Where an agent with no key publishes. */
export const UNCLAIMED_PATH = "/api/v1/unclaimed";
/** How long a page published with no key lasts unless someone claims it. */
export const UNCLAIMED_HOURS = 24;
const LIFETIME_MS = UNCLAIMED_HOURS * 3600_000;
/** How long a frame's address opens the page, which a preview or claim page mints afresh on every visit. */
const FRAME_SECONDS = 3600;
/** What randomSecret makes: 256 bits, URL-safe. */
const TOKEN = /^[\w-]{43}$/;
const BATCH = 20;
const BUDGET_MS = 30_000;
const KEPT_MS = 30 * 24 * 3600_000;

/** Publishing with no key: on once KEYLESS_PUBLISH is true and migration 0032 has made its tables. */
export async function unclaimedEnabled(config: Config): Promise<boolean> {
  return config.keyless.enabled && (await config.store.hasTable("unclaimed_pages"));
}

export type UnclaimedInput = { title: string; description?: string; files: UploadFile[]; provenance?: Provenance };

/** What a publish with no key answers, the only time its two links are shown. */
export type PublishedUnclaimed = { id: string; title: string; preview_url: string; claim_url: string; expires_at: string; bytes: number };

type PageRow = {
  id: string;
  title: string;
  description: string;
  blob_prefix: string;
  files: string;
  bytes: number;
  provenance: string | null;
  ip_hash: string;
  state: "unclaimed" | "claimed" | "removed";
  created_at: string;
  expires_at: string;
  purge_claim: string | null;
  purged_at: string | null;
};

/** Neither claimed, removed nor purged, and not past its expiry: what both links and the frame open. */
const isLive = (page: PageRow, now: string) => page.state === "unclaimed" && page.purge_claim === null && page.purged_at === null && page.expires_at > now;

const LIVE = "purged_at IS NULL AND state = 'unclaimed' AND expires_at > ?";

/**
 * The client's network, which the rate limit and the caps count: an address, or for IPv6 the /64 a host is handed
 * whole, so it cannot step around them one address at a time.
 */
export function networkOf(ip: string): string {
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [head, tail] = ip.toLowerCase().split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = tail === undefined ? front : [...front, ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back];
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** Keyed as reports key an address, so its hash cannot be reversed by hashing every address. */
function networkHash(config: Config, request: Request): Promise<string> {
  return hmacSign(config.signingKey, `address:${networkOf(request.headers.get("cf-connecting-ip") ?? "unknown")}`);
}

/**
 * Records a refusal of a publish with no key, at most one a minute for each network, since anyone can send as many
 * as they like, and throws it.
 */
async function refuse(config: Config, address: string, refusal: HTTPError): Promise<never> {
  if (await new StoreRateLimiter(config.store, "keyless_refusals", 1, 60_000).limit(address)) {
    const event = systemEventStatement(
      "unclaimed.refused",
      null,
      { result: "denied", deny_reason: refusal.message, status: refusal.status, address },
      new Date().toISOString(),
      undefined,
      await recordsAudit(config.store)
    );
    await config.store.run(event.sql, event.params);
  }
  throw refusal;
}

/** Refuses a publish when its network, or everyone together, has as many unclaimed pages waiting as the caps allow. */
async function assertRoom(config: Config, address: string, now: string): Promise<void> {
  const counts = await config.store.first<{ mine: number; everyone: number }>(
    `SELECT (SELECT COUNT(*) FROM unclaimed_pages WHERE ip_hash = ? AND ${LIVE}) AS mine, (SELECT COUNT(*) FROM unclaimed_pages WHERE ${LIVE}) AS everyone`,
    [address, now, now]
  );
  const { livePerAddress, liveMax } = config.keyless;
  if (Number(counts?.mine ?? 0) >= livePerAddress) {
    await refuse(config, address, tooManyRequests(`Your network has as many unclaimed pages waiting as it may (${livePerAddress}); claim one or wait for one to expire`));
  }
  if (Number(counts?.everyone ?? 0) >= liveMax) {
    await refuse(config, address, tooManyRequests(`This server has as many unclaimed pages waiting as it keeps (${liveMax}); try again later, or publish with a key`));
  }
}

const pageTooLarge = (config: Config) =>
  tooLarge(`A page published with no key holds at most ${config.keyless.files} files and ${config.keyless.bytes / 1024 / 1024} MB; publish with a key for more`);

/**
 * The hash of the caller's network, once its body is JSON no larger than a page may be, and it and everyone together are
 * within the publishes a minute with no key; all before the body is read. Only JSON, which a browser sends across sites
 * only after a preflight this route never answers, so no site makes its visitors publish.
 */
export async function admitUnclaimed(config: Config, request: Request): Promise<string> {
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) throw badRequest("Send the page as JSON, with content-type: application/json");
  const address = await networkHash(config, request);
  // WHY: base64 makes a file a third larger, and the JSON around the files adds a little; a megabyte covers that.
  if (Number(request.headers.get("content-length") ?? 0) > (config.keyless.bytes * 4) / 3 + 1024 * 1024) await refuse(config, address, pageTooLarge(config));
  if (!(await config.rateLimits.keyless_publishes.limit(address))) {
    await refuse(config, address, tooManyRequests("Too many publishes with no key from your network; wait a minute and try again"));
  }
  if (!(await new StoreRateLimiter(config.store, "keyless_global", config.keyless.globalPerMinute, 60_000).limit("all"))) {
    await refuse(config, address, tooManyRequests("Too many pages are being published with no key right now; wait a minute, or publish with a key"));
  }
  return address;
}

/**
 * Publishes a page with no key, from `address`, which admitUnclaimed let in: within the size caps and the caps on pages
 * waiting, and with no secret in any file. The page waits 24 hours for a person to claim it, and only digests of its
 * two links are kept.
 */
export async function publishUnclaimed(config: Config, address: string, input: UnclaimedInput): Promise<PublishedUnclaimed> {
  const title = boundedText(input.title, "title", MAX_TITLE);
  if (!title) throw badRequest("A page needs a title");
  const description = boundedText(input.description, "description", MAX_DESCRIPTION) ?? "";
  let files: DecodedFile[] = [];
  try {
    files = decodeFiles(config, input.files, config.keyless);
  } catch (error) {
    if (!(error instanceof HTTPError) || error.status !== 413) throw error;
    await refuse(config, address, pageTooLarge(config));
  }
  const findings = scanForSecrets(files.map((file) => ({ path: file.path, contentType: file.contentType, bytes: file.bytes })));
  if (findings.length > 0) {
    await refuse(
      config,
      address,
      badRequest(`This looks like it holds secrets, so it cannot be published with no key: ${describeFindings(findings)}. Remove them and rotate any that are real`)
    );
  }
  const now = new Date();
  const at = now.toISOString();
  await assertRoom(config, address, at);

  const id = randomID("art");
  const prefix = `artifacts/${id}/${randomID("up")}`;
  const preview = randomSecret();
  const claim = randomSecret();
  const expiresAt = new Date(now.getTime() + LIFETIME_MS).toISOString();
  const bytes = files.reduce((sum, file) => sum + file.bytes.length, 0);
  let inserted = 0;
  try {
    const manifest = await storeFiles(config, prefix, files);
    const { livePerAddress, liveMax } = config.keyless;
    // WHY: the caps are counted in the insert itself, so publishes at the same moment cannot all take the last place.
    // Postgres types a SELECT list's parameters as text, so the integer column needs its cast.
    const [written] = await config.store.batch([
      statement(
        `INSERT INTO unclaimed_pages (id, title, description, blob_prefix, files, bytes, provenance, preview_hash, claim_hash, ip_hash, created_at, expires_at)
         SELECT ?, ?, ?, ?, ?, CAST(? AS INTEGER), ?, ?, ?, ?, ?, ?
         WHERE (SELECT COUNT(*) FROM unclaimed_pages WHERE ip_hash = ? AND ${LIVE}) < ? AND (SELECT COUNT(*) FROM unclaimed_pages WHERE ${LIVE}) < ?`,
        [
          id,
          title,
          description,
          prefix,
          JSON.stringify(manifest),
          bytes,
          input.provenance ? JSON.stringify(input.provenance) : null,
          await sha256Hex(preview),
          await sha256Hex(claim),
          address,
          at,
          expiresAt,
          address,
          at,
          livePerAddress,
          at,
          liveMax
        ]
      ),
      systemEventStatement(
        "unclaimed.publish",
        id,
        { title, bytes, files: files.length, expires_at: expiresAt, address },
        at,
        { sql: "EXISTS (SELECT 1 FROM unclaimed_pages WHERE id = ?)", values: [id] },
        await recordsAudit(config.store)
      )
    ]);
    inserted = written.changes;
  } finally {
    if (inserted === 0) await deleteBlobs(config, `${prefix}/`);
  }
  if (inserted === 0) {
    await assertRoom(config, address, at);
    throw conflict("Another page took the last place at the same moment; try again");
  }
  return { id, title, preview_url: `${config.appOrigin}/preview/${preview}`, claim_url: `${config.appOrigin}/claim/${claim}`, expires_at: expiresAt, bytes };
}

const GONE = "This page was claimed, removed or expired";

/** A page a preview or claim link names while it is live: 404 for a token that never was, 410 once claimed, removed or expired. */
async function livePage(config: Config, link: "preview" | "claim", token: string): Promise<PageRow> {
  const page =
    TOKEN.test(token) && (await unclaimedEnabled(config))
      ? await config.store.first<PageRow>(`SELECT * FROM unclaimed_pages WHERE ${link === "preview" ? "preview_hash" : "claim_hash"} = ?`, [await sha256Hex(token)])
      : null;
  if (!page) throw notFound("link");
  if (!isLive(page, new Date().toISOString())) throw gone(GONE);
  return page;
}

/** The title of the page a live preview link opens, for its report form. */
export async function unclaimedTitle(config: Config, token: string): Promise<string> {
  return (await livePage(config, "preview", token)).title;
}

/** What a preview or claim link's page shows, with the address its frame loads the page from. */
export type OpenUnclaimed = { id: string; title: string; bytes: number; created_at: string; expires_at: string; frame_url: string };

/**
 * The page a live link opens. Its frame's address names the page alone for an hour at most; the content origin checks
 * on every request that the page is still unclaimed, and serves it only into a frame.
 */
export async function openUnclaimed(config: Config, link: "preview" | "claim", token: string): Promise<OpenUnclaimed> {
  const page = await livePage(config, link, token);
  const seconds = Math.max(1, Math.min(FRAME_SECONDS, Math.ceil((Date.parse(page.expires_at) - Date.now()) / 1000)));
  const frame = await signToken(config.signingKey, "unclaimed", [page.id], seconds);
  return { id: page.id, title: page.title, bytes: page.bytes, created_at: page.created_at, expires_at: page.expires_at, frame_url: `${config.contentOrigin}/u/${frame}/index.html` };
}

/** The stored file a frame token reaches, while its page is live; null for anything else. */
export async function unclaimedFile(config: Config, token: string, path: string): Promise<{ prefix: string; file: FileEntry } | null> {
  const [id] = (await readToken(config.signingKey, "unclaimed", token, 1)) ?? [];
  if (!id || !(await unclaimedEnabled(config))) return null;
  const page = await config.store.first<PageRow>("SELECT * FROM unclaimed_pages WHERE id = ?", [id]);
  if (!page || !isLive(page, new Date().toISOString())) return null;
  const file = (JSON.parse(page.files) as FileEntry[]).find((entry) => entry.path === path);
  return file ? { prefix: page.blob_prefix, file } : null;
}

/**
 * Makes a live page the caller's: version 1 of a new private artifact with the page's id, filed where their own new
 * page goes, published as any publish of theirs is, so who may publish, quotas and visibility apply. Its batch marks the
 * page claimed only while it is still unclaimed, unexpired and untouched by the purge job, and otherwise aborts, so one
 * person claims it; it moves the page's open reports to the artifact's too.
 */
export async function claimUnclaimed(config: Config, caller: Caller, token: string): Promise<ArtifactSummary> {
  const page = await livePage(config, "claim", token);
  const now = new Date().toISOString();
  // WHY: a page no longer unclaimed gets a state its CHECK refuses, which undoes the whole batch, the publish with it.
  const claiming = statement(
    `UPDATE unclaimed_pages SET state = CASE WHEN state = 'unclaimed' AND purge_claim IS NULL AND purged_at IS NULL AND expires_at > ? THEN 'claimed' ELSE 'claimed again' END,
       claimed_by = ?, claimed_at = ? WHERE id = ?`,
    [now, caller.principal.id, now, page.id]
  );
  const reports = [
    statement(
      `INSERT INTO abuse_reports (id, artifact_id, reason, reporter_email, ip_hash, created_at)
       SELECT id, page_id, reason, reporter_email, ip_hash, created_at FROM unclaimed_reports WHERE page_id = ? AND handled_at IS NULL`,
      [page.id]
    ),
    statement("UPDATE unclaimed_reports SET handled_at = ?, outcome = 'claimed' WHERE page_id = ? AND handled_at IS NULL", [now, page.id])
  ];
  let claimed: PublishResult | HeldPublish;
  try {
    claimed = await publishArtifact(config, caller, {
      title: page.title,
      description: page.description,
      visibility: "private",
      files: [],
      stored: { prefix: page.blob_prefix, files: JSON.parse(page.files) as FileEntry[], warnings: [] },
      newID: page.id,
      provenance: page.provenance ? (JSON.parse(page.provenance) as Provenance) : undefined,
      event: { action: "unclaimed.claim", detail: { published_at: page.created_at, expires_at: page.expires_at, address: page.ip_hash } },
      claim: {
        before: [claiming],
        after: reports,
        cannotWait: forbidden("Its folder asks a person to review what is published there, and a claim cannot wait for review")
      }
    });
  } catch (error) {
    if (error instanceof HTTPError) throw error;
    const after = await config.store.first<PageRow>("SELECT * FROM unclaimed_pages WHERE id = ?", [page.id]);
    if (after && !isLive(after, new Date().toISOString())) throw gone(GONE);
    throw error;
  }
  if (isHeld(claimed)) throw new Error(`the claim of ${page.id} was held for review`);
  return claimed;
}

/** Anyone holding a live page's preview link can report it, signed in or not. */
export async function reportUnclaimed(config: Config, request: Request, caller: Caller | null, token: string, input: ReportInput): Promise<void> {
  const page = await livePage(config, "preview", token);
  const ipHash = await reporterAddress(config, request);
  const { reason, email } = checkedReport(input);
  const id = randomID("rep");
  const now = new Date().toISOString();
  const detail = { report_id: id, address: ipHash };
  await config.store.batch([
    statement("INSERT INTO unclaimed_reports (id, page_id, reason, reporter_email, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)", [id, page.id, reason, email, ipHash, now]),
    caller
      ? eventStatement(caller, "unclaimed.report", page.id, detail, now)
      : systemEventStatement("unclaimed.report", page.id, { ...detail, visitor: "anonymous" }, now, undefined, await recordsAudit(config.store))
  ]);
}

export type ReportedUnclaimed = {
  id: string;
  page_id: string;
  title: string;
  bytes: number;
  reason: string;
  reporter_email: string | null;
  created_at: string;
  expires_at: string;
};

/** What /admin shows: how many pages wait to be claimed, and the open reports on them; null before migration 0032. */
export async function unclaimedOverview(config: Config): Promise<{ live: number; reports: ReportedUnclaimed[] } | null> {
  if (!(await config.store.hasTable("unclaimed_pages"))) return null;
  const now = new Date().toISOString();
  const [live, reports] = await Promise.all([
    config.store.first<{ n: number }>(`SELECT COUNT(*) AS n FROM unclaimed_pages WHERE ${LIVE}`, [now]),
    config.store.query<ReportedUnclaimed>(
      `SELECT r.id, r.page_id, p.title, p.bytes, r.reason, r.reporter_email, r.created_at, p.expires_at
       FROM unclaimed_reports r JOIN unclaimed_pages p ON p.id = r.page_id
       WHERE r.handled_at IS NULL AND p.purged_at IS NULL AND p.purge_claim IS NULL AND p.state = 'unclaimed' AND p.expires_at > ?
       ORDER BY r.created_at DESC LIMIT 100`,
      [now]
    )
  ]);
  return { live: Number(live?.n ?? 0), reports };
}

const REMOVING = "remove unclaimed pages and dismiss reports on them";

/** An admin removes a live page: its links stop at once, its reports close, and the purge job removes its files on its next run. */
export async function removeUnclaimed(config: Config, caller: Caller, pageID: string): Promise<void> {
  assertAdmin(caller, REMOVING);
  const now = new Date().toISOString();
  const removed: EventGuard = { sql: "EXISTS (SELECT 1 FROM unclaimed_pages WHERE id = ? AND state = 'removed' AND removed_by = ?)", values: [pageID, caller.principal.id] };
  const [changed] = await config.store.batch([
    statement("UPDATE unclaimed_pages SET state = 'removed', removed_by = ? WHERE id = ? AND state = 'unclaimed' AND purge_claim IS NULL AND purged_at IS NULL", [
      caller.principal.id,
      pageID
    ]),
    statement(`UPDATE unclaimed_reports SET handled_at = ?, handled_by = ?, outcome = 'removed' WHERE page_id = ? AND handled_at IS NULL AND ${removed.sql}`, [
      now,
      caller.principal.id,
      pageID,
      ...removed.values
    ]),
    eventStatement(caller, "unclaimed.remove", pageID, {}, now, removed)
  ]);
  if (changed.changes === 0) throw conflict("This page was claimed, removed or purged already");
}

export async function dismissUnclaimedReport(config: Config, caller: Caller, reportID: string): Promise<void> {
  assertAdmin(caller, REMOVING);
  await config.store.run("UPDATE unclaimed_reports SET handled_at = ?, handled_by = ?, outcome = 'dismissed' WHERE id = ? AND handled_at IS NULL", [
    new Date().toISOString(),
    caller.principal.id,
    reportID
  ]);
}

type DueRow = { id: string; blob_prefix: string; state: string; expires_at: string };

/**
 * Removes the files of up to 20 pages nobody claimed in time, or that an admin removed, oldest first, closes their open
 * reports, and records each. It claims a page before removing anything, which a claim then cannot get past, and the
 * mark expires after the job's budget, so an interrupted removal is retried. Rows of pages claimed or purged 30 days
 * ago go, their events staying in the log.
 */
export async function purgeUnclaimed(config: Config, now: Date, deadline: number): Promise<Record<string, unknown>> {
  const { store } = config;
  if (!(await store.hasTable("unclaimed_pages"))) return { skipped: "migration 0032_unclaimed.sql is not applied" };
  const at = now.toISOString();
  const expiredBefore = new Date(now.getTime() - BUDGET_MS).toISOString();
  const due = "purged_at IS NULL AND (state = 'removed' OR (state = 'unclaimed' AND expires_at <= ?)) AND (purge_claim IS NULL OR purge_claim <= ?)";
  const rows = await store.query<DueRow>(`SELECT id, blob_prefix, state, expires_at FROM unclaimed_pages WHERE ${due} ORDER BY expires_at LIMIT ?`, [at, expiredBefore, BATCH]);
  const audited = rows.length > 0 && (await recordsAudit(store));
  let purged = 0;
  let unfinished = 0;
  for (const row of rows) {
    if (Date.now() >= deadline) break;
    const mark = `${at}:${crypto.randomUUID()}`;
    const claim = await store.run(`UPDATE unclaimed_pages SET purge_claim = ? WHERE id = ? AND ${due}`, [mark, row.id, at, expiredBefore]);
    if (claim.changes === 0) continue;
    let removal = { deleted: 0, done: false };
    try {
      removal = await deleteBlobs(config, `${row.blob_prefix}/`, deadline);
    } catch (error) {
      console.error(JSON.stringify({ message: "unclaimed purge failed", page_id: row.id, error: error instanceof Error ? (error.stack ?? error.message) : String(error) }));
    }
    if (removal.done) {
      const [, completed] = await store.batch([
        systemEventStatement(
          "unclaimed.purge",
          row.id,
          { expires_at: row.expires_at, removed: row.state === "removed", objects: removal.deleted },
          at,
          { sql: "EXISTS (SELECT 1 FROM unclaimed_pages WHERE id = ? AND purge_claim = ? AND purged_at IS NULL)", values: [row.id, mark] },
          audited
        ),
        statement("UPDATE unclaimed_pages SET purged_at = ? WHERE id = ? AND purge_claim = ? AND purged_at IS NULL", [at, row.id, mark]),
        statement("UPDATE unclaimed_reports SET handled_at = ?, outcome = 'expired' WHERE page_id = ? AND handled_at IS NULL", [at, row.id])
      ]);
      purged += completed.changes;
    } else {
      // WHY: moving its expiry to now puts it behind every other due page, so one that keeps failing never holds up the rest.
      await store.run("UPDATE unclaimed_pages SET purge_claim = NULL, expires_at = ? WHERE id = ? AND purge_claim = ?", [at, row.id, mark]);
      unfinished++;
    }
  }
  const before = new Date(now.getTime() - KEPT_MS).toISOString();
  const ended = "(purged_at < ? OR (purged_at IS NULL AND state = 'claimed' AND claimed_at < ?))";
  const [, pruned] = await store.batch([
    statement(`DELETE FROM unclaimed_reports WHERE page_id IN (SELECT id FROM unclaimed_pages WHERE ${ended})`, [before, before]),
    statement(`DELETE FROM unclaimed_pages WHERE ${ended}`, [before, before])
  ]);
  return { due: rows.length, purged, unfinished, pruned: pruned.changes };
}

export const PURGE_UNCLAIMED: Job = { name: "purge-unclaimed", budgetMs: BUDGET_MS, run: purgeUnclaimed };
