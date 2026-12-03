import { errorResponse, jsonResponse, readJSONObject } from "./api";
import { artifactVersion, authorizeArtifact, currentVersion, ENTRY_FILE, isEntryPage, isHeld, MAX_MESSAGE, readFileBytes, restoreVersion } from "./artifacts";
import type { Caller } from "./auth";
import { DELETE_TARGETS, DIGEST, EDIT_CONTEXT, EDIT_STEPS, MAX_EDIT_TEXT, type EditStep } from "./browser/messages";
import { clip, collapsed, quoted, times } from "./browser/page_parts";
import type { Config } from "./config";
import { editArtifact, utf8Text } from "./edit";
import { badRequest, conflict, HTTPError, oneOf, tooLarge, unauthorized } from "./errors";
import { formatBytes, timeAgo } from "./html";
import { characterAt, textRuns, type Run } from "./html_source";
import { planPointDelete, type PointDelete } from "./point_delete";
import { madeLine } from "./provenance";
import type { PendingReview } from "./reviews";
import { requiredInteger } from "./tools";

/**
 * One text on the page as a person changed it, the ends of the texts shown before and after it (EDIT_CONTEXT
 * characters each), and which of the page's texts with the same text and the same neighbours it was, of how many.
 */
export type PointEdit = { text: string; replaceWith: string; preceding: string; following: string; occurrence: number; count: number };

/**
 * What a save, a delete, an undo or a redo published, and the line beside the page's title for it; a save also says the
 * text as it was saved. Where a person must approve it first, nothing is published and the review request it waits as is all.
 */
type PointEditResult = { version: number; message: string; line: string; text?: string } | { pending_review: PendingReview };

const POINT_EDIT = "artifact.point_edit";

const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const NO_BREAK_SPACE = "\u00a0";

const MAX_RECORDED = 500;
const STALE = "This page changed since you opened it; reload to edit the latest version";

/** Where the run's text from its `index`-th character on starts in the source. */
function sourceOffset(html: string, run: Run, index: number): number {
  let at = run.start;
  for (let read = 0; read < index; ) {
    const { text, next } = characterAt(html, at);
    read += text?.length ?? 0;
    at = next;
  }
  return at;
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** How much `before` and `after` share at their start and at their end, never splitting a surrogate pair. */
function shared(before: string, after: string): { prefix: number; suffix: number } {
  const shorter = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < shorter && before[prefix] === after[prefix]) prefix++;
  if (prefix > 0 && isHigh(before.charCodeAt(prefix - 1))) prefix--;
  let suffix = 0;
  while (suffix < shorter - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  if (suffix > 0 && isLow(before.charCodeAt(before.length - suffix))) suffix--;
  return { prefix, suffix };
}

/** `after` with each no-break space in what changed made a space: an editable span writes a typed space as one to keep it visible. */
function typedSpaces(before: string, after: string): string {
  const { prefix, suffix } = shared(before, after);
  const typed = after.slice(prefix, after.length - suffix);
  return typed.includes(NO_BREAK_SPACE) ? `${after.slice(0, prefix)}${typed.replaceAll(NO_BREAK_SPACE, " ")}${after.slice(after.length - suffix)}` : after;
}

const midWord = (text: string, at: number) => at > 0 && at < text.length && /\S/.test(text[at - 1]) && /\S/.test(text[at]);

/** The changed text widened to whole words, as the version message and the audit log name it. */
function changedWords(before: string, after: string): { before: string; after: string } {
  let { prefix, suffix } = shared(before, after);
  while (prefix > 0 && (midWord(before, prefix) || midWord(after, prefix))) prefix--;
  while (suffix > 0 && (midWord(before, before.length - suffix) || midWord(after, after.length - suffix))) suffix--;
  return { before: before.slice(prefix, before.length - suffix), after: after.slice(prefix, after.length - suffix) };
}


/** The version message for a change: what was added, removed or changed. */
function describe(words: { before: string; after: string }): string {
  const was = collapsed(words.before);
  const now = collapsed(words.after);
  if (was === now) return "Changed spacing";
  if (!was) return `Added ${quoted(now)}`;
  if (!now) return `Removed ${quoted(was)}`;
  return `Changed ${quoted(was)} to ${quoted(now)}`;
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
const asText = (text: string) => text.replace(/[&<>]/g, (character) => ESCAPES[character]);

/**
 * The source from `start` to `end` with each reference closed by ";" and each "&" or "<" that stood for itself escaped,
 * so that nothing written after it can join it into a tag or a reference.
 */
function hardened(html: string, start: number, end: number): string {
  let out = "";
  for (let at = start; at < end; ) {
    const { next } = characterAt(html, at);
    const raw = html.slice(at, next);
    out += raw === "&" ? "&amp;" : raw === "<" ? "&lt;" : raw.startsWith("&") && !raw.endsWith(";") ? `${raw};` : raw;
    at = next;
  }
  return out;
}

/** The runs the page shows, each with what it shows (null when unknown); whitespace alone is not a text to edit. */
const shown = (runs: Run[]) => runs.filter((run) => !run.exact || /\S/.test(run.text));
const textOf = (run: Run | undefined) => (run === undefined ? "" : run.exact ? run.text : null);

/**
 * The page with `edit` made. The run is the one whose text and neighbours the page reported, picked by its place among
 * the runs that match when there are several. Only the changed characters are replaced, what was typed is escaped and
 * whatever it now meets is hardened, and the result must read back as exactly that one change, so markup never changes.
 */
export function planPointEdit(html: string, edit: PointEdit): { content: string; text: string; message: string; before: string; after: string } {
  const runs = textRuns(html);
  const texts = shown(runs);
  if (!texts.some((run) => run.exact && run.text === edit.text)) throw badRequest("That text isn't in the page's source; a script may write it");
  const matching = texts.filter(
    (run, index) =>
      run.exact &&
      run.text === edit.text &&
      textOf(texts[index - 1])?.slice(-EDIT_CONTEXT) === edit.preceding &&
      textOf(texts[index + 1])?.slice(0, EDIT_CONTEXT) === edit.following
  );
  if (matching.length === 0) throw badRequest("The text beside this text doesn't match the page's source; a script may change it");
  if (matching.length !== edit.count) throw badRequest(`That text is on the page ${times(edit.count)} but in its source ${times(matching.length)}`);
  const run = matching[edit.occurrence - 1];
  const next = typedSpaces(edit.text, edit.replaceWith);
  if (next === edit.text) throw badRequest("Nothing changed");
  const { prefix, suffix } = shared(edit.text, next);
  const typed = next.slice(prefix, next.length - suffix);
  if (CONTROL.test(typed)) throw badRequest("Only text can be saved here");
  // WHY: the parser drops a newline straight after <pre>, so one more keeps a text that now starts with one.
  const lead = run.leadsPre && next.startsWith("\n") ? "\n" : "";
  const kept = hardened(html, run.start, sourceOffset(html, run, prefix));
  const content = `${html.slice(0, run.start)}${lead}${kept}${asText(typed)}${html.slice(sourceOffset(html, run, edit.text.length - suffix))}`;
  const expected = runs.flatMap((other) => (other !== run ? [{ text: other.text, exact: other.exact }] : next === "" ? [] : [{ text: next, exact: true }]));
  const reread = textRuns(content);
  if (reread.length !== expected.length || reread.some((other, index) => other.text !== expected[index].text || other.exact !== expected[index].exact)) {
    throw badRequest("That change can't be saved as plain text here");
  }
  const words = changedWords(edit.text, next);
  return { content, text: next, message: describe(words), before: clip(words.before, MAX_RECORDED), after: clip(words.after, MAX_RECORDED) };
}

/** The current version's index.html, for someone who may edit it, while it is still the version they opened. */
async function entryPage(config: Config, caller: Caller, id: string, expectedVersion: number): Promise<string> {
  const found = await authorizeArtifact(config, caller, "edit", id);
  if (found.artifact.current_version !== expectedVersion) throw conflict(STALE);
  const current = await currentVersion(config, found);
  if (!current.files.some(isEntryPage)) throw badRequest(`${ENTRY_FILE} is not an HTML page, so it can't be edited here`);
  const html = utf8Text(await readFileBytes(config, current, ENTRY_FILE));
  if (html === null) throw badRequest(`${ENTRY_FILE} is not UTF-8 text, so it can't be edited here`);
  return html;
}

/** Publishes `content` as the next version's index.html, recorded as a point edit with `detail`. */
async function publishEntryPage(config: Config, caller: Caller, id: string, expectedVersion: number, content: string, message: string, detail: Record<string, unknown>): Promise<PointEditResult> {
  // WHY: a version's bytes never change, and editArtifact publishes only on top of the expected one, so the whole page is exact.
  const published = await editArtifact(config, caller, id, {
    expectedVersion,
    files: [{ path: ENTRY_FILE, content }],
    replace: [],
    remove: [],
    message,
    event: { action: POINT_EDIT, detail: { path: ENTRY_FILE, ...detail } }
  });
  if (isHeld(published)) return { pending_review: published.pending_review };
  return { version: published.version, message, line: await versionLine(config, caller, id, published.version) };
}

/** Publishes `edit` of the current version's index.html as the next version, recorded as a point edit. */
async function pointEdit(config: Config, caller: Caller, id: string, expectedVersion: number, edit: PointEdit): Promise<PointEditResult> {
  const plan = planPointEdit(await entryPage(config, caller, id, expectedVersion), edit);
  const result = await publishEntryPage(config, caller, id, expectedVersion, plan.content, plan.message, { kind: "edit", before: plan.before, after: plan.after });
  return "pending_review" in result ? result : { ...result, text: plan.text };
}

/** Publishes the current version's index.html without the part `request` describes as the next version, recorded as a point edit. */
async function pointDelete(config: Config, caller: Caller, id: string, expectedVersion: number, request: PointDelete): Promise<PointEditResult> {
  const plan = await planPointDelete(await entryPage(config, caller, id, expectedVersion), request);
  const detail = { kind: "delete", target: request.target, tag: request.tag, before: clip(plan.removed, MAX_RECORDED), after: "" };
  return publishEntryPage(config, caller, id, expectedVersion, plan.content, plan.message, detail);
}

/** The line beside the page's title for `version`, as text, for edit.js to show in place of the one the page loaded with. */
async function versionLine(config: Config, caller: Caller, id: string, version: number): Promise<string> {
  const { version: made } = await artifactVersion(config, caller, id, version);
  const published = made.on_behalf_of ? `${made.on_behalf_of} via ${made.published_by}` : made.published_by;
  return [`v${made.version} by ${published}`, madeLine(made), timeAgo(made.created_at), formatBytes(made.bytes)].filter(Boolean).join(" · ");
}

/** The changed words the point edit or delete that made `version` recorded, and a delete's target and tag; null when neither made it. */
async function recordedEdit(config: Config, id: string, version: number): Promise<{ before: string; after: string; target?: string; tag?: string } | null> {
  const { store } = config;
  const row = await store.first<{ detail: string }>(
    `SELECT detail FROM events WHERE artifact_id = ? AND action = ? AND ${store.jsonValue("detail", "version", "integer")} = ?
      AND ${store.jsonValue("detail", "kind", "text")} IN ('edit', 'delete') ORDER BY id DESC LIMIT 1`,
    [id, POINT_EDIT, version]
  );
  if (!row) return null;
  const detail = JSON.parse(row.detail) as Record<string, unknown>;
  const deleted = detail.kind === "delete" ? { target: String(detail.target), tag: String(detail.tag) } : {};
  return { before: String(detail.before ?? ""), after: String(detail.after ?? ""), ...deleted };
}

/**
 * Undoes the point edit that made version `edited` by restoring the version it started from, or redoes it by restoring
 * `edited`, as the next version. Only while the current version serves exactly the other side's files, so a step never
 * takes back a change made since.
 */
async function stepPointEdit(config: Config, caller: Caller, id: string, expectedVersion: number, step: EditStep, edited: number): Promise<PointEditResult> {
  const { artifact } = await authorizeArtifact(config, caller, "restore", id);
  if (artifact.current_version !== expectedVersion) throw conflict(STALE);
  const [recorded, versions] = await Promise.all([
    recordedEdit(config, id, edited),
    config.store.query<{ version: number; blob_prefix: string; message: string }>(
      "SELECT version, blob_prefix, message FROM versions WHERE artifact_id = ? AND version IN (?, ?, ?)",
      [id, expectedVersion, edited - 1, edited]
    )
  ]);
  if (!recorded) throw badRequest(`Version ${edited} is not a point edit`);
  const versionOf = (number: number) => versions.find((version) => Number(version.version) === number);
  const [from, to] = step === "undo" ? [edited, edited - 1] : [edited - 1, edited];
  if (versionOf(expectedVersion)?.blob_prefix !== versionOf(from)?.blob_prefix) throw conflict(`This page changed after v${edited}; restore a version from Versions instead`);
  const message = clip(`${step === "undo" ? "Undo" : "Redo"} v${edited}: ${versionOf(edited)?.message ?? ""}`, MAX_MESSAGE);
  const words = step === "undo" ? { ...recorded, before: recorded.after, after: recorded.before } : recorded;
  const restored = await restoreVersion(config, caller, id, {
    version: to,
    expectedVersion,
    message,
    event: { action: POINT_EDIT, detail: { path: ENTRY_FILE, kind: step, edit: edited, ...words } }
  });
  if (restored.pending_review) return { pending_review: restored.pending_review };
  return { version: restored.version, message, line: await versionLine(config, caller, id, restored.version) };
}

function parsePointEdit(fields: Record<string, unknown>): PointEdit {
  const { text, replace_with: replaceWith, preceding, following } = fields;
  if (typeof text !== "string" || !/\S/.test(text)) throw badRequest("text must be the text as the page showed it");
  if (typeof replaceWith !== "string") throw badRequest("replace_with must be text");
  if (text.length > MAX_EDIT_TEXT || replaceWith.length > MAX_EDIT_TEXT) throw tooLarge(`A point edit changes a text of up to ${MAX_EDIT_TEXT} characters`);
  if (typeof preceding !== "string" || typeof following !== "string" || preceding.length > EDIT_CONTEXT || following.length > EDIT_CONTEXT) {
    throw badRequest(`preceding and following must be the texts either side, up to ${EDIT_CONTEXT} characters each`);
  }
  if (text === replaceWith) throw badRequest("Nothing changed");
  const count = requiredInteger(fields, "count", 1, Number.MAX_SAFE_INTEGER);
  return { text, replaceWith, preceding, following, occurrence: requiredInteger(fields, "occurrence", 1, count), count };
}

function parsePointDelete(fields: Record<string, unknown>): PointDelete {
  const { tag, digest, preceding, following } = fields;
  const target = oneOf(DELETE_TARGETS, fields.delete, "delete");
  if (typeof tag !== "string" || !/^[a-z][a-z\d-]{0,63}$/.test(tag)) throw badRequest("tag must be the part's tag name, in lower case");
  if ((target === "row") !== (tag === "tr") || (target === "column") !== (tag === "td" || tag === "th")) {
    throw badRequest("A row is deleted through its <tr>, a column through one of its cells, and a cell only with one of them");
  }
  if (typeof digest !== "string" || !DIGEST.test(digest)) throw badRequest("digest must be the SHA-256, in hex, of the part's text");
  if (typeof preceding !== "string" || typeof following !== "string" || preceding.length > EDIT_CONTEXT || following.length > EDIT_CONTEXT) {
    throw badRequest(`preceding and following must be the texts either side, up to ${EDIT_CONTEXT} characters each`);
  }
  const count = requiredInteger(fields, "count", 1, Number.MAX_SAFE_INTEGER);
  const place = { target, tag, digest, preceding, following, occurrence: requiredInteger(fields, "occurrence", 1, count), count };
  if (target !== "column") return place;
  return { ...place, column: requiredInteger(fields, "column", 1, Number.MAX_SAFE_INTEGER), rows: requiredInteger(fields, "rows", 1, Number.MAX_SAFE_INTEGER) };
}

/**
 * POST /a/<id>/edit, what edit.js sends for the page in edit mode, as the signed-in viewer: a point edit or a delete on
 * the artifact the viewer page shows, or an undo or a redo of one. JSON in and out, refusals included.
 */
export async function handlePointEdit(config: Config, caller: Caller | null, request: Request, id: string): Promise<Response> {
  try {
    if (!caller) throw unauthorized("Sign in to edit");
    const fields = await readJSONObject(request);
    const expected = requiredInteger(fields, "expected_version", 1, Number.MAX_SAFE_INTEGER);
    const result =
      fields.step !== undefined
        ? await stepPointEdit(config, caller, id, expected, oneOf(EDIT_STEPS, fields.step, "step"), requiredInteger(fields, "edit", 1, Number.MAX_SAFE_INTEGER))
        : fields.delete !== undefined
          ? await pointDelete(config, caller, id, expected, parsePointDelete(fields))
          : await pointEdit(config, caller, id, expected, parsePointEdit(fields));
    return jsonResponse(result, "pending_review" in result ? 202 : 200);
  } catch (error) {
    if (!(error instanceof HTTPError)) throw error;
    return errorResponse(error);
  }
}
