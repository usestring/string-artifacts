import { pageOptsOut, readReport } from "./analytics";
import { authorizeArtifact } from "./artifacts";
import type { Caller } from "./auth";
import type { Config } from "./config";
import { sha256Hex } from "./crypto_helpers";
import { badRequest, notEnabled } from "./errors";
import type { Job } from "./jobs";
import { statement, type Statement, type Store } from "./store/store";
import { DAY_MS } from "./time";

export const PAGE_ERRORS_NOT_ENABLED = "Page errors are not recorded yet: this server's database is waiting for migration 0037_page_errors.sql";

export const PAGE_ERROR_KINDS = ["error", "unhandledrejection", "resource"] as const;
export type PageErrorKind = (typeof PAGE_ERROR_KINDS)[number];

/** How many distinct errors one artifact keeps; a page that throws in a loop counts up the ones it has. */
export const MAX_ERRORS_PER_ARTIFACT = 100;
/** How many reports one page load sends at most. */
const REPORTS_PER_LOAD = 10;
const MAX_MESSAGE = 1000;
const MAX_SOURCE = 500;
/** The shortest field value the reporter takes out of a report; a shorter one would take bits out of words. */
const MIN_TYPED = 3;
/** Room for the longest message and file the reporter sends, in any script and escaped as JSON. */
const MAX_REPORT_BYTES = 8192;
const KEEP_DAYS = 30;

export type PageError = {
  version: number;
  kind: PageErrorKind;
  message: string;
  /** The file it came from, as a path in the page's version, or another host's address; null when the browser said none. */
  source: string | null;
  line: number | null;
  column: number | null;
  count: number;
  first_at: string;
  last_at: string;
};

export function pageErrorsEnabled(config: Config): Promise<boolean> {
  return config.store.hasTable("page_errors");
}

/**
 * The script the content host adds after an artifact's index.html opens, before the page's own scripts can throw: it
 * sends each distinct uncaught error, unhandled rejection and file that failed to load, up to ten a load, to `reportURL`.
 * It sends what the browser says, less what is typed in the page's fields, and nothing about the viewer. It is one
 * line, so each line of the page keeps its number.
 */
function reporterTag(reportURL: string): string {
  // WHY: a field's value is often what a viewer typed, and a page's own messages and failed addresses can repeat it.
  // Longest first, so one value inside another goes whole; buttons, checkboxes and radios hold the page's own values.
  const script = `(() => {
  const url = ${JSON.stringify(reportURL)}, seen = new Set();
  let left = ${REPORTS_PER_LOAD};
  const send = (kind, message, source, line, column) => {
    if (left <= 0) return;
    const typed = Array.from(document.querySelectorAll("input, select, textarea"), (field) => (/^(button|checkbox|image|radio|reset|submit)$/.test(field.type) ? "" : field.value)).filter((value) => value.length >= ${MIN_TYPED}).sort((a, b) => b.length - a.length);
    const text = (value, max) => typed.reduce((out, value) => out.split(value).join("\\u2026"), String(value == null ? "" : value)).slice(0, max);
    const body = JSON.stringify({ kind, message: text(message, ${MAX_MESSAGE}), source: text(source, ${MAX_SOURCE * 4}), line, column });
    if (seen.has(body)) return;
    seen.add(body);
    left--;
    try { navigator.sendBeacon(url, body); } catch {}
  };
  addEventListener("error", (event) => {
    if (event instanceof ErrorEvent) {
      send("error", event.message, event.filename, event.lineno || null, event.colno || null);
    } else if (event.target instanceof Element) {
      const element = event.target;
      send("resource", "Failed to load " + element.tagName.toLowerCase(), element.currentSrc || element.src || element.href, null, null);
    }
  }, true);
  addEventListener("unhandledrejection", (event) => send("unhandledrejection", event.reason, null, null, null));
})();`;
  return `<script data-string-artifacts="errors">${script.replace(/\n\s*/g, "")}</script>`;
}

/**
 * Where the content host adds the reporter: after a page's opening, which ends `column` characters into `line`, with
 * `besides` characters of its other scripts there.
 */
export type Placement = { line: number; column: number; besides: number };

/** Where a view's page sends its reports, saying where the added scripts sit so a column can be read as published. */
const reportURL = (config: Config, token: string, at: string) => `${config.contentOrigin}/__errors/${token}?at=${at}`;

/** The reporter for a view of `page`, an entry index.html; "" when it carries `<meta name="string-artifacts" content="no-errors">`. */
export function errorReporter(config: Config, token: string, page: Uint8Array, place: Placement): string {
  // WHY: latin1 decodes each byte to one character, so the page's own encoding cannot hide the tag.
  if (pageOptsOut(new TextDecoder("latin1").decode(page), "no-errors")) return "";
  return reporterTag(reportURL(config, token, `${place.line}.${place.column}.${place.besides}`));
}

type Report = { kind: PageErrorKind; message: string; source: string | null; line: number | null; column: number | null };

const position = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value > 0 && value < 10_000_000 ? value : null);

export async function readPageError(request: Request): Promise<Report> {
  const body = await readReport(request, MAX_REPORT_BYTES, "A page error report is at most 8 KB");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw badRequest("A page error report is a JSON object");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw badRequest("A page error report is a JSON object");
  const report = parsed as Record<string, unknown>;
  if (!PAGE_ERROR_KINDS.includes(report.kind as PageErrorKind)) throw badRequest("kind is error, unhandledrejection or resource");
  const message = typeof report.message === "string" ? report.message : "";
  return {
    kind: report.kind as PageErrorKind,
    message,
    source: typeof report.source === "string" && report.source ? report.source : null,
    line: position(report.line),
    column: position(report.column)
  };
}

/**
 * An email address, which names a viewer wherever a page put it: anything either side of an @, so what is left of one
 * where the reporter took part of it out goes too.
 */
const EMAIL = /[^\s@"'`<>()[\]{},;:/?#&=]+@[^\s@"'`<>()[\]{},;:/?#&=]+/g;
/** A web address in a message. */
const ADDRESS = /\b[a-z][a-z\d+.-]*:\/\/[^\s"'`<>()[\]{}]+/gi;

/** An address cut to its origin: its path and query can hold what a viewer typed, or who they are. */
function originOf(address: string): string {
  try {
    const { origin } = new URL(address);
    return origin === "null" ? "…" : origin;
  } catch {
    return "…";
  }
}

/**
 * Where an error came from, without the view token, which reads the page as its viewer: a file of the page's own version
 * by its path, another host's file by its origin, and nothing else.
 */
function sourceOf(config: Config, token: string, source: string | null): string | null {
  if (!source) return null;
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return null;
  }
  const own = `/t/${token}/`;
  if (url.origin === config.contentOrigin) {
    if (!url.pathname.startsWith(own)) return null;
    const path = url.pathname.slice(own.length);
    return (safeDecode(path) || "index.html").replace(EMAIL, "…").slice(0, MAX_SOURCE);
  }
  return /^https?:$/.test(url.protocol) ? url.origin : null;
}

function safeDecode(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * A message with the page's address made a path, the token and email addresses taken out and other addresses cut to
 * their origin, on one line.
 */
function messageOf(config: Config, token: string, message: string): string {
  const plain = message.split(`${config.contentOrigin}/t/${token}/`).join("").split(token).join("…").replace(ADDRESS, originOf).replace(EMAIL, "…");
  return plain.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MAX_MESSAGE) || "(no message)";
}

/**
 * A column as the page was published. The scripts the content host adds after a page's opening share that line, so a
 * column after them there counts their characters too; `at`, from the report's address, says where they are.
 */
function columnOf(config: Config, view: View, error: Pick<Report, "source" | "line" | "column">): number | null {
  const [line, column, besides] = /^(\d{1,7})\.(\d{1,7})\.(\d{1,7})$/.exec(view.at ?? "")?.slice(1).map(Number) ?? [];
  if (error.source !== "index.html" || error.line !== line || error.column === null) return error.column;
  const added = besides + reporterTag(reportURL(config, view.token, view.at ?? "")).length;
  return error.column > column + added ? error.column - added : error.column;
}

/** A view that sent a report: what its token reads, the token, and the `at` its reporter sent with it. */
type View = { artifactID: string; version: number; token: string; at: string | null };

/**
 * Records one report from a view of `artifactID` at `version`: counts it up when the artifact has it already, and adds it
 * while the artifact has fewer than MAX_ERRORS_PER_ARTIFACT.
 */
export async function recordPageError(config: Config, view: View, report: Report, now = new Date()): Promise<void> {
  const { store } = config;
  const source = sourceOf(config, view.token, report.source);
  const error = { ...report, message: messageOf(config, view.token, report.message), source, column: columnOf(config, view, { ...report, source }) };
  const fingerprint = (await sha256Hex(JSON.stringify([view.version, error.kind, error.message, error.source, error.line, error.column]))).slice(0, 32);
  const at = now.toISOString();
  const thisError = "artifact_id = ? AND fingerprint = ?";
  const countUp = statement(`UPDATE page_errors SET count = count + 1, last_at = ? WHERE ${thisError}`, [at, view.artifactID, fingerprint]);
  if ((await store.run(countUp.sql, countUp.params)).changes > 0) return;
  // WHY: Postgres reads each statement of a batch afresh, so taking the artifact's row first, as writeState does, queues
  // a view adding another error behind this one, whose count then includes it; D1 and SQLite run one batch at a time.
  // Only a new error gets here, so a page that throws on every view does not write the artifact's row each time.
  await store.batch([
    statement("UPDATE artifacts SET current_version = current_version WHERE id = ?", [view.artifactID]),
    countUp,
    // WHY: Postgres types a SELECT list's parameters as text, so the integer columns need their casts.
    statement(
      `INSERT INTO page_errors (artifact_id, fingerprint, version, kind, message, source, line, col, count, first_at, last_at)
       SELECT ?, ?, CAST(? AS INTEGER), ?, ?, ?, CAST(? AS INTEGER), CAST(? AS INTEGER), 1, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM page_errors WHERE ${thisError}) AND (SELECT COUNT(*) FROM page_errors WHERE artifact_id = ?) < ?`,
      [view.artifactID, fingerprint, view.version, error.kind, error.message, error.source, error.line, error.column, at, at, view.artifactID, fingerprint, view.artifactID, MAX_ERRORS_PER_ARTIFACT]
    )
  ]);
}

type PageErrorRow = Omit<PageError, "column"> & { col: number | null };

/** An artifact's recorded errors, newest first, for its editors: what viewers' browsers said, which is untrusted. */
export async function listPageErrors(
  config: Config,
  caller: Caller,
  artifactID: string,
  version?: number
): Promise<{ artifact_id: string; errors: PageError[]; untrusted: true }> {
  if (!(await pageErrorsEnabled(config))) throw notEnabled(PAGE_ERRORS_NOT_ENABLED);
  await authorizeArtifact(config, caller, "page_errors", artifactID);
  const rows = await config.store.query<PageErrorRow>(
    `SELECT version, kind, message, source, line, col, count, first_at, last_at FROM page_errors
     WHERE artifact_id = ?${version === undefined ? "" : " AND version = ?"} ORDER BY last_at DESC, fingerprint LIMIT ?`,
    [artifactID, ...(version === undefined ? [] : [version]), MAX_ERRORS_PER_ARTIFACT]
  );
  const errors = rows.map(({ col, ...row }) => ({ ...row, version: Number(row.version), count: Number(row.count), line: row.line === null ? null : Number(row.line), column: col === null ? null : Number(col) }));
  return { artifact_id: artifactID, errors, untrusted: true };
}

/** The writes that remove an artifact's errors when it is purged. */
export async function pageErrorPurgeWrites(store: Store, artifactID: string): Promise<Statement[]> {
  return (await store.hasTable("page_errors")) ? [statement("DELETE FROM page_errors WHERE artifact_id = ?", [artifactID])] : [];
}

/**
 * Deletes the errors no view has reported for KEEP_DAYS, in one statement: run every minute, it finds only those that aged
 * out since. Once an hour it also deletes those of artifacts purged already, which a worker from before 0037 leaves.
 */
export async function purgeOldPageErrors(config: Config, now: Date): Promise<Record<string, unknown>> {
  if (!(await pageErrorsEnabled(config))) return { skipped: "migration 0037_page_errors.sql is not applied" };
  const { store } = config;
  const aged = await store.run("DELETE FROM page_errors WHERE last_at < ?", [new Date(now.getTime() - KEEP_DAYS * DAY_MS).toISOString()]);
  // WHY: hourly, since it reads every row; a purge by this code deletes the artifact's errors itself, so only a
  // rollback leaves any.
  if (now.getUTCMinutes() !== 0) return { deleted: aged.changes };
  const orphaned = await store.run(
    "DELETE FROM page_errors WHERE EXISTS (SELECT 1 FROM artifacts WHERE artifacts.id = page_errors.artifact_id AND purged_at IS NOT NULL AND purged_at NOT LIKE 'claiming:%')"
  );
  return { deleted: aged.changes + orphaned.changes };
}

export const PURGE_PAGE_ERRORS: Job = { name: "purge-page-errors", budgetMs: 5_000, run: purgeOldPageErrors };
