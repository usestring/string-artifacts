import { accessTo, allows, authorize, COMMENTS_MODES, heldGrants, lower, refuse, ROLES, STATE_RULES, type GrantRole, type StateRule, type StateRules } from "./access";
import {
  assertSafePath,
  boundedText,
  contentTypeFor,
  deleteBlobs,
  ENTRY_FILE,
  VISIBILITIES,
  type FileEntry,
  type Visibility
} from "./artifacts";
import { EMAIL, type Caller } from "./auth";
import { readAnchor } from "./comments";
import type { Config } from "./config";
import { randomID, sha256Hex } from "./crypto_helpers";
import { badRequest, conflict, forbidden, HTTPError, notFound, tooLarge } from "./errors";
import { eventStatement } from "./events";
import { AGENT_TYPES, insertAgent, SYSTEM_PRINCIPAL_ID, type Principal } from "./identity";
import type { Job } from "./jobs";
import { ENTRY_FORMATS, knowledgeEnabled, SOURCE_FILES, type EntryFormat } from "./knowledge";
import { newLink } from "./links";
import { EXPORT_FORMAT, EXPORT_FORMAT_VERSION, MAX_STORED_FILES, MAX_VERSIONS, storedVersions, type ManifestArtifact, type ManifestEntry, type ManifestVersion } from "./manifest";
import { assertTransfersEnabled, transfersEnabled } from "./org_export";
import { inviteMember } from "./organizations";
import { fileArtifact, getLiveProject, MAX_DEPTH, parseDescription, parseName, projectResource } from "./projects";
import { CONTROL, parseProvenance, type Provenance, type Surface } from "./provenance";
import { OPENNESS } from "./restrictions";
import { reviewColumn, reviewsEnabled, storedReviewKinds } from "./reviews";
import { indexWrites, storedVersionText } from "./search";
import { isIndexed } from "./text_extract";
import { organizationQuota, usageOf } from "./quotas";
import { isScannable, MAX_SCAN_BYTES, scanForSecrets } from "./secret_scan";
import { MAX_DOCUMENT_BYTES } from "./browser/messages";
import { parseCollection, parseDocumentID, stateBudgets, stateEnabled } from "./state";
import { insertRows, marks, MAX_BOUND_VALUES, queryIn, statement, type Statement, type Store, type Value } from "./store/store";

const DAY_MS = 86_400_000;
// WHY: a Worker invocation runs at most 1,000 queries, so a call does what fits in this many and defers the rest.
const STATEMENTS_PER_CALL = 400;
// WHY: and makes at most 1,000 subrequests, so indexing reads back at most this many files; the index job does the rest.
const READS_PER_CALL = 400;
// WHY: D1 holds a value of at most 2 MB, and a staged artifact waits in one.
const MAX_STAGED_BYTES = 1_500_000;
const MAX_NOTES = 200;
const ITEM_COLUMNS = ["import_id", "kind", "old_id", "parent", "new_id", "state", "data"];
const VERSION_COLUMNS = [
  "artifact_id",
  "version",
  "title",
  "blob_prefix",
  "files",
  "bytes",
  "message",
  "created_by",
  "on_behalf_of",
  "created_at",
  "surface",
  "provenance",
  "restored_from",
  "forked_from"
];
const FORKED_FROM = /^[\w-]{1,100}@[1-9]\d{0,8}$/;
const SURFACES: Surface[] = ["browser", "rest", "mcp"];
const SHAPES: Record<"artifact" | "project" | "agent", RegExp> = { artifact: /^art_[\w-]{22}$/, project: /^prj_[\w-]{22}$/, agent: /^agt_[\w-]{22}$/ };
const DEFAULT_PROJECT_PREFIX = "prj_default_";
const CONTROLS = new RegExp(CONTROL.source, "g");

type Raw = Record<string, unknown>;
type ItemKind = "principal" | "project" | "artifact" | "file" | "comment";
type ItemState = "mapped" | "unmatched" | "staged" | "committed" | "failed" | "declared" | "uploaded";
type ItemRow = { import_id: string; kind: ItemKind; old_id: string; parent: string | null; new_id: string | null; state: ItemState; data: string };

type ImportRow = {
  id: string;
  organization_id: string;
  status: "open" | "done" | "expired";
  source: string;
  summary: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
};

export type ImportSummary = {
  principals: { mapped: number; created: number; unmatched: number };
  projects: { imported: number; merged: number };
  artifacts: { staged: number; committed: number; failed: number; made_private: number };
  grants: { imported: number; skipped: number };
  favorites: { imported: number; skipped: number };
  comments: { imported: number; skipped: number };
  state: { imported: number; skipped: number };
  members: { invited: number; skipped: number };
  events: { skipped: number };
  /** Why something was left out or changed, the first 200 of them. */
  notes: string[];
};

export type ArtifactOutcome = { id: string; status: "staged" | "committed" | "waiting" | "failed" | "deferred"; new_id?: string; message?: string };

export type ImportResult = {
  import_id: string;
  organization_id: string;
  status: ImportRow["status"];
  /** What this call had no room for, by id or, for grants, by place in the batch: send it again in the next one. */
  deferred: { principals: string[]; members: string[]; projects: string[]; grants: number[]; favorites: number[]; comments: number[]; state: number[] };
  artifacts: ArtifactOutcome[];
  files: { declared: number; uploaded: number };
  summary: ImportSummary;
};

const emptySummary = (): ImportSummary => ({
  principals: { mapped: 0, created: 0, unmatched: 0 },
  projects: { imported: 0, merged: 0 },
  artifacts: { staged: 0, committed: 0, failed: 0, made_private: 0 },
  grants: { imported: 0, skipped: 0 },
  favorites: { imported: 0, skipped: 0 },
  comments: { imported: 0, skipped: 0 },
  state: { imported: 0, skipped: 0 },
  members: { invited: 0, skipped: 0 },
  events: { skipped: 0 },
  notes: []
});

const isObject = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value);

function section(batch: Raw, name: string): Raw[] {
  const value = batch[name];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every(isObject)) throw badRequest(`${name} must be a list of objects`);
  return value;
}

function text(item: Raw, name: string, max: number): string {
  const value = item[name];
  if (typeof value !== "string" || value.length > max) throw badRequest(`${name} must be text of up to ${max} characters`);
  return value;
}

function optionalText(item: Raw, name: string, max: number): string | null {
  return item[name] === undefined || item[name] === null ? null : text(item, name, max);
}

function whole(item: Raw, name: string, min: number, max: number): number {
  const value = item[name];
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw badRequest(`${name} must be a whole number from ${min} to ${max}`);
  return value;
}

function time(item: Raw, name: string): string {
  const at = new Date(text(item, name, 40));
  if (Number.isNaN(at.getTime())) throw badRequest(`${name} must be a time`);
  return at.toISOString();
}

/** A time the manifest may leave out, null then and when it is not one. */
function optionalTime(item: Raw, name: string): string | null {
  const value = item[name];
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null;
}

/** The `<kind>` items of an import with these old ids. */
async function itemsOf(store: Store, importID: string, kind: ItemKind, oldIDs: string[]): Promise<Map<string, ItemRow>> {
  const rows = await queryIn<ItemRow>(store, oldIDs, (slice) =>
    statement(`SELECT * FROM import_items WHERE import_id = ? AND kind = ? AND old_id IN (${marks(slice)})`, [importID, kind, ...slice])
  );
  return new Map(rows.map((row) => [row.old_id, row]));
}

const runStatement = (store: Store, { sql, params }: Statement) => store.run(sql, params);

const itemRow = (importID: string, kind: ItemKind, oldID: string, newID: string | null, state: ItemState, data: unknown = {}, parent: string | null = null): Value[] => [
  importID,
  kind,
  oldID,
  parent,
  newID,
  state,
  JSON.stringify(data)
];

function itemStatement(...item: Parameters<typeof itemRow>): Statement {
  return insertRows("import_items", ITEM_COLUMNS, [itemRow(...item)])[0];
}

async function isFree(store: Store, table: "artifacts" | "projects" | "principals", id: string): Promise<boolean> {
  return (await store.first(`SELECT 1 AS taken FROM ${table} WHERE id = ?`, [id])) === null;
}

/**
 * The manifest's id when it is one this service could have made at random and is free here, so links keep
 * working; otherwise a new one. A General's id names its organization, so it is never kept.
 */
async function keptOrNew(store: Store, kind: "artifact" | "project" | "agent", oldID: string): Promise<string> {
  const table = kind === "artifact" ? "artifacts" : kind === "project" ? "projects" : "principals";
  if (SHAPES[kind].test(oldID) && !oldID.startsWith(DEFAULT_PROJECT_PREFIX) && (await isFree(store, table, oldID))) return oldID;
  return randomID(kind === "artifact" ? "art" : kind === "project" ? "prj" : "agt");
}

/** What one call may still write, and what it learned, saved with the import at the end of the call. */
class Work {
  private left = STATEMENTS_PER_CALL;
  private reads = READS_PER_CALL;
  readonly deferred: ImportResult["deferred"] = { principals: [], members: [], projects: [], grants: [], favorites: [], comments: [], state: [] };
  readonly artifacts: ArtifactOutcome[] = [];

  constructor(
    readonly config: Config,
    readonly caller: Caller,
    readonly session: ImportRow,
    readonly summary: ImportSummary
  ) {}

  /** Whether `statements` more fit; one item alone always fits, so nothing is too large to ever import. */
  spend(statements: number): boolean {
    if (statements > this.left && this.left < STATEMENTS_PER_CALL) return false;
    this.left -= statements;
    return true;
  }

  /** Whether `files` more reads from the file store fit. */
  read(files: number): boolean {
    if (files > this.reads) return false;
    this.reads -= files;
    return true;
  }

  note(message: string): void {
    if (this.summary.notes.length < MAX_NOTES) this.summary.notes.push(message);
  }

  get store(): Store {
    return this.config.store;
  }

  get organizationID(): string {
    return this.session.organization_id;
  }

  event(action: string, artifactID: string | null, detail: Record<string, unknown>, now: string, when?: { sql: string; values: Value[] }): Statement {
    return eventStatement(this.caller, action, artifactID, { ...detail, import_id: this.session.id }, now, when);
  }
}

/** An import the caller started into the organization it acts in; anyone else's is a not-found. */
async function findImport(config: Config, caller: Caller, id: string, organizationID: string): Promise<ImportRow> {
  const row = await config.store.first<ImportRow>("SELECT * FROM imports WHERE id = ?", [id]);
  if (!row || row.created_by !== caller.principal.id || row.organization_id !== organizationID) throw notFound("import");
  return row;
}

/** The organization the caller imports into, once it may: its own, as one of its admins who may publish, with a write key. */
async function authorizeImport(config: Config, caller: Caller): Promise<string> {
  await assertTransfersEnabled(config);
  const organizationID = caller.viewer.organizationID;
  if (organizationID === null) throw badRequest(`${caller.principal.email ?? caller.principal.name} has no team to import into`);
  await authorize(config, caller, "import", { type: "org", id: organizationID });
  // WHY: an import brings in many pages at once, which no review request can hold, so a key that asks for review brings in none.
  if (caller.key?.restrictions.review) {
    await refuse(config, caller, "org.import", forbidden("This API key asks a person to approve its changes, so it cannot import; import with a key that does not"), { organization_id: organizationID });
  }
  return organizationID;
}

async function startImport(config: Config, caller: Caller, organizationID: string, batch: Raw): Promise<ImportRow> {
  if (batch.format !== EXPORT_FORMAT) throw badRequest(`Start an import with the manifest's format, "${EXPORT_FORMAT}", and its format_version`);
  if (batch.format_version !== EXPORT_FORMAT_VERSION) throw badRequest(`This server imports format_version ${EXPORT_FORMAT_VERSION}, not ${String(batch.format_version)}`);
  const source = {
    export_id: optionalText(batch, "export_id", 100),
    exported_at: optionalText(batch, "exported_at", 40),
    app_origin: isObject(batch.source) ? optionalText(batch.source, "app_origin", 500) : null,
    // WHY: events file under detail.from_organization_id, which here would be whatever the manifest says.
    source_organization_id: isObject(batch.organization) ? optionalText(batch.organization, "id", 100) : null
  };
  const now = new Date().toISOString();
  const row: ImportRow = {
    id: randomID("imp"),
    organization_id: organizationID,
    status: "open",
    source: JSON.stringify(source),
    summary: JSON.stringify(emptySummary()),
    created_by: caller.principal.id,
    created_at: now,
    updated_at: now,
    finished_at: null
  };
  await config.store.batch([
    statement("INSERT INTO imports (id, organization_id, status, source, summary, created_by, created_at, updated_at) VALUES (?, ?, 'open', ?, ?, ?, ?, ?)", [
      row.id,
      organizationID,
      row.source,
      row.summary,
      caller.principal.id,
      now,
      now
    ]),
    eventStatement(caller, "org.import", null, { import_id: row.id, organization_id: organizationID, ...source }, now)
  ]);
  return row;
}

/**
 * One batch of an import: a slice of an export's manifest, the old ids of staged artifacts to commit, or
 * finish. Without import_id it starts one. People are matched by email, services by name, agents made again
 * for their sponsors; projects and artifacts keep their ids where those are free. Each call does what fits and
 * names what it deferred.
 */
export async function importBatch(config: Config, caller: Caller, batch: Raw): Promise<ImportResult> {
  const organizationID = await authorizeImport(config, caller);
  const importID = optionalText(batch, "import_id", 100);
  const session = importID ? await findImport(config, caller, importID, organizationID) : await startImport(config, caller, organizationID, batch);
  const work = new Work(config, caller, session, { ...emptySummary(), ...(JSON.parse(session.summary) as Partial<ImportSummary>) });
  const sections = ["principals", "members", "projects", "artifacts", "commit", "grants", "favorites", "comments", "state", "events"].filter((name) => batch[name] !== undefined);
  if (session.status !== "open") {
    if (sections.length > 0) throw conflict(`This import is ${session.status}; start a new one`);
    return result(work);
  }
  await mapPrincipals(work, section(batch, "principals"));
  await importMembers(work, section(batch, "members"));
  await importProjects(work, section(batch, "projects"));
  await stageArtifacts(work, section(batch, "artifacts"));
  await commitArtifacts(work, commitList(batch));
  await importGrants(work, section(batch, "grants"));
  await importFavorites(work, section(batch, "favorites"));
  await importComments(work, section(batch, "comments"));
  await importState(work, section(batch, "state"));
  const events = section(batch, "events");
  if (events.length > 0) work.summary.events.skipped += events.length;
  if (batch.finish === true) await finishImport(work);
  await config.store.run("UPDATE imports SET summary = ?, updated_at = ? WHERE id = ?", [JSON.stringify(work.summary), new Date().toISOString(), session.id]);
  return result(work);
}

function commitList(batch: Raw): string[] {
  const value = batch.commit;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string")) throw badRequest("commit must be a list of the manifest's artifact ids");
  return [...new Set(value)];
}

async function result(work: Work): Promise<ImportResult> {
  const session = (await work.store.first<ImportRow>("SELECT * FROM imports WHERE id = ?", [work.session.id])) ?? work.session;
  const files = await work.store.query<{ state: ItemState; n: number }>("SELECT state, COUNT(*) AS n FROM import_items WHERE import_id = ? AND kind = 'file' GROUP BY state", [
    session.id
  ]);
  const count = (state: ItemState) => files.find((row) => row.state === state)?.n ?? 0;
  return {
    import_id: session.id,
    organization_id: session.organization_id,
    status: session.status,
    deferred: work.deferred,
    artifacts: work.artifacts,
    files: { declared: count("declared") + count("uploaded"), uploaded: count("uploaded") },
    summary: work.summary
  };
}

type ParsedPrincipal = { id: string; kind: Principal["kind"]; email: string | null; name: string; agentType: string | null; sponsorID: string | null; disabled: boolean };

function parsePrincipal(item: Raw): ParsedPrincipal {
  const kind = item.kind;
  if (kind !== "user" && kind !== "service" && kind !== "agent") throw badRequest("a principal's kind is user, service or agent");
  return {
    id: text(item, "id", 100),
    kind,
    email: optionalText(item, "email", 320)?.trim().toLowerCase() ?? null,
    name: optionalText(item, "name", 200) ?? "",
    agentType: optionalText(item, "agent_type", 40),
    sponsorID: optionalText(item, "sponsor_id", 100),
    disabled: item.disabled === true
  };
}

const KIND_ORDER: Record<Principal["kind"], number> = { user: 0, service: 1, agent: 2 };

/**
 * Matches each principal to one here: a person by email, made if they have never signed in; a service by its
 * name; an agent made again, with no keys, for its sponsor once that person is matched. What cannot be matched
 * keeps its history under the system account and loses its grants.
 */
async function mapPrincipals(work: Work, items: Raw[]): Promise<void> {
  if (items.length === 0) return;
  const principals = [...new Map(items.map(parsePrincipal).map((principal) => [principal.id, principal])).values()].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
  const [known, sponsors] = await Promise.all([
    itemsOf(work.store, work.session.id, "principal", principals.map((principal) => principal.id)),
    itemsOf(work.store, work.session.id, "principal", principals.flatMap((principal) => (principal.sponsorID ? [principal.sponsorID] : [])))
  ]);
  const now = new Date().toISOString();
  const record = (principal: ParsedPrincipal, matched: Match | null): Value[] => {
    // WHY: someone disabled where the export came from keeps their history here, but no role, membership or star.
    const data = { kind: principal.kind, ...(principal.disabled ? { disabled: true } : {}) };
    const row: ItemRow = { import_id: work.session.id, kind: "principal", old_id: principal.id, parent: null, new_id: matched?.id ?? null, state: matched ? "mapped" : "unmatched", data: JSON.stringify(data) };
    known.set(principal.id, row);
    sponsors.set(principal.id, row);
    if (!matched) {
      work.summary.principals.unmatched++;
      const who = `${principal.kind} ${principal.email || principal.name || principal.id}`;
      work.note(principal.kind === "agent" && principal.disabled ? `${who} was disabled, so it was not made again` : `${who} has no match here`);
    } else if (matched.created) work.summary.principals.created++;
    else work.summary.principals.mapped++;
    return itemRow(work.session.id, "principal", principal.id, row.new_id, row.state, data);
  };
  const people: ParsedPrincipal[] = [];
  const others: ParsedPrincipal[] = [];
  for (const principal of principals) {
    if (known.has(principal.id)) continue;
    if (!work.spend(principal.kind === "user" ? 1 : 4)) work.deferred.principals.push(principal.id);
    else (principal.kind === "user" ? people : others).push(principal);
  }
  // WHY: people go first, so each agent finds its sponsor among them.
  if (people.length) {
    const matches = await matchPeople(work, people, now);
    await work.store.batch(insertRows("import_items", ITEM_COLUMNS, people.map((person) => record(person, matches.get(person) ?? null))));
  }
  for (const principal of others) {
    const matched = principal.kind === "agent" && principal.disabled ? null : await matchPrincipal(work, principal, sponsors, now);
    await work.store.batch([...insertRows("import_items", ITEM_COLUMNS, [record(principal, matched)]), ...(matched?.statements ?? [])]);
  }
}

type Match = { id: string; created: boolean; statements: Statement[] };

/** People by email, all at once: the ones here already, and the others made as a first sign-in would make them. */
async function matchPeople(work: Work, people: ParsedPrincipal[], now: string): Promise<Map<ParsedPrincipal, Match | null>> {
  const { store } = work;
  const idsOf = async (emails: string[]) => {
    const rows = await queryIn<{ id: string; email: string }>(store, emails, (slice) =>
      statement(`SELECT id, email FROM principals WHERE kind = 'user' AND email IN (${marks(slice)})`, slice)
    );
    return new Map(rows.map((row) => [row.email, row.id]));
  };
  const emails = [...new Set(people.flatMap((person) => (person.email && EMAIL.test(person.email) ? [person.email] : [])))];
  const here = await idsOf(emails);
  const missing = emails.filter((email) => !here.has(email));
  if (missing.length) {
    // WHY: with no name of their own until they sign in, so no manifest names a person here.
    await store.batch(insertRows("principals", ["id", "kind", "email", "name", "created_at"], missing.map((email) => [randomID("usr"), "user", email, "", now]), " ON CONFLICT (email) DO NOTHING"));
  }
  const made = missing.length ? await idsOf(missing) : new Map<string, string>();
  return new Map(
    people.map((person) => {
      const email = person.email && EMAIL.test(person.email) ? person.email : null;
      const id = email ? (here.get(email) ?? made.get(email)) : undefined;
      return [person, email && id ? { id, created: !here.has(email), statements: [] } : null];
    })
  );
}

/** A service by its name; an agent made again, with no keys, for its sponsor once that person is matched. */
async function matchPrincipal(work: Work, principal: ParsedPrincipal, sponsors: Map<string, ItemRow>, now: string): Promise<Match | null> {
  const { store } = work;
  if (principal.kind === "service") {
    if (principal.id === SYSTEM_PRINCIPAL_ID) return { id: SYSTEM_PRINCIPAL_ID, created: false, statements: [] };
    const named = await store.query<{ id: string }>("SELECT id FROM principals WHERE kind = 'service' AND name = ? AND disabled_at IS NULL AND id <> ? LIMIT 2", [
      principal.name,
      SYSTEM_PRINCIPAL_ID
    ]);
    return named.length === 1 ? { id: named[0].id, created: false, statements: [] } : null;
  }
  const sponsorItem = principal.sponsorID ? sponsors.get(principal.sponsorID) : undefined;
  const sponsorID = sponsorItem && sponsorItem.state === "mapped" ? sponsorItem.new_id : null;
  const marked = sponsorItem ? (JSON.parse(sponsorItem.data) as { disabled?: boolean; removed?: boolean }) : {};
  const sponsor = sponsorID ? await store.first<{ kind: string }>("SELECT kind FROM principals WHERE id = ?", [sponsorID]) : null;
  // WHY: an agent acts for its sponsor, so only someone who may own what this import writes sponsors one here.
  if (!sponsorID || sponsor?.kind !== "user" || marked.disabled || marked.removed || !(await eligibleOwners(work, [sponsorID])).has(sponsorID)) return null;
  const name = principal.name.replace(CONTROLS, "").trim().slice(0, 100) || "Imported agent";
  const agentType = (AGENT_TYPES as readonly string[]).includes(principal.agentType ?? "") ? (principal.agentType as (typeof AGENT_TYPES)[number]) : "custom";
  const id = await keptOrNew(store, "agent", principal.id);
  return {
    id,
    created: true,
    statements: [
      insertAgent({ id, name, agentType, sponsorID, organizationID: work.organizationID, createdAt: now }),
      work.event("agent.import", null, { agent_id: id, from: principal.id, name, agent_type: agentType, principal_id: sponsorID, organization_id: work.organizationID }, now)
    ]
  };
}

/**
 * Each member as an invite to this organization would make them, by the matched person's email, with their role.
 * Someone already a member keeps the role they have, and a disabled account is left out, as inviting refuses it.
 */
async function importMembers(work: Work, items: Raw[]): Promise<void> {
  if (items.length === 0) return;
  const skip = (count: number, why: string) => {
    work.summary.members.skipped += count;
    work.note(why);
  };
  await markRemoved(work, items.flatMap((item) => (typeof item.removed_at === "string" && typeof item.principal_id === "string" ? [item.principal_id] : [])));
  const people = await mappedPrincipals(
    work,
    items.map((item) => (typeof item.principal_id === "string" ? item.principal_id : null)),
    true
  );
  const [rows, removedRows] = await Promise.all([
    queryIn<{ id: string; email: string }>(work.store, [...people.values()], (slice) =>
      statement(`SELECT id, email FROM principals WHERE kind = 'user' AND email IS NOT NULL AND id IN (${marks(slice)})`, slice)
    ),
    queryIn<{ principal_id: string }>(work.store, [...people.values()], (slice) =>
      statement(`SELECT principal_id FROM organization_members WHERE organization_id = ? AND removed_at IS NOT NULL AND principal_id IN (${marks(slice)})`, [work.organizationID, ...slice])
    )
  ]);
  const emails = new Map(rows.map((row) => [row.id, row.email]));
  const removed = new Set(removedRows.map((row) => row.principal_id));
  const now = new Date().toISOString();
  for (const item of items) {
    const oldID = typeof item.principal_id === "string" ? item.principal_id : "";
    if (typeof item.removed_at === "string") {
      await keepRemoved(work, oldID, now);
      continue;
    }
    const email = emails.get(people.get(oldID) ?? "");
    if (!email) {
      skip(1, `the membership of ${oldID || "a principal"} was left out: they have no match here, or were disabled`);
      continue;
    }
    if (removed.has(people.get(oldID) ?? "")) {
      skip(1, `the membership of ${email} was left out: an admin removed them from this team, and only an invite brings them back`);
      continue;
    }
    if (!work.spend(8)) {
      work.deferred.members.push(oldID);
      continue;
    }
    try {
      await inviteMember(work.config, work.caller, { email, role: item.role === "admin" ? "admin" : "member" });
      work.summary.members.invited++;
    } catch (error) {
      if (!(error instanceof HTTPError)) throw error;
      if (error.status !== 409 || !error.message.includes("is already a member")) skip(1, `the membership of ${email} was left out: ${error.message}`);
    }
  }
}

/** Marks whom an admin removed where the export came from, so nothing this import writes is theirs to own. */
async function markRemoved(work: Work, oldIDs: string[]): Promise<void> {
  if (oldIDs.length === 0) return;
  const items = await itemsOf(work.store, work.session.id, "principal", oldIDs);
  await work.store.batch(
    [...items.values()].map((item) =>
      statement("UPDATE import_items SET data = ? WHERE import_id = ? AND kind = 'principal' AND old_id = ?", [
        JSON.stringify({ ...(JSON.parse(item.data) as Record<string, unknown>), removed: true }),
        item.import_id,
        item.old_id
      ])
    )
  );
}

/**
 * Someone an admin removed from the organization where it came from stays removed here: no invite, nothing to
 * own, and no way back in through sign-in. A membership already recorded here stays as it is.
 */
async function keepRemoved(work: Work, oldID: string, now: string): Promise<void> {
  const principalID = (await mappedPrincipals(work, [oldID])).get(oldID);
  work.summary.members.skipped++;
  if (!principalID) return;
  if (!work.spend(2)) {
    work.deferred.members.push(oldID);
    work.summary.members.skipped--;
    return;
  }
  const org = work.organizationID;
  await work.store.batch([
    statement("INSERT INTO organizations (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING", [org, org, now]),
    statement(
      "INSERT INTO organization_members (organization_id, principal_id, role, created_at, removed_at) VALUES (?, ?, 'member', ?, ?) ON CONFLICT (organization_id, principal_id) DO NOTHING",
      [org, principalID, now, now]
    )
  ]);
  work.note(`${oldID} was removed from the team the export came from, so they stay removed here`);
}

/** The principals here for old ids: matched ones only, and with `active` none the export marked disabled or removed. */
async function mappedPrincipals(work: Work, oldIDs: (string | null)[], active = false): Promise<Map<string, string>> {
  const items = await itemsOf(work.store, work.session.id, "principal", oldIDs.filter((id): id is string => !!id));
  const inactive = (item: ItemRow) => {
    const data = JSON.parse(item.data) as { disabled?: boolean; removed?: boolean };
    return Boolean(data.disabled || data.removed);
  };
  const usable = (item: ItemRow) => item.state === "mapped" && item.new_id !== null && !(active && inactive(item));
  return new Map([...items.values()].flatMap((item) => (usable(item) && item.new_id ? [[item.old_id, item.new_id] as [string, string]] : [])));
}

/**
 * The principals here who may own what this import writes, which makes them its admins: none disabled and none an
 * admin removed from this organization.
 */
async function eligibleOwners(work: Work, ids: string[]): Promise<Set<string>> {
  const rows = await queryIn<{ id: string }>(work.store, ids, (slice) =>
    statement(
      `SELECT p.id FROM principals p WHERE p.id IN (${marks(slice)}) AND p.disabled_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM organization_members m WHERE m.principal_id = p.id AND m.organization_id = ? AND m.removed_at IS NOT NULL)`,
      [...slice, work.organizationID]
    )
  );
  return new Set(rows.map((row) => row.id));
}

/**
 * Projects, parents first. General is this organization's General. A project whose name a live sibling here
 * already has becomes that project when whoever imports may add to it, and is made under a name of its own when
 * not; one whose parent is missing goes to the top level. Its creator is its maker here when matched, and
 * otherwise whoever imports.
 */
async function importProjects(work: Work, items: Raw[]): Promise<void> {
  if (items.length === 0) return;
  const { store } = work;
  const ids = items.map((item) => text(item, "id", 100));
  const known = await itemsOf(store, work.session.id, "project", [...ids, ...items.flatMap((item) => (typeof item.parent_id === "string" ? [item.parent_id] : []))]);
  const mapped = await mappedPrincipals(work, items.map((item) => (typeof item.created_by === "string" ? item.created_by : null)), true);
  const owners = await eligibleOwners(work, [...mapped.values()]);
  const creators = new Map([...mapped].filter(([, id]) => owners.has(id)));
  const now = new Date().toISOString();
  // WHY: General first, so a project the manifest names General joins it rather than taking its name.
  const general = await fileArtifact(work.config, work.organizationID, null, now);
  if (general.statements.length) await store.batch(general.statements);
  for (const item of items) {
    const oldID = text(item, "id", 100);
    if (known.has(oldID)) continue;
    const parentOld = optionalText(item, "parent_id", 100);
    if (parentOld && work.deferred.projects.includes(parentOld)) {
      work.deferred.projects.push(oldID);
      continue;
    }
    if (!work.spend(6)) {
      work.deferred.projects.push(oldID);
      continue;
    }
    let placed: Placed;
    try {
      placed = await placeProject(work, item, oldID, parentOld ? known.get(parentOld) : undefined, creators, general.projectID ?? null, now);
    } catch (error) {
      if (!(error instanceof HTTPError)) throw error;
      work.note(`project ${oldID}: ${error.message}`);
      continue;
    }
    // WHY: grants come only to what the import made; one that joined a project here leaves its grants alone.
    const data = { created: !placed.merged };
    await store.batch([...placed.statements, itemStatement(work.session.id, "project", oldID, placed.id, "mapped", data)]);
    known.set(oldID, { import_id: work.session.id, kind: "project", old_id: oldID, parent: null, new_id: placed.id, state: "mapped", data: JSON.stringify(data) });
    if (placed.merged) work.summary.projects.merged++;
    else work.summary.projects.imported++;
  }
}

type Placed = { id: string; merged: boolean; statements: Statement[] };

/** Where a project of the manifest goes here, and the statements that make it when it is new. */
async function placeProject(
  work: Work,
  item: Raw,
  oldID: string,
  parentItem: ItemRow | undefined,
  creators: Map<string, string>,
  generalID: string | null,
  now: string
): Promise<Placed> {
  const { config, store } = work;
  if (item.general === true) {
    if (generalID === null) throw badRequest("this team has no General project");
    return { id: generalID, merged: true, statements: [] };
  }
  const name = parseName(text(item, "name", 200));
  const description = parseDescription(optionalText(item, "description", 4000) ?? "");
  let parent = parentItem?.new_id ? await getLiveProject(config, parentItem.new_id) : null;
  if (parent && parent.organization_id !== work.organizationID) parent = null;
  if (parent && parent.chain.length >= MAX_DEPTH) {
    work.note(`project "${name}" would nest more than ${MAX_DEPTH} deep, so it is at the top level`);
    parent = null;
  }
  const sibling = (candidate: string) =>
    store.first<{ id: string }>("SELECT id FROM projects WHERE organization_id = ? AND COALESCE(parent_id, '') = ? AND name = ? AND deleted_at IS NULL", [
      work.organizationID,
      parent?.id ?? "",
      candidate
    ]);
  let named = name;
  const same = await sibling(name);
  if (same) {
    const existing = await getLiveProject(config, same.id);
    if ((same.id === oldID || same.id === generalID) && existing && allows(work.caller, accessTo(work.caller, projectResource(existing), await heldGrants(config, work.caller)), "file")) return { id: same.id, merged: true, statements: [] };
    for (let copy = 1; await sibling(named); copy++) {
      const suffix = copy === 1 ? " (imported)" : ` (imported ${copy})`;
      named = `${name.slice(0, 100 - suffix.length)}${suffix}`;
    }
    work.note(`project "${name}" is here already and is a different project or you may not add to it, so it was imported as "${named}"`);
  }
  const id = await keptOrNew(store, "project", oldID);
  const creator = (typeof item.created_by === "string" && creators.get(item.created_by)) || work.caller.principal.id;
  const created = time(item, "created_at");
  // A kind this server does not know is read as the strictest, so moving a folder never asks for less review.
  const review = Array.isArray(item.review) ? storedReviewKinds(JSON.stringify(item.review)) : [];
  const reviewing = review.length > 0 && (await reviewsEnabled(config));
  if (review.length > 0 && !reviewing) work.note(`project "${named}" asked for review of ${review.join(", ")} changes, which this server does not have yet`);
  return {
    id,
    merged: false,
    statements: [
      statement(
        `INSERT INTO projects (id, organization_id, parent_id, name, description, is_template, comments_mode, ${reviewing ? "review, " : ""}created_by, created_at, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ${reviewing ? "?, " : ""}?, ?, ?, ?)`,
        [
          id,
          work.organizationID,
          parent?.id ?? null,
          named,
          description,
          item.is_template === true ? 1 : 0,
          commentsModeIn(item),
          ...(reviewing ? [reviewColumn(review)] : []),
          creator,
          created,
          creator,
          time(item, "updated_at")
        ]
      ),
      work.event("project.import", null, { project_id: id, from: oldID, name: named, parent_id: parent?.id ?? null, organization_id: work.organizationID }, now)
    ]
  };
}

type StagedVersion = ManifestVersion & { blob_prefix: string };

/** An artifact as it will be written, once its files are in. */
type Staged = Omit<ManifestArtifact, "id" | "versions"> & { bytes: number; versions: StagedVersion[] };

type Parsed = Omit<Staged, "versions"> & { versions: ManifestVersion[] };

const sameFiles = (a: FileEntry[], b: FileEntry[]) =>
  a.length === b.length && a.every((file, index) => file.path === b[index].path && file.bytes === b[index].bytes && file.sha256 === b[index].sha256);

/** A version's files as publishing would have checked them, against this instance's limits. */
function parseFiles(config: Config, item: Raw, version: number): FileEntry[] {
  const files = item.files;
  if (!Array.isArray(files) || files.length === 0 || !files.every(isObject)) throw badRequest(`version ${version} lists no files`);
  if (files.length > config.limits.files) throw tooLarge(`version ${version} holds ${files.length} files, and this instance takes at most ${config.limits.files}`);
  const seen = new Set<string>();
  const entries = files.map((file) => {
    const path = text(file, "path", 300);
    assertSafePath(path);
    if (seen.has(path)) throw badRequest(`version ${version} lists "${path}" twice`);
    seen.add(path);
    const sha256 = optionalText(file, "sha256", 64);
    if (sha256 !== null && !/^[0-9a-f]{64}$/.test(sha256)) throw badRequest(`version ${version}: "${path}" has a malformed sha256`);
    return { path, content_type: contentTypeFor(path), bytes: whole(file, "bytes", 0, config.limits.bytes), ...(sha256 ? { sha256 } : {}) };
  });
  if (!seen.has(ENTRY_FILE)) throw badRequest(`version ${version} has no ${ENTRY_FILE}`);
  const total = entries.reduce((sum, file) => sum + file.bytes, 0);
  if (total > config.limits.bytes) throw tooLarge(`version ${version} holds ${total} bytes, and this instance takes at most ${config.limits.bytes}`);
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Checks an artifact of the manifest and maps whom it names and where it is filed; the id and prefixes come later. */
function parseArtifact(work: Work, item: Raw, people: Map<string, string>, owners: Map<string, string>, projects: Map<string, string>): Parsed {
  const { config } = work;
  const id = text(item, "id", 100);
  const title = boundedText(text(item, "title", 1000), "title", 200);
  if (!title) throw badRequest("an artifact needs a title");
  const visibility = item.visibility;
  if (typeof visibility !== "string" || !(VISIBILITIES as readonly string[]).includes(visibility)) throw badRequest("visibility must be private, org or public");
  const raw = item.versions;
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every(isObject)) throw badRequest("an artifact needs its versions");
  if (raw.length > MAX_VERSIONS) throw tooLarge(`it has ${raw.length} versions, and an import takes at most ${MAX_VERSIONS} per artifact`);
  const historian = (old: unknown) => (typeof old === "string" && people.get(old)) || SYSTEM_PRINCIPAL_ID;
  const versions: ManifestVersion[] = [];
  for (const [index, entry] of raw.entries()) {
    const version = whole(entry, "version", 1, MAX_VERSIONS);
    if (version !== index + 1) throw badRequest("versions must run from 1 with none missing");
    const filesVersion = whole(entry, "files_version", 1, version);
    let files: FileEntry[];
    if (filesVersion === version) files = parseFiles(config, entry, version);
    else {
      const shared = versions[filesVersion - 1];
      if (shared.files_version !== filesVersion) throw badRequest(`version ${version} shares files with version ${filesVersion}, which stores none`);
      files = shared.files;
      if (Array.isArray(entry.files) && !sameFiles(parseFiles(config, entry, version), files)) throw badRequest(`version ${version} lists other files than version ${filesVersion}, whose files it shares`);
    }
    let provenance: Provenance | null = null;
    try {
      provenance = parseProvenance(entry.provenance, true) ?? null;
    } catch (error) {
      if (!(error instanceof HTTPError)) throw error;
      work.note(`artifact ${id} version ${version}: provenance left out (${error.message})`);
    }
    const surface = SURFACES.includes(entry.surface as Surface) ? (entry.surface as Surface) : null;
    const restoredFrom = typeof entry.restored_from === "number" && Number.isInteger(entry.restored_from) && entry.restored_from >= 1 && entry.restored_from < version ? entry.restored_from : null;
    const forkedFrom = typeof entry.forked_from === "string" && FORKED_FROM.test(entry.forked_from) ? entry.forked_from : null;
    versions.push({
      version,
      title: boundedText(optionalText(entry, "title", 1000) ?? title, "title", 200) || title,
      message: boundedText(optionalText(entry, "message", 2000) ?? "", "message", 500) ?? "",
      bytes: files.reduce((sum, file) => sum + file.bytes, 0),
      created_by: historian(entry.created_by),
      on_behalf_of: (typeof entry.on_behalf_of === "string" && people.get(entry.on_behalf_of)) || null,
      created_at: time(entry, "created_at"),
      surface,
      provenance,
      restored_from: restoredFrom,
      forked_from: forkedFrom,
      files_version: filesVersion,
      files
    });
  }
  const owner = typeof item.owner_id === "string" ? owners.get(item.owner_id) : undefined;
  if (!owner) work.note(`artifact ${id}: its owner has no match in this team, so whoever imports owns it`);
  const projectID = typeof item.project_id === "string" ? (projects.get(item.project_id) ?? null) : null;
  const link = isObject(item.share_link) ? item.share_link : null;
  return {
    title,
    description: boundedText(optionalText(item, "description", 4000) ?? "", "description", 2000) ?? "",
    visibility: visibility as Visibility,
    public_mode: item.public_mode === "link" ? "link" : "id",
    share_link: link && { expires_at: link.expires_at ? time(link, "expires_at") : null, password: link.password === true, max_uses: typeof link.max_uses === "number" ? link.max_uses : null },
    is_template: item.is_template === true,
    comments_mode: commentsModeIn(item),
    state: stateRulesIn(item),
    entry: entryIn(work, id, item, people, versions),
    owner_id: owner ?? work.caller.principal.id,
    project_id: projectID,
    created_by: historian(item.created_by),
    created_at: time(item, "created_at"),
    updated_by: historian(item.updated_by),
    updated_at: time(item, "updated_at"),
    current_version: versions.length,
    bytes: storedVersions(versions).reduce((sum, version) => sum + version.bytes, 0),
    versions
  };
}

/** Bytes and artifacts the organization holds here, with what its open imports have staged. */
async function stagedUsage(work: Work): Promise<{ artifacts: number; bytes: number }> {
  const [stored, staged] = await Promise.all([
    usageOf(work.config, work.organizationID, work.caller.principal.id),
    work.store.first<{ artifacts: number; bytes: number | null }>(
      `SELECT COUNT(*) AS artifacts, SUM(${work.store.jsonValue("i.data", "bytes", "integer")}) AS bytes FROM import_items i JOIN imports m ON m.id = i.import_id
       WHERE m.organization_id = ? AND m.status = 'open' AND i.kind = 'artifact' AND i.state = 'staged'`,
      [work.organizationID]
    )
  ]);
  // WHY: Postgres sums bigints into numeric, which its driver returns as text.
  return { artifacts: stored.artifacts + Number(staged?.artifacts ?? 0), bytes: stored.bytes + Number(staged?.bytes ?? 0) };
}

/**
 * Checks each artifact, reserves its id and an upload prefix for each set of files, and declares the files the
 * upload route then takes. Nothing is listed or served until the artifact is committed.
 */
async function stageArtifacts(work: Work, items: Raw[]): Promise<void> {
  if (items.length === 0) return;
  const { store, config } = work;
  const ids = items.map((item) => text(item, "id", 100));
  const known = await itemsOf(store, work.session.id, "artifact", ids);
  const referenced = items.flatMap((item) => [
    item.owner_id,
    item.created_by,
    item.updated_by,
    isObject(item.entry) ? item.entry.verified_by : null,
    ...(Array.isArray(item.versions) ? item.versions.flatMap((version: unknown) => (isObject(version) ? [version.created_by, version.on_behalf_of] : [])) : [])
  ]);
  const mapped = await mappedPrincipals(work, referenced.map((id) => (typeof id === "string" ? id : null)));
  const active = await mappedPrincipals(work, items.map((item) => (typeof item.owner_id === "string" ? item.owner_id : null)), true);
  const eligible = await eligibleOwners(work, [...mapped.values()]);
  // WHY: history and ownership name only people of this organization, or of none, so no import speaks for anyone else.
  const people = new Map([...mapped].filter(([, id]) => eligible.has(id)));
  const owners = new Map([...active].filter(([, id]) => eligible.has(id)));
  const projectItems = await itemsOf(store, work.session.id, "project", items.flatMap((item) => (typeof item.project_id === "string" ? [item.project_id] : [])));
  const projects = new Map([...projectItems.values()].flatMap((item) => (item.new_id ? [[item.old_id, item.new_id] as [string, string]] : [])));
  const quota = await organizationQuota(config, work.organizationID);
  const usage = await stagedUsage(work);
  for (const [index, item] of items.entries()) {
    const oldID = ids[index];
    const seen = known.get(oldID);
    if (seen) {
      work.artifacts.push({ id: oldID, status: seen.state === "committed" ? "committed" : seen.state === "failed" ? "failed" : "staged", new_id: seen.new_id ?? undefined });
      continue;
    }
    let parsed: Parsed;
    try {
      parsed = parseArtifact(work, item, people, owners, projects);
      if (usage.artifacts + 1 > quota.artifacts) throw tooLarge(`the team would pass its quota of ${quota.artifacts} artifacts`);
      if (usage.bytes + parsed.bytes > quota.bytes) throw tooLarge(`the team would pass its quota of ${quota.bytes} bytes`);
    } catch (error) {
      if (!(error instanceof HTTPError)) throw error;
      await fail(work, oldID, error.message);
      continue;
    }
    const files = storedVersions(parsed.versions).reduce((sum, version) => sum + version.files.length, 0);
    if (files > MAX_STORED_FILES) {
      await fail(work, oldID, `it holds ${files} files across its versions, and an import takes at most ${MAX_STORED_FILES} per artifact`);
      continue;
    }
    if (!work.spend(3 + Math.ceil(files / Math.floor(MAX_BOUND_VALUES / ITEM_COLUMNS.length)))) {
      work.artifacts.push({ id: oldID, status: "deferred" });
      continue;
    }
    const newID = await stage(work, oldID, parsed);
    if (!newID) continue;
    usage.artifacts++;
    usage.bytes += parsed.bytes;
    work.summary.artifacts.staged++;
    work.artifacts.push({ id: oldID, status: "staged", new_id: newID });
  }
}

/** Writes the staged artifact and its declared files; null when it was too large to stage. A reserved id taken meanwhile gets a new one. */
async function stage(work: Work, oldID: string, parsed: Parsed): Promise<string | null> {
  try {
    return await writeStaged(work, oldID, parsed, await keptOrNew(work.store, "artifact", oldID));
  } catch (error) {
    if (!work.store.isUniqueViolation(error, "import_items")) throw error;
    const staged = (await itemsOf(work.store, work.session.id, "artifact", [oldID])).get(oldID);
    return staged ? staged.new_id : writeStaged(work, oldID, parsed, randomID("art"));
  }
}

async function writeStaged(work: Work, oldID: string, parsed: Parsed, newID: string): Promise<string | null> {
  const prefixes = new Map(storedVersions(parsed.versions).map((version) => [version.version, `artifacts/${newID}/${randomID("up")}`]));
  const prefixOf = (version: number) => {
    const prefix = prefixes.get(version);
    if (prefix === undefined) throw badRequest(`version ${version} stores no files`);
    return prefix;
  };
  const staged: Staged = { ...parsed, versions: parsed.versions.map((version) => ({ ...version, blob_prefix: prefixOf(version.files_version) })) };
  const data = JSON.stringify(staged);
  if (new TextEncoder().encode(data).length > MAX_STAGED_BYTES) {
    await fail(work, oldID, "its version history is too large for one import");
    return null;
  }
  const files = storedVersions(staged.versions).flatMap((version) =>
    version.files.map((file) =>
      itemRow(work.session.id, "file", `${oldID}/${version.version}/${file.path}`, `${version.blob_prefix}/${file.path}`, "declared", { bytes: file.bytes, ...(file.sha256 ? { sha256: file.sha256 } : {}) }, oldID)
    )
  );
  await work.store.batch([itemStatement(work.session.id, "artifact", oldID, newID, "staged", staged), ...insertRows("import_items", ITEM_COLUMNS, files)]);
  return newID;
}

async function fail(work: Work, oldID: string, message: string): Promise<void> {
  await runStatement(work.store, itemStatement(work.session.id, "artifact", oldID, null, "failed", { message }));
  work.summary.artifacts.failed++;
  work.note(`artifact ${oldID}: ${message}`);
  work.artifacts.push({ id: oldID, status: "failed", message });
}

/** Removes what an artifact that will not be written uploaded, and marks it failed; false when `deadline` came first. */
async function abandon(config: Config, item: ItemRow, message: string, deadline = Infinity): Promise<boolean> {
  if (item.new_id && (await isFree(config.store, "artifacts", item.new_id))) {
    const removal = await deleteBlobs(config, `artifacts/${item.new_id}/`, deadline);
    if (!removal.done) return false;
  }
  await config.store.run("UPDATE import_items SET state = 'failed', data = ? WHERE import_id = ? AND kind = 'artifact' AND old_id = ? AND state = 'staged'", [
    JSON.stringify({ message }),
    item.import_id,
    item.old_id
  ]);
  return true;
}

/**
 * Writes each staged artifact whose files are all in, with every version, as one batch: an artifact here,
 * filed where it was or in General, visible as it was unless a file holds what looks like a secret and it was
 * public, which makes it private. It counts against the organization's quotas, not a key's daily publishes.
 */
async function commitArtifacts(work: Work, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const { store, config } = work;
  const items = await itemsOf(store, work.session.id, "artifact", ids);
  const counts = await queryIn<{ parent: string; state: ItemState; n: number; findings: number | null }>(store, ids, (slice) =>
    statement(
      `SELECT parent, state, COUNT(*) AS n, MAX(${store.jsonValue("data", "findings", "integer")}) AS findings FROM import_items
       WHERE import_id = ? AND kind = 'file' AND parent IN (${marks(slice)}) GROUP BY parent, state`,
      [work.session.id, ...slice]
    )
  );
  const pending = new Map(counts.filter((row) => row.state === "declared").map((row) => [row.parent, row.n]));
  const flagged = new Set(counts.filter((row) => (row.findings ?? 0) > 0).map((row) => row.parent));
  const quota = await organizationQuota(config, work.organizationID);
  const usage = await usageOf(config, work.organizationID, work.caller.principal.id);
  const now = new Date().toISOString();
  for (const oldID of ids) {
    const item = items.get(oldID);
    if (!item) {
      work.artifacts.push({ id: oldID, status: "failed", message: "this import has not staged it" });
      continue;
    }
    if (item.state !== "staged") {
      work.artifacts.push({ id: oldID, status: item.state === "committed" ? "committed" : "failed", new_id: item.new_id ?? undefined });
      continue;
    }
    const missing = pending.get(oldID) ?? 0;
    if (missing > 0) {
      work.artifacts.push({ id: oldID, status: "waiting", new_id: item.new_id ?? undefined, message: `${missing} of its files are not uploaded yet` });
      continue;
    }
    const staged = JSON.parse(item.data) as Staged;
    if (usage.artifacts + 1 > quota.artifacts || usage.bytes + staged.bytes > quota.bytes) {
      const message = `the team would pass its quota (quota_artifacts ${quota.artifacts}, quota_bytes ${quota.bytes})`;
      await abandon(config, item, message);
      work.summary.artifacts.failed++;
      work.note(`artifact ${oldID}: ${message}`);
      work.artifacts.push({ id: oldID, status: "failed", message });
      continue;
    }
    const versionRows = staged.versions.length;
    if (!work.spend(9 + (staged.entry ? 3 : 0) + Math.ceil(versionRows / Math.floor(MAX_BOUND_VALUES / VERSION_COLUMNS.length)))) {
      work.artifacts.push({ id: oldID, status: "deferred", new_id: item.new_id ?? undefined });
      continue;
    }
    const scanned = staged.visibility === "public" && flagged.has(oldID) ? "private" : staged.visibility;
    if (scanned !== staged.visibility) {
      work.summary.artifacts.made_private++;
      work.note(`artifact ${oldID}: a file looks like it holds a secret, so it was imported private rather than public`);
    }
    // WHY: a key capped below a page's visibility may not make one that visible, so the import keeps it within the cap.
    const cap = work.caller.key?.restrictions.max_visibility ?? null;
    const visibility = cap && OPENNESS[scanned] > OPENNESS[cap] ? cap : scanned;
    if (visibility !== scanned) work.note(`artifact ${oldID}: this API key is capped at ${cap} visibility, so it was imported ${cap} rather than ${scanned}`);
    try {
      await commit(work, item, staged, visibility, now);
    } catch (error) {
      if (store.isUniqueViolation(error, "import_items")) throw conflict("This import has ended; start a new one");
      throw error;
    }
    usage.artifacts++;
    usage.bytes += staged.bytes;
    work.summary.artifacts.committed++;
    work.artifacts.push({ id: oldID, status: "committed", new_id: item.new_id ?? undefined });
  }
}

/**
 * The link a public artifact gets, as publishing gives one: a new one, since a link's token and password stay
 * where they were made. One that opened only through a link keeps to that, and gets none when its link had a
 * password or a use limit, which would otherwise open it more widely than before.
 */
async function linkFor(work: Work, id: string, staged: Staged, visibility: Visibility, now: string): Promise<Statement[]> {
  if (visibility !== "public") return [];
  const carried = staged.share_link;
  const live = carried && (carried.expires_at === null || carried.expires_at > now);
  if (staged.public_mode === "id") return (await newLink(work.config, work.caller, id, { expiresAt: null, passwordHash: null }, now, null)).statements;
  if (live && !carried.password && carried.max_uses == null) return (await newLink(work.config, work.caller, id, { expiresAt: carried.expires_at, passwordHash: null }, now, null)).statements;
  const why = !live ? "that is no longer live" : carried.password ? "with a password, which an import cannot bring" : "with a use limit, whose spent uses an import cannot bring";
  work.note(`artifact ${id} opened only through a share link ${why}; give it a new link with create_share_link`);
  return [];
}

async function commit(work: Work, item: ItemRow, staged: Staged, visibility: Visibility, now: string): Promise<void> {
  const { config } = work;
  const id = item.new_id;
  if (id === null) throw new Error(`staged artifact ${item.old_id} has no id`);
  const current = staged.versions[staged.versions.length - 1];
  // WHY: indexing reads the current version's text back from the file store; past the call's share of reads, the index job does it.
  const indexed = work.read(current.files.filter(isIndexed).length);
  const [link, text] = await Promise.all([
    linkFor(work, id, staged, visibility, now),
    indexed ? indexWrites(config.store, id, current.version, staged.title, () => storedVersionText(config.blobs, current.blob_prefix, current.files)) : []
  ]);
  const filedIn = staged.project_id ? await getLiveProject(config, staged.project_id) : null;
  const filing = filedIn && filedIn.organization_id === work.organizationID ? { projectID: filedIn.id, statements: [] } : await fileArtifact(config, work.organizationID, null, now);
  // Before migration 0025 there are no columns for its rules, and its documents are left out too.
  const rules: Record<string, Value> = staged.state && (await stateEnabled(config)) ? { state_read: staged.state.read, state_write: staged.state.write } : {};
  // Before migration 0036 a page's localStorage is its viewers' own, as it is on an instance that never had the column.
  if (staged.state?.local_storage === "shared" && rules.state_read && (await config.store.hasColumn("artifacts", "state_local_storage"))) rules.state_local_storage = "shared";
  const entry = await entryWrites(work, item, staged.entry ?? null, id);
  const versions = staged.versions.map((version): Value[] => [
    id,
    version.version,
    version.title,
    version.blob_prefix,
    JSON.stringify(version.files),
    version.bytes,
    version.message,
    version.created_by,
    version.on_behalf_of,
    version.created_at,
    version.surface,
    version.provenance ? JSON.stringify(version.provenance) : null,
    version.restored_from,
    version.forked_from
  ]);
  const artifact: Record<string, Value> = {
    id,
    title: staged.title,
    description: staged.description,
    visibility,
    owner_id: staged.owner_id,
    current_version: staged.current_version,
    created_by: staged.created_by,
    created_at: staged.created_at,
    updated_by: staged.updated_by,
    updated_at: staged.updated_at,
    organization_id: work.organizationID,
    project_id: filing.projectID ?? null,
    public_mode: staged.public_mode,
    is_template: staged.is_template ? 1 : 0,
    comments_mode: staged.comments_mode,
    ...rules
  };
  // WHY: the import must still be open as this lands, or a finish or expiry removing what it staged could
  // race it; a closed one makes the second statement repeat the staged row's key, which undoes the batch.
  const stillOpen = [
    statement("UPDATE imports SET updated_at = ? WHERE id = ? AND status = 'open'", [now, item.import_id]),
    statement("INSERT INTO import_items (import_id, kind, old_id, state) SELECT ?, 'artifact', ?, 'failed' WHERE NOT EXISTS (SELECT 1 FROM imports WHERE id = ? AND status = 'open')", [
      item.import_id,
      item.old_id,
      item.import_id
    ])
  ];
  await config.store.batch([
    ...stillOpen,
    ...filing.statements,
    ...insertRows("artifacts", Object.keys(artifact), [Object.values(artifact)]),
    ...insertRows("versions", VERSION_COLUMNS, versions),
    ...entry.statements,
    ...link,
    ...text,
    work.event(
      "artifact.import",
      id,
      { from: item.old_id, versions: staged.current_version, visibility, organization_id: work.organizationID, project_id: filing.projectID ?? null },
      now
    ),
    // WHY: the staged artifact's JSON goes once written, so no row outgrows what a D1 backup can load back.
    statement("UPDATE import_items SET state = 'committed', parent = ?, data = ? WHERE import_id = ? AND kind = 'artifact' AND old_id = ?", [
      entry.waitsOn,
      entry.waiting,
      item.import_id,
      item.old_id
    ]),
    ...entry.settle
  ]);
}

const ENTRY_COLUMNS = ["artifact_id", "format", "verified_at", "verified_by", "verified_version", "superseded_by", "superseded_at"];

/**
 * What committing an artifact writes for the knowledge base: before its import item is marked committed, and for an
 * entry that names what superseded it, what it waits on and the writes that link it there once that item is marked.
 */
type EntryWrites = { statements: Statement[]; waitsOn: string | null; waiting: string; settle: Statement[] };

/**
 * The writes that keep a committed artifact the knowledge entry it was, and point at it the entries this import
 * committed before it that it superseded, two statements however many. An entry whose replacement is not committed
 * yet waits for it on its import item, whose parent names the replacement and whose data says when it was superseded,
 * until that is committed, whichever batch that comes in; before migration 0022 an entry comes in as the page it also is.
 */
async function entryWrites(work: Work, item: ItemRow, entry: ManifestEntry | null, id: string): Promise<EntryWrites> {
  if (!(await knowledgeEnabled(work.store))) {
    if (entry) work.note(`artifact ${item.old_id} is a knowledge entry and came in as a page: this server's database is waiting for migration 0022_knowledge_base.sql`);
    return { statements: [], waitsOn: null, waiting: "{}", settle: [] };
  }
  const waiters = "FROM import_items w WHERE w.import_id = ? AND w.kind = 'artifact' AND w.parent = ?";
  const linked = [
    statement(
      `UPDATE knowledge_entries SET superseded_by = ?, superseded_at = (SELECT ${work.store.jsonValue("w.data", "superseded_at", "text")} ${waiters} AND w.new_id = knowledge_entries.artifact_id)
       WHERE artifact_id IN (SELECT w.new_id ${waiters})`,
      [id, item.import_id, item.old_id, item.import_id, item.old_id]
    ),
    statement("UPDATE import_items SET parent = NULL, data = '{}' WHERE import_id = ? AND kind = 'artifact' AND parent = ?", [item.import_id, item.old_id])
  ];
  if (!entry) return { statements: linked, waitsOn: null, waiting: "{}", settle: [] };
  const row = [id, entry.format, entry.verified_at, entry.verified_by, entry.verified_version, null, null];
  const statements = [...insertRows("knowledge_entries", ENTRY_COLUMNS, [row]), ...linked];
  if (entry.superseded_by === null) return { statements, waitsOn: null, waiting: "{}", settle: [] };
  // WHY: the replacement may be committed by a call running beside this one, so the batch reads whether it is in only after this entry says it waits on it.
  const replacement = "FROM import_items r WHERE r.import_id = ? AND r.kind = 'artifact' AND r.old_id = ? AND r.state = 'committed'";
  const named = [item.import_id, entry.superseded_by];
  const settle = [
    statement(`UPDATE knowledge_entries SET superseded_by = (SELECT r.new_id ${replacement}), superseded_at = ? WHERE artifact_id = ? AND EXISTS (SELECT 1 ${replacement})`, [
      ...named,
      entry.superseded_at,
      id,
      ...named
    ]),
    statement(`UPDATE import_items SET parent = NULL, data = '{}' WHERE import_id = ? AND kind = 'artifact' AND old_id = ? AND EXISTS (SELECT 1 ${replacement})`, [
      item.import_id,
      item.old_id,
      ...named
    ])
  ];
  return { statements, waitsOn: entry.superseded_by, waiting: JSON.stringify({ superseded_at: entry.superseded_at }), settle };
}

/**
 * Grants on the projects and artifacts this import made, and on the organization, to principals it matched, as
 * they were: one on the organization stops at editor, as sharing does, and an expired one is left out. A grant
 * only ever adds: a principal that holds a role on the resource here already keeps it as it is, and a project
 * that was here before keeps its grants, so an import never reaches what it did not bring.
 */
async function importGrants(work: Work, items: Raw[]): Promise<void> {
  if (items.length === 0) return;
  const { store } = work;
  const [people, holders] = await Promise.all([
    mappedPrincipals(
      work,
      items.flatMap((item) => [typeof item.principal_id === "string" ? item.principal_id : null, typeof item.granted_by === "string" ? item.granted_by : null])
    ),
    mappedPrincipals(work, items.map((item) => (typeof item.principal_id === "string" ? item.principal_id : null)), true)
  ]);
  const grantors = await eligibleOwners(work, [...people.values()]);
  const disabledRows = await queryIn<{ id: string }>(store, [...people.values()], (slice) =>
    statement(`SELECT id FROM principals WHERE id IN (${marks(slice)}) AND disabled_at IS NOT NULL`, slice)
  );
  const disabled = new Set(disabledRows.map((row) => row.id));
  const ids = (type: string) => items.flatMap((item) => (item.resource_type === type && typeof item.resource_id === "string" ? [item.resource_id] : []));
  const [projects, artifacts] = await Promise.all([itemsOf(store, work.session.id, "project", ids("project")), itemsOf(store, work.session.id, "artifact", ids("artifact"))]);
  const now = new Date().toISOString();
  const writes: Statement[] = [];
  for (const [index, item] of items.entries()) {
    const principal = typeof item.principal_id === "string" ? people.get(item.principal_id) : undefined;
    const role = item.role as GrantRole;
    const project = item.resource_type === "project" ? projects.get(String(item.resource_id)) : undefined;
    const artifact = item.resource_type === "artifact" ? artifacts.get(String(item.resource_id)) : undefined;
    const resourceID =
      item.resource_type === "org"
        ? work.organizationID
        : project && (JSON.parse(project.data) as { created?: boolean }).created
          ? project.new_id
          : artifact?.state === "committed"
            ? artifact.new_id
            : undefined;
    const expiresAt = typeof item.expires_at === "string" ? new Date(item.expires_at) : null;
    const skip =
      !principal ? "its holder has no match here"
      : typeof item.principal_id === "string" && !holders.has(item.principal_id) ? "its holder was disabled where it came from"
      : disabled.has(principal) ? "its holder is disabled here"
      : project && !resourceID ? "its project was here already, and keeps the grants it has"
      : !resourceID ? `its ${String(item.resource_type)} was not imported`
      : !(ROLES as readonly string[]).includes(role) ? "its role is unknown"
      : expiresAt && (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) ? "it has expired"
      : null;
    if (skip !== null || !principal || !resourceID) {
      work.summary.grants.skipped++;
      work.note(`a grant on ${String(item.resource_type)} ${String(item.resource_id)} was left out: ${skip ?? "it names nothing here"}`);
      continue;
    }
    if (!work.spend(2)) {
      work.deferred.grants.push(index);
      continue;
    }
    const type = item.resource_type as "org" | "project" | "artifact";
    const granted = type === "org" ? lower(role, "editor") : role;
    const expires = expiresAt ? expiresAt.toISOString() : null;
    const grantID = randomID("grt");
    const live = "principal_id = ? AND resource_type = ? AND resource_id = ? AND revoked_at IS NULL";
    const target = [principal, type, resourceID];
    const named = typeof item.granted_by === "string" ? people.get(item.granted_by) : undefined;
    const grantedBy = named && grantors.has(named) ? named : work.caller.principal.id;
    writes.push(
      statement(
        `INSERT INTO grants (id, principal_id, resource_type, resource_id, role, granted_by, created_at, expires_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM grants WHERE ${live})`,
        [grantID, ...target, granted, grantedBy, now, expires, ...target]
      ),
      work.event(
        "grant.import",
        type === "artifact" ? resourceID : null,
        { grant_id: grantID, resource_type: type, resource_id: resourceID, principal_id: principal, role: granted, expires_at: expires },
        now,
        { sql: "EXISTS (SELECT 1 FROM grants WHERE id = ?)", values: [grantID] }
      )
    );
  }
  if (writes.length === 0) return;
  // WHY: each grant is an insert, then its event; the insert writes nothing where its holder has a role already.
  const results = await store.batch(writes);
  work.summary.grants.imported += results.filter((result, index) => index % 2 === 0 && result.changes > 0).length;
}

const commentsModeIn = (item: Raw) => ((COMMENTS_MODES as readonly unknown[]).includes(item.comments_mode) ? (item.comments_mode as string) : null);

const isStateRule = (value: unknown): value is StateRule => (STATE_RULES as readonly unknown[]).includes(value);

/**
 * What makes an artifact of the manifest a knowledge entry, its verifier matched as history goes; a format this
 * instance does not know, or a version without the source that format keeps, leaves it a page. superseded_by stays
 * the manifest's id until the artifact is committed.
 */
function entryIn(work: Work, id: string, item: Raw, people: Map<string, string>, versions: ManifestVersion[]): ManifestEntry | null {
  const entry = isObject(item.entry) ? item.entry : null;
  if (!entry || !(ENTRY_FORMATS as readonly unknown[]).includes(entry.format)) return null;
  const format = entry.format as EntryFormat;
  if (!versions.every((version) => version.files.some((file) => file.path === SOURCE_FILES[format]))) {
    work.note(`artifact ${id}: a version of it has no ${SOURCE_FILES[format]}, so it came in as a page rather than a knowledge entry`);
    return null;
  }
  const verifiedAt = optionalTime(entry, "verified_at");
  const version = entry.verified_version;
  return {
    format,
    verified_at: verifiedAt,
    verified_by: verifiedAt && typeof entry.verified_by === "string" ? (people.get(entry.verified_by) ?? null) : null,
    verified_version: verifiedAt && typeof version === "number" && Number.isInteger(version) && version >= 1 && version <= versions.length ? version : null,
    superseded_by: typeof entry.superseded_by === "string" && SHAPES.artifact.test(entry.superseded_by) && entry.superseded_by !== id ? entry.superseded_by : null,
    superseded_at: optionalTime(entry, "superseded_at")
  };
}

/** A page's saved-state rules as the manifest gives them; rules this instance does not know leave it off. */
function stateRulesIn(item: Raw): StateRules | null {
  const rules = isObject(item.state) ? item.state : null;
  return rules && isStateRule(rules.read) && isStateRule(rules.write)
    ? { read: rules.read, write: rules.write, local_storage: rules.local_storage === "shared" ? "shared" : "private" }
    : null;
}

const COMMENT_ID = /^cmt_[\w-]{22}$/;
const MAX_COMMENT_BYTES = 10 * 1024;

/**
 * Comments on what the import brought, threads before their replies, as their authors wrote them. Someone who
 * may not own what the import writes, or has no match, gives the comment to the system account, as history goes.
 * A reply whose thread has not come yet waits for the next call, and one whose thread was left out is too.
 */
async function importComments(work: Work, items: Raw[]): Promise<void> {
  if (items.length === 0) return;
  const { store } = work;
  const ids = (name: string) => items.flatMap((item) => (typeof item[name] === "string" ? [item[name] as string] : []));
  const [artifacts, known, mapped] = await Promise.all([
    itemsOf(store, work.session.id, "artifact", ids("artifact_id")),
    itemsOf(store, work.session.id, "comment", [...ids("id"), ...ids("parent_id")]),
    mappedPrincipals(work, [...ids("author_id"), ...ids("resolved_by")])
  ]);
  const eligible = await eligibleOwners(work, [...mapped.values()]);
  const person = (old: unknown) => {
    const id = typeof old === "string" ? mapped.get(old) : undefined;
    return id && eligible.has(id) ? id : SYSTEM_PRINCIPAL_ID;
  };
  const committed = new Map(
    [...artifacts.values()].flatMap((item) => (item.state === "committed" && item.new_id ? [[item.old_id, item.new_id] as [string, string]] : []))
  );
  const latest = await queryIn<{ id: string; current_version: number }>(store, [...committed.values()], (slice) =>
    statement(`SELECT id, current_version FROM artifacts WHERE id IN (${marks(slice)})`, slice)
  );
  const currentOf = new Map(latest.map((row) => [row.id, row.current_version]));
  const pending = new Set(items.map((item) => item.id));
  const now = new Date().toISOString();
  for (const [index, item] of items.entries()) {
    const oldID = typeof item.id === "string" ? item.id : "";
    if (!oldID || known.has(oldID)) continue;
    const artifactID = typeof item.artifact_id === "string" ? committed.get(item.artifact_id) : undefined;
    const parentOld = typeof item.parent_id === "string" ? item.parent_id : null;
    const parent = parentOld ? known.get(parentOld) : undefined;
    if (parentOld && !parent && pending.has(parentOld)) {
      work.deferred.comments.push(index);
      continue;
    }
    const body = typeof item.body === "string" ? item.body.trim() : "";
    let anchor: unknown = null;
    try {
      anchor = readAnchor(item.anchor);
    } catch (error) {
      if (!(error instanceof HTTPError)) throw error;
    }
    if (!artifactID || (parentOld && !parent?.new_id) || !body || new TextEncoder().encode(body).length > MAX_COMMENT_BYTES) {
      work.summary.comments.skipped++;
      continue;
    }
    if (!work.spend(2)) {
      work.deferred.comments.push(index);
      continue;
    }
    const id = COMMENT_ID.test(oldID) && (await store.first("SELECT 1 AS taken FROM comments WHERE id = ?", [oldID])) === null ? oldID : randomID("cmt");
    const at = (name: string) => (typeof item[name] === "string" && !Number.isNaN(Date.parse(item[name] as string)) ? new Date(item[name] as string).toISOString() : null);
    const current = currentOf.get(artifactID) ?? 1;
    const version = typeof item.version === "number" && Number.isInteger(item.version) && item.version >= 1 && item.version <= current ? item.version : current;
    const resolvedAt = parentOld ? null : at("resolved_at");
    await store.batch([
      statement(
        `INSERT INTO comments (id, artifact_id, version, parent_id, author_id, body, anchor, internal, external, resolved_at, resolved_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          artifactID,
          version,
          parent?.new_id ?? null,
          person(item.author_id),
          body,
          anchor === null ? null : JSON.stringify(anchor),
          item.internal === true ? 1 : 0,
          item.external === true ? 1 : 0,
          resolvedAt,
          resolvedAt ? person(item.resolved_by) : null,
          at("created_at") ?? now,
          at("updated_at") ?? now
        ]
      ),
      itemStatement(work.session.id, "comment", oldID, id, "mapped")
    ]);
    known.set(oldID, { import_id: work.session.id, kind: "comment", old_id: oldID, parent: null, new_id: id, state: "mapped", data: "{}" });
    work.summary.comments.imported++;
  }
}

const STATE_COLUMNS = ["artifact_id", "owner_id", "collection", "doc_id", "data", "bytes", "version", "created_by", "created_at", "updated_by", "updated_at"];

/**
 * The saved state of what the import brought: its shared documents, and the own areas of the people it matched.
 * Who wrote each is matched as history goes, else the system account. A document this instance's limits leave no
 * room for is left out, and one sent again changes nothing.
 */
async function importState(work: Work, items: Raw[]): Promise<void> {
  if (items.length === 0) return;
  const { store, config } = work;
  if (!(await stateEnabled(config))) {
    work.summary.state.skipped += items.length;
    work.note(`${items.length} saved documents were left out: this server's database is waiting for migration 0025_artifact_state.sql`);
    return;
  }
  const skipped = new Map<string, number>();
  const skip = (reason: string) => {
    work.summary.state.skipped++;
    skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
  };
  const ids = (name: string) => items.flatMap((item) => (typeof item[name] === "string" ? [item[name] as string] : []));
  const [artifacts, owners, writers] = await Promise.all([
    itemsOf(store, work.session.id, "artifact", ids("artifact_id")),
    mappedPrincipals(work, ids("owner_id"), true),
    mappedPrincipals(work, [...ids("created_by"), ...ids("updated_by")])
  ]);
  const eligible = await eligibleOwners(work, [...writers.values(), ...owners.values()]);
  const person = (old: unknown) => {
    const id = typeof old === "string" ? writers.get(old) : undefined;
    return id && eligible.has(id) ? id : SYSTEM_PRINCIPAL_ID;
  };
  const areaOf = (old: unknown) => {
    if (old === null || old === undefined) return "";
    const id = typeof old === "string" ? owners.get(old) : undefined;
    return id && eligible.has(id) ? id : undefined;
  };
  const committed = new Map([...artifacts.values()].flatMap((item) => (item.state === "committed" && item.new_id ? [[item.old_id, item.new_id] as [string, string]] : [])));
  // What the artifacts hold already, which a batch sent again adds nothing to and the limits count.
  const held = await queryIn<{ artifact_id: string; owner_id: string; collection: string; doc_id: string; bytes: number }>(store, [...committed.values()], (slice) =>
    statement(`SELECT artifact_id, owner_id, collection, doc_id, bytes FROM artifact_state WHERE artifact_id IN (${marks(slice)})`, slice)
  );
  const keyOf = (...parts: string[]) => JSON.stringify(parts);
  const present = new Set(held.map((row) => keyOf(row.artifact_id, row.owner_id, row.collection, row.doc_id)));
  // The budgets a write counts a document against, as each artifact's rows use them so far.
  const usage = new Map<string, { documents: number; bytes: number }>();
  const add = (artifactID: string, owner: string, bytes: number) => {
    for (const budget of stateBudgets(config, owner)) {
      const used = usage.get(keyOf(artifactID, budget.key)) ?? { documents: 0, bytes: 0 };
      usage.set(keyOf(artifactID, budget.key), { documents: used.documents + 1, bytes: used.bytes + bytes });
    }
  };
  for (const row of held) add(row.artifact_id, row.owner_id, row.bytes);
  const fits = (artifactID: string, owner: string, bytes: number) =>
    stateBudgets(config, owner).every((budget) => {
      const used = usage.get(keyOf(artifactID, budget.key)) ?? { documents: 0, bytes: 0 };
      return used.documents < budget.documents && used.bytes + bytes <= budget.bytes;
    });
  const now = new Date().toISOString();
  const at = (item: Raw, name: string) => (typeof item[name] === "string" && !Number.isNaN(Date.parse(item[name] as string)) ? new Date(item[name] as string).toISOString() : now);
  const rows: Value[][] = [];
  for (const [index, item] of items.entries()) {
    const artifactID = typeof item.artifact_id === "string" ? committed.get(item.artifact_id) : undefined;
    const owner = areaOf(item.owner_id);
    let collection: string;
    let docID: string;
    try {
      collection = parseCollection(item.collection);
      docID = parseDocumentID(item.doc_id);
    } catch (error) {
      if (!(error instanceof HTTPError)) throw error;
      skip("its collection or id is not one this instance takes");
      continue;
    }
    const json = item.data === undefined ? undefined : JSON.stringify(item.data);
    const bytes = json === undefined ? 0 : new TextEncoder().encode(json).length;
    if (!artifactID) {
      skip("its artifact was not imported");
      continue;
    }
    if (owner === undefined) {
      skip("whose area it was in has no match here");
      continue;
    }
    if (json === undefined || bytes > MAX_DOCUMENT_BYTES) {
      skip(`it is not JSON of at most ${MAX_DOCUMENT_BYTES / 1024} KB`);
      continue;
    }
    if (present.has(keyOf(artifactID, owner, collection, docID))) continue;
    if (!fits(artifactID, owner, bytes)) {
      skip("its artifact's saved state would pass this instance's limits");
      continue;
    }
    if (!work.spend(1)) {
      work.deferred.state.push(index);
      continue;
    }
    const version = typeof item.version === "number" && Number.isSafeInteger(item.version) && item.version >= 1 ? item.version : 1;
    rows.push([artifactID, owner, collection, docID, json, bytes, version, person(item.created_by), at(item, "created_at"), person(item.updated_by), at(item, "updated_at")]);
    present.add(keyOf(artifactID, owner, collection, docID));
    add(artifactID, owner, bytes);
  }
  for (const [reason, count] of skipped) work.note(`${count} saved ${count === 1 ? "document was" : "documents were"} left out: ${reason}`);
  if (rows.length === 0) return;
  const written = await store.batch(insertRows("artifact_state", STATE_COLUMNS, rows, " ON CONFLICT (artifact_id, owner_id, collection, doc_id) DO NOTHING"));
  work.summary.state.imported += written.reduce((sum, result) => sum + result.changes, 0);
}

/** Each person's stars on what the import brought, as starring makes them; one whose person or resource did not come is left out. */
async function importFavorites(work: Work, items: Raw[]): Promise<void> {
  if (items.length === 0) return;
  const { store } = work;
  const people = await mappedPrincipals(work, items.map((item) => (typeof item.principal_id === "string" ? item.principal_id : null)), true);
  const ids = (type: string) => items.flatMap((item) => (item.resource_type === type && typeof item.resource_id === "string" ? [item.resource_id] : []));
  const [projects, artifacts] = await Promise.all([itemsOf(store, work.session.id, "project", ids("project")), itemsOf(store, work.session.id, "artifact", ids("artifact"))]);
  const now = new Date().toISOString();
  const rows: Value[][] = [];
  for (const [index, item] of items.entries()) {
    const principal = typeof item.principal_id === "string" ? people.get(item.principal_id) : undefined;
    const artifact = item.resource_type === "artifact" ? artifacts.get(String(item.resource_id)) : undefined;
    const resourceID = item.resource_type === "project" ? projects.get(String(item.resource_id))?.new_id : artifact?.state === "committed" ? artifact.new_id : null;
    if (!principal || !resourceID) {
      work.summary.favorites.skipped++;
      continue;
    }
    if (!work.spend(1)) {
      work.deferred.favorites.push(index);
      continue;
    }
    const at = typeof item.created_at === "string" && !Number.isNaN(Date.parse(item.created_at)) ? new Date(item.created_at).toISOString() : now;
    rows.push([principal, String(item.resource_type), resourceID, at]);
  }
  if (rows.length === 0) return;
  const written = await store.batch(
    insertRows("favorites", ["principal_id", "resource_type", "resource_id", "created_at"], rows, " ON CONFLICT (principal_id, resource_type, resource_id) DO NOTHING")
  );
  work.summary.favorites.imported += written.reduce((sum, result) => sum + result.changes, 0);
}

/** Ends the import: what was staged and never committed is removed, now or by the scheduled job. */
async function finishImport(work: Work): Promise<void> {
  const deadline = Date.now() + 10_000;
  const now = new Date().toISOString();
  // WHY: closed before anything staged is removed, so no commit lands on what is being removed.
  await work.store.batch([
    statement("UPDATE imports SET status = 'done', finished_at = ?, updated_at = ? WHERE id = ? AND status = 'open'", [now, now, work.session.id]),
    work.event("org.import.done", null, { organization_id: work.organizationID, ...work.summary.artifacts, grants: work.summary.grants.imported }, now)
  ]);
  const staged = await work.store.query<ItemRow>("SELECT * FROM import_items WHERE import_id = ? AND kind = 'artifact' AND state = 'staged'", [work.session.id]);
  for (const item of staged) {
    if (Date.now() >= deadline || !(await abandon(work.config, item, "the import finished before it was committed", deadline))) break;
    work.note(`artifact ${item.old_id}: the import finished before it was committed`);
  }
  const waiting = await work.store.query<{ old_id: string }>("SELECT old_id FROM import_items WHERE import_id = ? AND kind = 'artifact' AND parent IS NOT NULL", [work.session.id]);
  for (const item of waiting) work.note(`artifact ${item.old_id}: what superseded it is not in this import, so it is no longer marked superseded`);
}

/** One file an import declared, uploaded as its bytes; its size and digest must be the ones the manifest gave. */
export type ImportedFile = { importID: string; artifactID: string; version: number; path: string; bytes: Uint8Array<ArrayBuffer> };

export async function importFile(config: Config, caller: Caller, file: ImportedFile): Promise<{ import_id: string; artifact_id: string; version: number; path: string; bytes: number; sha256: string }> {
  const organizationID = await authorizeImport(config, caller);
  const session = await findImport(config, caller, file.importID, organizationID);
  if (session.status !== "open") throw conflict(`This import is ${session.status}; start a new one`);
  const { store } = config;
  const oldID = `${file.artifactID}/${file.version}/${file.path}`;
  const [item, artifact] = await Promise.all([
    store.first<ItemRow>("SELECT * FROM import_items WHERE import_id = ? AND kind = 'file' AND old_id = ?", [session.id, oldID]),
    store.first<ItemRow>("SELECT * FROM import_items WHERE import_id = ? AND kind = 'artifact' AND old_id = ?", [session.id, file.artifactID])
  ]);
  if (!item?.new_id || !artifact) throw badRequest(`This import declared no file ${file.path} in version ${file.version} of ${file.artifactID}; send its artifact first`);
  const declared = JSON.parse(item.data) as { bytes: number; sha256?: string };
  const sha256 = await sha256Hex(file.bytes);
  const done = { import_id: session.id, artifact_id: file.artifactID, version: file.version, path: file.path, bytes: file.bytes.length, sha256 };
  if (item.state === "uploaded") {
    if (declared.sha256 === sha256) return done;
    throw conflict(`${file.path} of version ${file.version} of ${file.artifactID} was already uploaded with other bytes`);
  }
  if (artifact.state !== "staged") throw conflict(`${file.artifactID} is ${artifact.state} in this import, so it takes no more files`);
  if (file.bytes.length !== declared.bytes) throw badRequest(`${file.path} is ${file.bytes.length} bytes, and the manifest says ${declared.bytes}`);
  if (declared.sha256 && declared.sha256 !== sha256) throw badRequest(`${file.path} does not match the sha256 the manifest gives`);
  const contentType = contentTypeFor(file.path);
  const findings = isScannable(contentType) ? scanForSecrets([{ path: file.path, contentType, bytes: file.bytes.subarray(0, MAX_SCAN_BYTES) }]).length : 0;
  await config.blobs.put(item.new_id, file.bytes, contentType);
  await store.batch([
    statement("UPDATE import_items SET state = 'uploaded', data = ? WHERE import_id = ? AND kind = 'file' AND old_id = ? AND state = 'declared'", [
      JSON.stringify({ bytes: declared.bytes, sha256, findings }),
      session.id,
      oldID
    ]),
    statement("UPDATE imports SET updated_at = ? WHERE id = ?", [new Date().toISOString(), session.id])
  ]);
  return done;
}

/** The scheduled share of imports: expire the ones idle for a day, then remove what unfinished ones staged, 20 at a time. */
export async function runImportCleanup(config: Config, now: Date, deadline: number): Promise<Record<string, unknown>> {
  if (!(await transfersEnabled(config.store))) return { skipped: "migration 0021_exports.sql is not applied" };
  const at = now.toISOString();
  const { changes: expired } = await config.store.run("UPDATE imports SET status = 'expired', finished_at = ? WHERE status = 'open' AND updated_at <= ?", [
    at,
    new Date(now.getTime() - DAY_MS).toISOString()
  ]);
  const leftover = await config.store.query<ItemRow>(
    `SELECT i.* FROM import_items i JOIN imports m ON m.id = i.import_id
     WHERE i.kind = 'artifact' AND i.state = 'staged' AND m.status <> 'open' LIMIT 20`
  );
  let removed = 0;
  for (const item of leftover) {
    if (Date.now() >= deadline || !(await abandon(config, item, "the import ended before it was committed", deadline))) break;
    removed++;
  }
  return { expired, removed };
}

export const IMPORTS: Job = { name: "imports", budgetMs: 15_000, run: runImportCleanup };
