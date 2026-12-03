import { assertVisibilityCap, authorize, heldGrants, type Action } from "./access";
import {
  artifactURL,
  authorizeArtifact,
  currentVersion,
  ENTRY_FILE,
  getLiveArtifacts,
  isHeld,
  MAX_MESSAGE,
  opensFor,
  publishArtifact,
  readArtifactVersion,
  readFileBytes,
  recordRead,
  versionOf,
  type ArtifactAccess,
  type ArtifactDetail,
  type ArtifactSummary,
  type HeldPublish,
  type PublishResult,
  type ReadProvenance,
  type VersionSummary,
  type Visibility
} from "./artifacts";
import type { Caller } from "./auth";
import type { Config } from "./config";
import { locate, MAX_REPLACEMENTS, quote } from "./edit";
import { badRequest, conflict, HTTPError, notEnabled, tooLarge } from "./errors";
import { artifactIn, eventStatement, type EventGuard } from "./events";
import { escapeHTML, formatBytes } from "./html";
import { displayName, type Principal } from "./identity";
import { MAX_STORED_FILES, MAX_VERSIONS, type ManifestEntry } from "./manifest";
import type { Provenance } from "./provenance";
import { marks, queryIn, statement, type Statement, type Store, type Value } from "./store/store";

export const ENTRY_FORMATS = ["markdown", "json"] as const;
export type EntryFormat = (typeof ENTRY_FORMATS)[number];

/** What list_artifacts and search_artifacts may keep to: HTML pages, or knowledge entries. */
export const ARTIFACT_KINDS = ["page", "entry"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** Where each format keeps its source, beside the index.html made from it. */
export const SOURCE_FILES: Record<EntryFormat, string> = { markdown: "entry.md", json: "entry.json" };
export const FORMAT_NAMES: Record<EntryFormat, string> = { markdown: "Markdown", json: "JSON" };

const KNOWLEDGE_NOT_ENABLED = "The knowledge base is not enabled yet: this server's database is waiting for migration 0022_knowledge_base.sql";
export const USE_ENTRY_TOOLS = "This artifact is a knowledge entry: change it with write_entry, edit_entry or append_entry";
export const PIN_REQUIRED = "Pass expected_version, the version you read: every change to a knowledge entry but an append names it, so none overwrites a write made since";
const NOT_AN_ENTRY = "This artifact is a page, not a knowledge entry: read it with read_artifact";

/** The most an entry's source may hold; a log that fills up goes on in a new entry, which supersede_entry links. */
const MAX_ENTRY_BYTES = 256 * 1024;
/** How long a claim lasts unless ttl_seconds says, and the least and most it may. */
export const CLAIM_SECONDS = { fallback: 300, min: 30, max: 900 } as const;
export const MAX_CLAIM_NOTE = 200;
export const MAX_SESSION_ID = 200;
// WHY: an attempt lost is lost to a write that landed, so this many writers at once to one entry all land.
const WRITE_ATTEMPTS = 16;
const DAY_MS = 86_400_000;

export function knowledgeEnabled(store: Store): Promise<boolean> {
  return store.hasTable("knowledge_entries");
}

async function assertKnowledgeEnabled(config: Config): Promise<void> {
  if (!(await knowledgeEnabled(config.store))) throw notEnabled(KNOWLEDGE_NOT_ENABLED);
}

/** The row that makes a new artifact an entry, in the batch that creates it. */
export const entryRow = (artifactID: string, format: EntryFormat): Statement =>
  statement("INSERT INTO knowledge_entries (artifact_id, format) VALUES (?, ?)", [artifactID, format]);

/** A listing's condition on `a` for one kind; none for pages before migration 0022, when every artifact is one. */
export async function kindSQL(config: Config, kind: ArtifactKind): Promise<string | null> {
  if (!(await knowledgeEnabled(config.store))) {
    if (kind === "entry") throw notEnabled(KNOWLEDGE_NOT_ENABLED);
    return null;
  }
  return `${kind === "entry" ? "" : "NOT "}EXISTS (SELECT 1 FROM knowledge_entries ke WHERE ke.artifact_id = a.id)`;
}

/** A principal an entry names: who verified it, or who holds a claim on it. */
export type EntryPrincipal = { id: string; name: string; kind: Principal["kind"] };

/** A claim in force: who holds it and until when, and for its holder alone, the session it named. Only those signed in see one. */
export type EntryClaim = { holder: EntryPrincipal; note: string | null; claimed_at: string; expires_at: string; yours: boolean; session_id?: string | null };

export type EntryInfo = {
  format: EntryFormat;
  /** When someone last recorded that it still holds, who, and at which version; null until someone does. */
  verified: { at: string; by: EntryPrincipal | null; version: number | null } | null;
  /** Unverified for longer than the instance's stale days, counting from when it was made. */
  stale: boolean;
  /** The artifact that replaced it; every field null for a reader who cannot open that one, or once it is gone. */
  superseded_by: { artifact_id: string | null; title: string | null; url: string | null } | null;
  claim: EntryClaim | null;
};

const UNSEEN = { artifact_id: null, title: null, url: null };

/**
 * A claim in force as of the two `?`s, which both take the time: not expired, its holder not disabled, and its key,
 * when it used one, neither revoked nor expired, so a session whose access ended loses it at once.
 */
const liveClaim = (table: string) =>
  `${table}.expires_at > ? AND NOT EXISTS (SELECT 1 FROM principals ch WHERE ch.id = ${table}.holder_id AND ch.disabled_at IS NOT NULL)
   AND (${table}.key_id IS NULL OR EXISTS (SELECT 1 FROM api_keys ck WHERE ck.id = ${table}.key_id AND ck.revoked_at IS NULL AND (ck.expires_at IS NULL OR ck.expires_at > ?)))`;

type EntryRow = {
  artifact_id: string;
  format: EntryFormat;
  verified_at: string | null;
  verified_by: string | null;
  verified_version: number | null;
  superseded_by: string | null;
  created_at: string;
  verifier_name: string | null;
  verifier_email: string | null;
  verifier_kind: Principal["kind"] | null;
  holder_id: string | null;
  holder_name: string | null;
  holder_email: string | null;
  holder_kind: Principal["kind"] | null;
  claim_key_id: string | null;
  claim_session_id: string | null;
  claim_note: string | null;
  claimed_at: string | null;
  claim_expires_at: string | null;
};

const ENTRY_SELECT = `SELECT e.artifact_id, e.format, e.verified_at, e.verified_by, e.verified_version, e.superseded_by, a.created_at,
    v.name AS verifier_name, v.email AS verifier_email, v.kind AS verifier_kind, l.holder_id, h.name AS holder_name, h.email AS holder_email,
    h.kind AS holder_kind, l.key_id AS claim_key_id, l.session_id AS claim_session_id, l.note AS claim_note, l.claimed_at, l.expires_at AS claim_expires_at
  FROM knowledge_entries e JOIN artifacts a ON a.id = e.artifact_id LEFT JOIN principals v ON v.id = e.verified_by
    LEFT JOIN knowledge_leases l ON l.artifact_id = e.artifact_id AND ${liveClaim("l")} LEFT JOIN principals h ON h.id = l.holder_id`;

const named = (id: string, name: string | null, email: string | null, kind: Principal["kind"] | null): EntryPrincipal => ({
  id,
  name: displayName(name, email, id),
  kind: kind ?? "user"
});

/** Whether `caller` holds a claim made by this principal with this key; a session it named is the caller's to compare. */
const holds = (caller: Caller | null, holderID: string, keyID: string | null) => caller !== null && caller.principal.id === holderID && (caller.key?.id ?? null) === keyID;

/** The artifacts among `ids` the caller can open, as what superseded an entry is shown. */
async function replacements(config: Config, caller: Caller | null, ids: string[]): Promise<Map<string, EntryInfo["superseded_by"]>> {
  if (ids.length === 0) return new Map();
  const reader = { caller, grants: await heldGrants(config, caller) };
  const rows = await getLiveArtifacts(config, [...new Set(ids)]);
  return new Map(rows.filter((row) => opensFor(reader, row)).map((row) => [row.id, { artifact_id: row.id, title: row.title, url: artifactURL(config, row.id) }]));
}

/** Each entry among `ids` as `caller` may know it; pages, and every artifact before migration 0022, have none. */
export async function entriesOf(config: Config, caller: Caller | null, ids: string[]): Promise<Map<string, EntryInfo>> {
  if (ids.length === 0 || !(await knowledgeEnabled(config.store))) return new Map();
  const now = new Date().toISOString();
  const rows = await queryIn<EntryRow>(config.store, ids, (slice) => statement(`${ENTRY_SELECT} WHERE e.artifact_id IN (${marks(slice)})`, [now, now, ...slice]));
  const replacing = await replacements(config, caller, rows.flatMap((row) => (row.superseded_by ? [row.superseded_by] : [])));
  const staleBefore = new Date(Date.now() - config.staleDays * DAY_MS).toISOString();
  return new Map(
    rows.map((row) => {
      const yours = row.holder_id !== null && holds(caller, row.holder_id, row.claim_key_id);
      const info: EntryInfo = {
        format: row.format,
        verified: row.verified_at
          ? { at: row.verified_at, by: row.verified_by ? named(row.verified_by, row.verifier_name, row.verifier_email, row.verifier_kind) : null, version: row.verified_version }
          : null,
        stale: (row.verified_at ?? row.created_at) < staleBefore,
        superseded_by: row.superseded_by === null ? null : (replacing.get(row.superseded_by) ?? UNSEEN),
        claim:
          row.holder_id === null || caller === null
            ? null
            : {
                holder: named(row.holder_id, row.holder_name, row.holder_email, row.holder_kind),
                note: row.claim_note,
                claimed_at: row.claimed_at ?? "",
                expires_at: row.claim_expires_at ?? "",
                yours,
                ...(yours ? { session_id: row.claim_session_id || null } : {})
              }
      };
      return [row.artifact_id, info];
    })
  );
}

/** One entry as `caller` may know it, or null for a page. */
async function entryOf(config: Config, caller: Caller | null, id: string): Promise<EntryInfo | null> {
  return (await entriesOf(config, caller, [id])).get(id) ?? null;
}

async function writtenEntry(config: Config, caller: Caller, id: string): Promise<EntryInfo> {
  const entry = await entryOf(config, caller, id);
  if (!entry) throw new Error(`entry ${id} missing right after a write`);
  return entry;
}

/** The entry once the caller may do `action` with it, and its format; a page the caller can see is refused as one. */
async function reachEntry(config: Config, caller: Caller, action: Action, id: string, starred = false): Promise<{ found: ArtifactAccess; format: EntryFormat }> {
  await assertKnowledgeEnabled(config);
  const found = await authorizeArtifact(config, caller, action, id, { starred });
  const format = found.artifact.entry_format;
  if (!format) throw badRequest(NOT_AN_ENTRY);
  return { found, format };
}

async function readSource(config: Config, detail: ArtifactDetail, format: EntryFormat): Promise<string> {
  return new TextDecoder().decode(await readFileBytes(config, detail, SOURCE_FILES[format]));
}

const jsonSource = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** A JSON entry's value from its stored source; one an import brought in that is not JSON says so rather than failing as a parse. */
function storedValue(source: string): unknown {
  const value = parsed(source);
  if (value === undefined) throw conflict("This JSON entry's source is not JSON: replace it whole with write_entry");
  return value;
}

/** An entry's source from its content: Markdown as it is, JSON laid out one way, two spaces deep, so find matches what read_entry shows. */
export const sourceText = (format: EntryFormat, content: unknown) => (format === "json" ? jsonSource(content) : String(content));

/** JSON text as a value, or undefined when it is not JSON, which JSON never parses to. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** A JSON entry's content is the value itself; text holding an object or a list was meant as that value, and is refused. */
function jsonContent(content: unknown): unknown {
  if (content === undefined) throw badRequest("content is required: for a JSON entry, the value itself");
  if (typeof content === "string" && /^\s*[[{]/.test(content) && parsed(content) !== undefined) throw badRequest("content is text holding JSON: send the value itself, not a string");
  return content;
}

function markdownContent(content: unknown): string {
  if (typeof content !== "string") throw badRequest("content is Markdown text, as a string");
  return content;
}

/** The source a write stores, from the content it was sent. */
function sourceFrom(format: EntryFormat, content: unknown): string {
  return format === "markdown" ? markdownContent(content) : jsonSource(jsonContent(content));
}

function sized(source: string): string {
  const bytes = new TextEncoder().encode(source).length;
  if (bytes > MAX_ENTRY_BYTES) {
    throw tooLarge(`An entry holds at most ${MAX_ENTRY_BYTES / 1024} KB, and this would make it ${formatBytes(bytes)}: split it, or start a new entry and mark this one superseded by it`);
  }
  return source;
}

const PAGE_STYLE =
  "body{margin:0;background:#fff;color:#2b3346}pre{box-sizing:border-box;max-width:880px;margin:0 auto;padding:32px 24px;font:14px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}";

/**
 * The page an entry, or a text file imported from a URL, opens as: its source escaped in a pre, so nothing in it runs
 * or renders as markup.
 */
export function textPage(source: string): string {
  // WHY: the parser drops a newline right after <pre>, so one goes there for a source that starts with its own.
  return `<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${PAGE_STYLE}</style></head>\n<body><pre>\n${escapeHTML(source)}</pre></body></html>\n`;
}

/** A change that cannot land on the entry as it is now; the caller gets the entry with it, to merge. */
class Unmerged extends Error {}

/** Why a change cannot go where the caller asked: what it read is the caller's to fix, what changed since is a conflict. */
type Fail = (why: string) => Error;
const unmerged: Fail = (why) => new Unmerged(why);

/**
 * A Markdown section: an ATX heading and what follows it up to the next heading of its level or higher. Its own text,
 * which an append ends, stops at the next heading of any level.
 */
type Section = { level: number; title: string; start: number; body: number; own: number; end: number };

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const OPENING = /^ {0,3}(#{1,6})(?=[ \t]|$)/;
const COMMENT = /^ {0,3}<!--/;

/** A heading's text without the #s that may close it, read in one pass however the line runs. */
function headingTitle(rest: string): string {
  const text = rest.trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end--;
  if (end === 0) return "";
  return end < text.length && (text[end - 1] === " " || text[end - 1] === "\t") ? text.slice(0, end).trimEnd() : text;
}

/**
 * Every ATX heading outside fenced code and HTML comments, as CommonMark reads them, with where its line starts, where
 * its body starts, and where its own text and its section end.
 */
function sectionsOf(text: string): Section[] {
  const found: Section[] = [];
  let fence: string | null = null;
  let comment = false;
  for (let start = 0; start < text.length; ) {
    const newline = text.indexOf("\n", start);
    const next = newline === -1 ? text.length : newline + 1;
    const line = text.slice(start, newline === -1 ? text.length : newline).replace(/\r$/, "");
    const marker = FENCE.exec(line)?.[1];
    if (comment) comment = !line.includes("-->");
    else if (fence !== null) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
    } else if (marker && !(marker[0] === "`" && line.trimStart().slice(marker.length).includes("`"))) fence = marker;
    else if (COMMENT.test(line)) comment = !line.includes("-->");
    else {
      const opening = OPENING.exec(line);
      if (opening) found.push({ level: opening[1].length, title: headingTitle(line.slice(opening[0].length)), start, body: next, own: text.length, end: text.length });
    }
    start = next;
  }
  const open: Section[] = [];
  for (const [index, section] of found.entries()) {
    if (index > 0) found[index - 1].own = section.start;
    while (open.length > 0 && open[open.length - 1].level >= section.level) open.pop()!.end = section.start;
    open.push(section);
  }
  return found;
}

/** The sections a name picks: a heading's text, or with its #s ("## Setup") only at that level. */
function sectionsNamed(text: string, name: string): Section[] {
  const trimmed = name.trim();
  const leveled = /^(#{1,6})[ \t]/.exec(trimmed);
  const title = leveled ? headingTitle(trimmed.slice(leveled[0].length)) : trimmed;
  return sectionsOf(text).filter((section) => section.title === title && (!leveled || section.level === leveled[1].length));
}

/** The `occurrence`-th section with this name from 1, or the only one. */
function sectionIn(text: string, name: string, occurrence: number | undefined, since: string, fail: Fail): { section: Section; count: number } {
  const matching = sectionsNamed(text, name);
  const section = occurrence === undefined ? (matching.length === 1 ? matching[0] : undefined) : matching[occurrence - 1];
  if (section) return { section, count: matching.length };
  if (matching.length === 0) throw fail(`There is no section ${quote(name)} in ${since}`);
  if (occurrence === undefined) throw fail(`${matching.length} sections are called ${quote(name)} in ${since}; pass occurrence`);
  throw fail(`${since} has ${matching.length} section${matching.length === 1 ? "" : "s"} called ${quote(name)}, not ${occurrence}`);
}

const withLineBreak = (text: string) => (text === "" || text.endsWith("\n") ? text : `${text}\n`);

/** `text` with the section's body, what follows its heading line, replaced by `content`, one blank line around it. */
function withBody(text: string, section: Section, content: string): string {
  const kept = content.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
  const tail = section.end < text.length ? "\n" : "";
  return `${withLineBreak(text.slice(0, section.body))}${kept ? `\n${kept}\n` : ""}${tail}${text.slice(section.end)}`;
}

/** `text` with `content` on a new line at the end of the section's own text, before any blank lines and the next heading. */
function appendedToSection(text: string, section: Section, content: string): string {
  const kept = text.slice(section.body, section.own).trimEnd();
  const tail = section.own < text.length ? "\n" : "";
  return `${withLineBreak(text.slice(0, section.body))}${kept ? `${kept}\n` : "\n"}${content.trimEnd()}\n${tail}${text.slice(section.own)}`;
}

/** A JSON Pointer's reference tokens (RFC 6901); "" is the whole entry. */
function pointerOf(section: string): string[] {
  if (section === "") return [];
  if (!section.startsWith("/")) throw badRequest(`"${section}" is not a JSON Pointer: start it with /, as in /decisions, or pass "" for the whole entry`);
  return section
    .slice(1)
    .split("/")
    .map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~"));
}

type Container = Record<string, unknown> | unknown[];
const isContainer = (value: unknown): value is Container => typeof value === "object" && value !== null;
const INDEX = /^(?:0|[1-9]\d*)$/;

/** The value at `tokens`, or undefined where there is none: JSON has no undefined of its own. */
function valueAt(root: unknown, tokens: string[]): unknown {
  let value = root;
  for (const token of tokens) {
    if (Array.isArray(value)) value = INDEX.test(token) ? value[Number(token)] : undefined;
    else if (isContainer(value)) value = Object.hasOwn(value, token) ? (value as Record<string, unknown>)[token] : undefined;
    else return undefined;
  }
  return value;
}

/** `root`, a value just parsed, with the value at `tokens` set in place: an object's member added or replaced, or a list's item replaced. */
function withValueAt(root: unknown, tokens: string[], value: unknown, section: string, fail: Fail): unknown {
  if (tokens.length === 0) return value;
  const parent = valueAt(root, tokens.slice(0, -1));
  const last = tokens[tokens.length - 1];
  if (Array.isArray(parent)) {
    if (!INDEX.test(last) || Number(last) >= parent.length) throw fail(`${section} is past the end of its list; add to a list with append_entry`);
    parent[Number(last)] = value;
  } else if (isContainer(parent)) {
    // WHY: defined, not assigned, so a member named __proto__ is stored like any other rather than setting a prototype.
    Object.defineProperty(parent, last, { value, enumerable: true, writable: true, configurable: true });
  } else throw fail(`There is nothing at ${section} to hold a value`);
  return root;
}

function sameJSON(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => sameJSON(item, b[index]));
  if (!isContainer(a) || !isContainer(b)) return false;
  const [left, right] = [a as Record<string, unknown>, b as Record<string, unknown>];
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameJSON(left[key], right[key]));
}

/** Exact text to replace, as edit_artifact takes it, or a section's content: a Markdown heading's body, or a JSON Pointer's value. */
export type EntryChange = { find: string; replaceWith: string; occurrence?: number } | { section: string; content: unknown; occurrence?: number };

const splice = (text: string, at: number, length: number, inserted: string) => `${text.slice(0, at)}${inserted}${text.slice(at + length)}`;
const occurrences = (text: string, find: string) => locate(text, find, Number.MAX_SAFE_INTEGER).count;

/** The whole lines a match at `at` spans. */
function linesAround(text: string, at: number, length: number): string {
  const start = at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
  const end = text.indexOf("\n", at + length);
  return text.slice(start, end === -1 ? text.length : end);
}

/**
 * Replaces exact text in both versions: the occurrence the caller read, which `now` must hold as often as `was` did, on
 * lines that read as they did there. Text that is not in `was` as the change says is the caller's to fix.
 */
function replaceText(was: string, now: string, change: Extract<EntryChange, { find: string }>, since: string): [string, string] {
  const { find, replaceWith, occurrence } = change;
  const before = locate(was, find, occurrence);
  if (before.count === 0) throw badRequest(`${quote(find)} is not in ${since}`);
  if (occurrence === undefined && before.count > 1) throw badRequest(`${quote(find)} appears more than once in ${since}; pass occurrence or more of the text around it`);
  if (before.at === -1) throw badRequest(`${quote(find)} appears ${before.count} time${before.count === 1 ? "" : "s"} in ${since}, not ${occurrence}`);
  const after = locate(now, find, occurrence ?? 1).at;
  if (occurrences(was, find) !== occurrences(now, find) || linesAround(was, before.at, find.length) !== linesAround(now, after, find.length)) {
    throw new Unmerged(`Someone changed ${quote(find)} since ${since}`);
  }
  return [splice(was, before.at, find.length, replaceWith), splice(now, after, find.length, replaceWith)];
}

function replaceSection(was: string, now: string, change: Extract<EntryChange, { section: string }>, since: string): [string, string] {
  const content = markdownContent(change.content);
  const before = sectionIn(was, change.section, change.occurrence, since, badRequest);
  const after = sectionIn(now, change.section, change.occurrence, "the current version", unmerged);
  const text = (source: string, section: Section) => source.slice(section.start, section.end);
  if (after.count !== before.count || text(was, before.section) !== text(now, after.section)) throw new Unmerged(`Someone changed the section ${quote(change.section)} since ${since}`);
  return [withBody(was, before.section, content), withBody(now, after.section, content)];
}

function replaceValue(was: string, now: string, change: Extract<EntryChange, { section: string }>, since: string): [string, string] {
  if (change.occurrence !== undefined) throw badRequest("occurrence picks among Markdown sections and text; a JSON Pointer names one value");
  const tokens = pointerOf(change.section);
  const content = jsonContent(change.content);
  const [before, after] = [storedValue(was), storedValue(now)];
  if (!sameJSON(valueAt(before, tokens), valueAt(after, tokens))) throw new Unmerged(`Someone changed ${change.section || "the entry"} since ${since}`);
  return [jsonSource(withValueAt(before, tokens, content, change.section, badRequest)), jsonSource(withValueAt(after, tokens, content, change.section, unmerged))];
}

/**
 * `changes` applied in order to `current` as they apply to `base`, the version the caller read: each lands where what it
 * changes is in `current` as it was in `base`, so whatever else was written since stays. In JSON, text changes are laid
 * out again before a pointer reads them and once at the end, not after each.
 */
function merged(format: EntryFormat, base: string, current: string, baseVersion: number, changes: EntryChange[]): string {
  const since = `version ${baseVersion}`;
  let [was, now] = [base, current];
  let unlaid = false;
  for (const change of changes) {
    if ("find" in change) {
      [was, now] = replaceText(was, now, change, since);
      unlaid = format === "json";
      continue;
    }
    if (unlaid) [was, now, unlaid] = [relaid(was), relaid(now), false];
    [was, now] = format === "markdown" ? replaceSection(was, now, change, since) : replaceValue(was, now, change, since);
  }
  return unlaid ? relaid(now) : now;
}

const JSON_STRING = /"(?:[^"\\]|\\.)*"/y;

/** Whether JSON text, already parsed once, names a member twice in one object, which parsing keeps only the last of. */
function namesTwice(text: string): boolean {
  const objects: (Set<string> | null)[] = [];
  let naming = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (char === "{" || char === "[") {
      objects.push(char === "{" ? new Set() : null);
      naming = char === "{";
    } else if (char === "}" || char === "]") objects.pop();
    else if (char === ",") naming = objects[objects.length - 1] instanceof Set;
    else if (char === '"') {
      JSON_STRING.lastIndex = at;
      const token = JSON_STRING.exec(text)?.[0] ?? '""';
      at += token.length - 1;
      const names = objects[objects.length - 1];
      if (naming && names) {
        const name = JSON.parse(token) as string;
        if (names.has(name)) return true;
        names.add(name);
      }
      naming = false;
    }
  }
  return false;
}

/** JSON text after text changes, laid out as every JSON entry is; changes that leave it no longer JSON, or name a member twice, are refused. */
function relaid(text: string): string {
  const value = parsed(text);
  if (value === undefined) throw badRequest("These changes would leave the entry no longer JSON");
  if (namesTwice(text)) throw badRequest("These changes would name a member twice in one object, and JSON keeps only the last");
  return jsonSource(value);
}

/** `text` with `content` added at the end: of the entry, or of a Markdown section; in JSON, of the list a pointer names. */
function appended(format: EntryFormat, text: string, content: unknown, section: string | undefined, occurrence: number | undefined): string {
  if (format === "markdown") {
    const line = markdownContent(content);
    if (line.trim() === "") throw badRequest("content is empty: there is nothing to append");
    if (!section) return `${withLineBreak(text)}${line.trimEnd()}\n`;
    return appendedToSection(text, sectionIn(text, section, occurrence, "the current version", unmerged).section, line);
  }
  if (occurrence !== undefined) throw badRequest("occurrence picks among Markdown sections; a JSON Pointer names one list");
  const value = jsonContent(content);
  const root = storedValue(text);
  const list = valueAt(root, pointerOf(section ?? ""));
  if (!Array.isArray(list)) throw new Unmerged(`${section || "The entry"} is not a list in the current version, so nothing can be appended to it`);
  list.push(value);
  return jsonSource(root);
}

function describeChanges(changes: EntryChange[]): string {
  const sentence = `Edited ${[...new Set(changes.map((change) => ("find" in change ? "text" : quote(change.section || "the entry"))))].join(", ")}`;
  return sentence.length > MAX_MESSAGE ? `${sentence.slice(0, MAX_MESSAGE - 1)}…` : sentence;
}

export type ReadEntry = Omit<ArtifactSummary, "version"> & {
  entry: EntryInfo;
  /** The version read, whose number write_entry, edit_entry and verify_entry take back. */
  version: VersionSummary;
  /** The source: Markdown text, or the JSON value. */
  content: unknown;
  untrusted: true;
  provenance: ReadProvenance;
};

/** An entry at `version`, or its current one, with who wrote that version; reading it is an artifact.read, as read_artifact's is. */
export async function readEntry(config: Config, caller: Caller, ref: { artifactID: string; version?: number }): Promise<ReadEntry> {
  await assertKnowledgeEnabled(config);
  const detail = await readArtifactVersion(config, caller, ref.artifactID, ref.version);
  const id = detail.artifact.id;
  const format = detail.artifact.entry_format;
  if (!format) throw badRequest(NOT_AN_ENTRY);
  const [source, entry] = await Promise.all([
    readSource(config, detail, format),
    writtenEntry(config, caller, id),
    recordRead(config, caller, id, { version: detail.version.version, path: SOURCE_FILES[format] })
  ]);
  return { ...detail.summary, entry, version: detail.version, content: format === "json" ? storedValue(source) : source, untrusted: true, provenance: detail.provenance };
}

/** A change that raced another: the version the entry is at now, and for a key that may read it, the entry itself. */
export class EntryConflict extends HTTPError {
  constructor(
    message: string,
    version: number,
    readonly current: ReadEntry | null
  ) {
    super(409, message, { code: "version_conflict", current_version: version, current });
  }
}

/** Whether the caller's key may read entries, so a conflict may hand it the entry as it is now. */
function readsEntries(caller: Caller): boolean {
  const tools = caller.key?.restrictions.tools;
  return !tools || tools.includes("read_entry") || tools.includes("read_artifact");
}

/** What a caller sends again once it has the version an entry is at now. */
const MERGE = (version: number) => `merge your change into that version, then send it again with expected_version ${version}`;

/** 409, with the version the entry is at now, what to do with it, and the entry itself for the caller to merge into. */
async function conflictWith(config: Config, caller: Caller, id: string, why: string, then: (version: number) => string): Promise<EntryConflict> {
  const current = readsEntries(caller) ? await readEntry(config, caller, { artifactID: id }) : null;
  const version = current ? current.version.version : (await authorizeArtifact(config, caller, "read", id)).artifact.current_version;
  const withheld = current ? "" : ". This key may not call read_entry, so the entry is not included";
  return new EntryConflict(`${why}; it is at version ${version} now: ${then(version)}${withheld}`, version, current);
}

const raced = (error: unknown) => error instanceof HTTPError && error.status === 409;

/** A change that kept losing races to other writes, every one of which landed; the same change sent again goes onto them. */
const busy = (doing: string) => new HTTPError(409, `This entry kept changing while ${doing}; send it again`, { code: "busy" });

/** A short random wait before trying again, so writers racing for one entry stop racing in step. */
const pause = (attempt: number) => new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(500, 10 * 2 ** attempt)));

/**
 * A write as publishing answers it, published or waiting for a person's review, with the entry as it is now: a write
 * that waits leaves it as it was, and a new entry that waits has none until it is approved.
 */
export type WrittenEntry = (PublishResult | HeldPublish) & { entry: EntryInfo | null };

type EntryPublish = {
  artifactID?: string;
  format: EntryFormat;
  source: string;
  expectedVersion?: number;
  title?: string;
  description?: string;
  visibility?: Visibility;
  projectID?: string;
  message?: string;
  provenance?: Provenance;
};

/** Publishes an entry's next version: its source, and the page made from it, which publishing checks as it checks any version. */
async function publishEntry(config: Config, caller: Caller, input: EntryPublish): Promise<WrittenEntry> {
  const { format, source, ...publishing } = input;
  const checked = sized(source);
  const published = await publishArtifact(config, caller, {
    ...publishing,
    entry: format,
    files: [
      { path: ENTRY_FILE, content: textPage(checked) },
      { path: SOURCE_FILES[format], content: checked }
    ]
  });
  return { ...published, entry: isHeld(published) ? await entryOf(config, caller, published.id) : await writtenEntry(config, caller, published.id) };
}

export type EntryWrite = Omit<EntryPublish, "format" | "source"> & { format?: EntryFormat; content: unknown };

/**
 * Creates an entry, or with artifactID replaces its content whole. Replacing names the version the caller read, and a
 * write landed since is a conflict that carries the entry as it is now.
 */
export async function writeEntry(config: Config, caller: Caller, input: EntryWrite): Promise<WrittenEntry> {
  await assertKnowledgeEnabled(config);
  const { format: requested, content, ...publishing } = input;
  if (input.artifactID === undefined) {
    if (!requested) throw badRequest("format is required to create an entry: markdown or json");
    if (input.expectedVersion !== undefined && input.expectedVersion !== 0) throw badRequest("expected_version names a version of an existing entry; leave it out to create one");
    return publishEntry(config, caller, { ...publishing, expectedVersion: undefined, format: requested, source: sourceFrom(requested, content) });
  }
  if (input.expectedVersion === undefined) throw badRequest(PIN_REQUIRED);
  const { found, format } = await reachEntry(config, caller, "publish", input.artifactID);
  const id = found.artifact.id;
  if (requested && requested !== format) throw badRequest(`This entry is ${FORMAT_NAMES[format]}; an entry in another format is a new entry`);
  const source = sourceFrom(format, content);
  assertReached(found, input.expectedVersion);
  if (found.artifact.current_version !== input.expectedVersion) throw await conflictWith(config, caller, id, `Someone wrote this entry since version ${input.expectedVersion}`, MERGE);
  assertRoom(found);
  try {
    return await publishEntry(config, caller, { ...publishing, artifactID: id, format, source });
  } catch (error) {
    if (raced(error)) throw await conflictWith(config, caller, id, "Someone wrote this entry at the same moment", MERGE);
    throw error;
  }
}

/** A version the caller names that the entry has not reached is the caller's to fix, not a conflict. */
function assertReached(found: ArtifactAccess, version: number): void {
  const at = found.artifact.current_version;
  if (version > at) throw badRequest(`This entry has no version ${version}; it is at version ${at}`);
}

// WHY: each version stores its page and its source, so an entry stops where an import would refuse it, and an export can always move it.
const MAX_ENTRY_VERSIONS = Math.min(MAX_VERSIONS, MAX_STORED_FILES / 2);

function assertRoom(found: ArtifactAccess): void {
  if (found.artifact.current_version < MAX_ENTRY_VERSIONS) return;
  throw tooLarge(`An entry keeps at most ${MAX_ENTRY_VERSIONS} versions, all an import takes of one, and this one has them: start a new entry and mark this one superseded by it`);
}

/** How the next version a change makes is published: what it says changed, and how it was made. */
type Change = { message: string; provenance?: Provenance };

const currentSource = async (config: Config, found: ArtifactAccess, format: EntryFormat) => readSource(config, await currentVersion(config, found), format);

/**
 * Publishes the next version of an entry with the source `next` makes from the current one; when another write lands
 * first it makes it again from that one, so the change goes onto every write before it. A change that cannot go onto
 * the current version is a conflict that carries it, saying what to do `then`.
 */
async function onCurrent(
  config: Config,
  caller: Caller,
  artifactID: string,
  next: (found: ArtifactAccess, format: EntryFormat) => Promise<string>,
  change: Change,
  doing: { what: string; then: (version: number) => string }
): Promise<WrittenEntry> {
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    if (attempt > 0) await pause(attempt);
    const { found, format } = await reachEntry(config, caller, "publish", artifactID);
    const id = found.artifact.id;
    assertRoom(found);
    let source: string;
    try {
      source = await next(found, format);
    } catch (error) {
      if (error instanceof Unmerged) throw await conflictWith(config, caller, id, error.message, doing.then);
      throw error;
    }
    try {
      return await publishEntry(config, caller, { artifactID: id, format, source, expectedVersion: found.artifact.current_version, ...change });
    } catch (error) {
      if (!raced(error)) throw error;
    }
  }
  throw busy(doing.what);
}

export type EntryEdit = { artifactID: string; expectedVersion: number; changes: EntryChange[]; message?: string; provenance?: Provenance };

/**
 * Publishes the next version with `changes` merged onto the current one: an edit pinned to an older version still lands
 * where what it changes is the same now as then, so edits to different sections both land, and one to text someone
 * changed since is a conflict that carries the entry as it is now.
 */
export async function editEntry(config: Config, caller: Caller, input: EntryEdit): Promise<WrittenEntry> {
  if (input.changes.length === 0) throw badRequest("Send changes: an edit that changes nothing publishes nothing");
  if (input.changes.length > MAX_REPLACEMENTS) throw badRequest(`Send at most ${MAX_REPLACEMENTS} changes an edit; send the entry whole with write_entry to change more of it`);
  // WHY: a version never changes, so the one the caller read is read once however many times the edit is merged.
  let base: Promise<string> | null = null;
  const onto = async (found: ArtifactAccess, format: EntryFormat) => {
    assertReached(found, input.expectedVersion);
    if (input.expectedVersion < found.artifact.current_version) base ??= versionOf(config, found, input.expectedVersion).then((detail) => readSource(config, detail, format));
    const [now, was] = await Promise.all([currentSource(config, found, format), base]);
    return merged(format, was ?? now, now, input.expectedVersion, input.changes);
  };
  const change = { message: input.message ?? describeChanges(input.changes), provenance: input.provenance };
  return onCurrent(config, caller, input.artifactID, onto, change, { what: "the edit was merged", then: MERGE });
}

export type EntryAppend = { artifactID: string; content: unknown; section?: string; occurrence?: number; message?: string; provenance?: Provenance };

/** Appends to the current version without a version pin; a missing Markdown section or a JSON target that is not a list returns version_conflict. */
export function appendEntry(config: Config, caller: Caller, input: EntryAppend): Promise<WrittenEntry> {
  const change = { message: input.message ?? (input.section ? `Appended to ${quote(input.section)}` : "Appended"), provenance: input.provenance };
  const onto = async (found: ArtifactAccess, format: EntryFormat) => appended(format, await currentSource(config, found, format), input.content, input.section, input.occurrence);
  return onCurrent(config, caller, input.artifactID, onto, change, { what: "appending to it", then: () => "append to it as it is now" });
}

const HOLDER = "holder_id = ? AND COALESCE(key_id, '') = ? AND session_id = ?";

const claimOn = async (config: Config, caller: Caller, id: string) => (await entryOf(config, caller, id))?.claim ?? null;

export type ClaimInput = { artifactID: string; ttlSeconds?: number; sessionID?: string; note?: string };
export type ClaimResult = { artifact_id: string; claim: EntryClaim };

/**
 * Claims an entry for the caller until ttlSeconds from now, or renews its claim: one holder at a time, a principal with
 * the key it used and the session it named. Advisory: writes never look at it. Another holder's claim is a 409 naming it.
 */
export async function claimEntry(config: Config, caller: Caller, input: ClaimInput): Promise<ClaimResult> {
  const { found } = await reachEntry(config, caller, "claim", input.artifactID);
  const id = found.artifact.id;
  await assertVisibilityCap(config, caller, found.artifact.visibility, id);
  const seconds = input.ttlSeconds ?? CLAIM_SECONDS.fallback;
  const session = input.sessionID ?? "";
  const now = new Date();
  const at = now.toISOString();
  const until = new Date(now.getTime() + seconds * 1000).toISOString();
  const holder: Value[] = [caller.principal.id, caller.key?.id ?? "", session];
  // Read before the upsert, once only live claims are left: a free slot makes this a first claim, the caller's own a renewal.
  const free: EventGuard = { sql: "NOT EXISTS (SELECT 1 FROM knowledge_leases WHERE artifact_id = ?)", values: [id] };
  const held: EventGuard = { sql: `EXISTS (SELECT 1 FROM knowledge_leases WHERE artifact_id = ? AND ${HOLDER})`, values: [id, ...holder] };
  const detail = { expires_at: until, ttl_seconds: seconds, ...(session ? { session_id: session } : {}) };
  const [, , , upserted] = await config.store.batch([
    statement(`DELETE FROM knowledge_leases WHERE artifact_id = ? AND NOT (${liveClaim("knowledge_leases")})`, [id, at, at]),
    eventStatement(caller, "entry.claim", id, detail, at, free),
    eventStatement(caller, "entry.renew", id, detail, at, held),
    statement(
      `INSERT INTO knowledge_leases (artifact_id, holder_id, key_id, session_id, note, claimed_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (artifact_id) DO UPDATE SET note = COALESCE(excluded.note, knowledge_leases.note), expires_at = excluded.expires_at
       WHERE knowledge_leases.holder_id = excluded.holder_id AND COALESCE(knowledge_leases.key_id, '') = COALESCE(excluded.key_id, '')
         AND knowledge_leases.session_id = excluded.session_id`,
      [id, caller.principal.id, caller.key?.id ?? null, session, input.note ?? null, at, until]
    )
  ]);
  // The upsert changes a row only when the slot was free or the claim already the caller's.
  const claim = await claimOn(config, caller, id);
  if (upserted.changes > 0 && claim) return { artifact_id: id, claim };
  if (!claim) throw conflict("This entry's claim changed at the same moment; read it and claim it again");
  throw new HTTPError(409, `${claim.holder.name} has claimed this entry until ${claim.expires_at}. A claim is advisory: wait for it to end or be released, or work on something else`, {
    code: "claimed",
    claim
  });
}

export type ReleaseInput = { artifactID: string; sessionID?: string; force?: boolean };
export type ReleaseResult = { artifact_id: string; released: boolean; claim: EntryClaim | null };

/**
 * Ends the caller's own claim: its person's from a browser, whatever session made it. With force, an admin of the entry
 * ends anyone's. Releasing what is not claimed, or another holder's claim without force, changes nothing.
 */
export async function releaseEntry(config: Config, caller: Caller, input: ReleaseInput): Promise<ReleaseResult> {
  const { found } = await reachEntry(config, caller, "release", input.artifactID);
  const id = found.artifact.id;
  const claim = await claimOn(config, caller, id);
  if (!claim) return { artifact_id: id, released: false, claim: null };
  const own = claim.holder.id === caller.principal.id && (caller.surface === "browser" || (claim.yours && (claim.session_id ?? "") === (input.sessionID ?? "")));
  if (!own) {
    if (!input.force) return { artifact_id: id, released: false, claim };
    await authorize(config, caller, "manage", found.resource, { doing: "Ending someone else's claim on this entry" });
    await assertVisibilityCap(config, caller, found.artifact.visibility, id);
  }
  const exact = { sql: "artifact_id = ? AND holder_id = ? AND claimed_at = ?", values: [id, claim.holder.id, claim.claimed_at] };
  const [, removed] = await config.store.batch([
    eventStatement(caller, "entry.release", id, { principal_id: claim.holder.id, forced: !own }, new Date().toISOString(), {
      sql: `EXISTS (SELECT 1 FROM knowledge_leases WHERE ${exact.sql})`,
      values: exact.values
    }),
    statement(`DELETE FROM knowledge_leases WHERE ${exact.sql}`, exact.values)
  ]);
  return { artifact_id: id, released: removed.changes > 0, claim: null };
}

export type EntryResult = ArtifactSummary & { entry: EntryInfo };

/** The entry after a change to it but not to its artifact's row, which the caller was just authorized on. */
async function changed(config: Config, caller: Caller, found: ArtifactAccess): Promise<EntryResult> {
  const [detail, entry] = await Promise.all([currentVersion(config, found), writtenEntry(config, caller, found.artifact.id)]);
  return { ...detail.summary, entry };
}

/** Records that the caller checked the entry still holds at `version`, which must be its current one, clearing its stale flag. */
export async function verifyEntry(config: Config, caller: Caller, input: { artifactID: string; version: number }): Promise<EntryResult> {
  const { found } = await reachEntry(config, caller, "verify", input.artifactID, true);
  const id = found.artifact.id;
  await assertVisibilityCap(config, caller, found.artifact.visibility, id);
  assertReached(found, input.version);
  const recheck = (version: number) => `check version ${version}, then verify it with version ${version}`;
  if (found.artifact.current_version !== input.version) throw await conflictWith(config, caller, id, `Someone wrote this entry since version ${input.version}`, recheck);
  const now = new Date().toISOString();
  const atVersion = { where: "current_version = ? AND deleted_at IS NULL", values: [input.version] };
  const [, verified] = await config.store.batch([
    eventStatement(caller, "entry.verify", id, { version: input.version }, now, artifactIn(id, atVersion)),
    statement(`UPDATE knowledge_entries SET verified_at = ?, verified_by = ?, verified_version = ? WHERE artifact_id = ? AND EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND ${atVersion.where})`, [
      now,
      caller.principal.id,
      input.version,
      id,
      id,
      ...atVersion.values
    ])
  ]);
  if (verified.changes === 0) throw await conflictWith(config, caller, id, "Someone wrote this entry while it was being verified", recheck);
  return changed(config, caller, found);
}

/** Marks an entry superseded by an artifact the caller can open, or with null no longer superseded. */
export async function supersedeEntry(config: Config, caller: Caller, input: { artifactID: string; supersededBy: string | null }): Promise<EntryResult> {
  const { found } = await reachEntry(config, caller, "edit", input.artifactID, true);
  const id = found.artifact.id;
  await assertVisibilityCap(config, caller, found.artifact.visibility, id);
  if (input.supersededBy === id) throw badRequest("An entry cannot supersede itself");
  const replacement = input.supersededBy === null ? null : (await authorizeArtifact(config, caller, "read", input.supersededBy)).artifact.id;
  const now = new Date().toISOString();
  await config.store.batch([
    eventStatement(caller, "entry.supersede", id, { superseded_by: replacement }, now),
    statement("UPDATE knowledge_entries SET superseded_by = ?, superseded_at = ? WHERE artifact_id = ?", [replacement, replacement && now, id])
  ]);
  return changed(config, caller, found);
}

/** What an export carries of each entry it holds; claims stay behind. Empty before migration 0022. */
export async function exportedEntries(store: Store, exportID: string): Promise<Map<string, ManifestEntry>> {
  if (!(await knowledgeEnabled(store))) return new Map();
  const rows = await store.query<ManifestEntry & { artifact_id: string }>(
    `SELECT e.artifact_id, e.format, e.verified_at, e.verified_by, e.verified_version, e.superseded_by, e.superseded_at
     FROM knowledge_entries e JOIN export_items i ON i.artifact_id = e.artifact_id WHERE i.export_id = ?`,
    [exportID]
  );
  return new Map(rows.map(({ artifact_id, ...entry }) => [artifact_id, entry]));
}

/** The statements that end an artifact's claim, for the purge; none before migration 0022. */
export async function claimWipes(store: Store, artifactID: string): Promise<Statement[]> {
  return (await knowledgeEnabled(store)) ? [statement("DELETE FROM knowledge_leases WHERE artifact_id = ?", [artifactID])] : [];
}
