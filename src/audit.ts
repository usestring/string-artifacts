import type { Caller } from "./auth";
import type { Config } from "./config";
import { decodeCursor, pageOf } from "./cursor";
import { badRequest, oneOf } from "./errors";
import { displayName, getPrincipal, getUserByEmail } from "./identity";
import { authorizeOrganization, type OrganizationSummary } from "./organizations";
import type { Value } from "./store/store";
import { DAY_MS } from "./time";

export const RESULTS = ["ok", "denied"] as const;
export type Result = (typeof RESULTS)[number];

/** The filters list_audit_events takes by these names, and REST and /org/audit as query parameters. */
export const AUDIT_FILTERS = ["actor", "action", "artifact_id", "project_id", "result", "since", "until"] as const;

/** Longer than any action the log records. */
export const MAX_ACTION = 50;

/** actor is an email or a principal id; action is exact, or ends in * to match a prefix such as artifact.*; since and until are dates or times, until included. */
export type AuditFilters = {
  organizationID?: string;
  actor?: string;
  action?: string;
  artifactID?: string;
  projectID?: string;
  result?: Result;
  since?: string;
  until?: string;
};

export type AuditPrincipal = { id: string; kind: string | null; name: string; email: string | null };

export type AuditEvent = {
  id: number;
  at: string;
  action: string;
  result: Result;
  deny_reason: string | null;
  /** Who made the call: a service acting for someone, whom on_behalf_of names, or an agent, whose sponsor sponsor names. */
  actor: AuditPrincipal;
  on_behalf_of: AuditPrincipal | null;
  sponsor: AuditPrincipal | null;
  key: { id: string; name: string | null } | null;
  surface: string | null;
  artifact: { id: string; title: string | null } | null;
  project: { id: string; name: string | null } | null;
  /** Whom it was done to: a grantee, a member, a key's holder, an agent. */
  target: AuditPrincipal | null;
  /** What the caller said it is (X-Client-Name), unverified. */
  client_name: string | null;
  ip: string | null;
  user_agent: string | null;
  request_id: string | null;
  detail: Record<string, unknown>;
};

/** The filters among `values`, by AUDIT_FILTERS' names; an empty one is left out. */
export function parseAuditFilters(values: Record<string, unknown>): AuditFilters {
  const text = (name: (typeof AUDIT_FILTERS)[number]) => {
    const value = values[name];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") throw badRequest(`${name} must be a string`);
    return value.trim() || undefined;
  };
  const result = text("result");
  const action = text("action");
  if (action !== undefined && action.length > MAX_ACTION) throw badRequest(`action is longer than ${MAX_ACTION} characters`);
  return {
    actor: text("actor"),
    action,
    artifactID: text("artifact_id"),
    projectID: text("project_id"),
    result: result === undefined ? undefined : oneOf(RESULTS, result, "result"),
    since: text("since"),
    until: text("until")
  };
}

/** The bound of a CSV download, which takes the newest events of its filter. */
export const MAX_CSV_EVENTS = 10_000;

type AuditRow = {
  id: number;
  at: string;
  action: string;
  result: Result;
  deny_reason: string | null;
  detail: string;
  key_id: string | null;
  key_name: string | null;
  client_name: string | null;
  ip: string | null;
  user_agent: string | null;
  request_id: string | null;
  artifact_id: string | null;
  artifact_title: string | null;
  project_id: string | null;
  project_name: string | null;
} & { [column in `${"actor" | "behalf" | "sponsor" | "target"}_${"id" | "kind" | "name" | "email"}`]: string | null };

// WHY: an artifact or project is named only while it belongs to the organization whose log it is, so one that
// moved to another organization since shows by id alone.
const AUDIT_SELECT = `SELECT e.id, e.at, e.action, e.result, e.deny_reason, e.detail, e.key_id, k.name AS key_name, e.actor_kind,
    e.client_name, e.ip, e.user_agent, e.request_id, e.artifact_id, art.title AS artifact_title, e.project_id, prj.name AS project_name,
    e.actor_id, a.name AS actor_name, a.email AS actor_email,
    e.on_behalf_of AS behalf_id, b.kind AS behalf_kind, b.name AS behalf_name, b.email AS behalf_email,
    e.sponsor_id, s.kind AS sponsor_kind, s.name AS sponsor_name, s.email AS sponsor_email,
    e.target_principal_id AS target_id, t.kind AS target_kind, t.name AS target_name, t.email AS target_email
  FROM events e JOIN principals a ON a.id = e.actor_id
  LEFT JOIN principals b ON b.id = e.on_behalf_of
  LEFT JOIN principals s ON s.id = e.sponsor_id
  LEFT JOIN principals t ON t.id = e.target_principal_id
  LEFT JOIN api_keys k ON k.id = e.key_id
  LEFT JOIN artifacts art ON art.id = e.artifact_id AND art.organization_id = e.organization_id
  LEFT JOIN projects prj ON prj.id = e.project_id AND prj.organization_id = e.organization_id`;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A time as the log stores it; a date alone is that day's start, or for until the next day's. */
export function bound(value: string, field: "since" | "until"): string {
  const date = DATE.test(value);
  const time = new Date(date ? `${value}T00:00:00.000Z` : value).getTime();
  if (Number.isNaN(time)) throw badRequest(`${field} must be a date such as 2026-10-19 or a time such as 2026-10-19T12:00:00Z`);
  return new Date(time + (date && field === "until" ? DAY_MS : 0)).toISOString();
}

/** The organization's events that match, as SQL; null when the actor named is no one, so nothing matches. */
async function matching(config: Config, organizationID: string, filters: AuditFilters): Promise<{ clauses: string[]; values: Value[] } | null> {
  const clauses = ["e.organization_id = ?"];
  const values: Value[] = [organizationID];
  if (filters.actor) {
    const actor = filters.actor.includes("@") ? await getUserByEmail(config.store, filters.actor.trim()) : await getPrincipal(config.store, filters.actor.trim());
    if (!actor) return null;
    clauses.push("(e.actor_id = ? OR e.on_behalf_of = ? OR e.sponsor_id = ?)");
    values.push(actor.id, actor.id, actor.id);
  }
  if (filters.action) {
    if (filters.action.endsWith("*")) {
      const prefix = filters.action.slice(0, -1);
      clauses.push("substr(e.action, 1, ?) = ?");
      values.push([...prefix].length, prefix);
    } else {
      clauses.push("e.action = ?");
      values.push(filters.action);
    }
  }
  if (filters.artifactID) {
    clauses.push("e.artifact_id = ?");
    values.push(filters.artifactID);
  }
  if (filters.projectID) {
    clauses.push("e.project_id = ?");
    values.push(filters.projectID);
  }
  if (filters.result) {
    clauses.push("e.result = ?");
    values.push(filters.result);
  }
  if (filters.since) {
    clauses.push("e.at >= ?");
    values.push(bound(filters.since, "since"));
  }
  if (filters.until) {
    clauses.push(DATE.test(filters.until) ? "e.at < ?" : "e.at <= ?");
    values.push(bound(filters.until, "until"));
  }
  return { clauses, values };
}

function principalOf(row: AuditRow, prefix: "actor" | "behalf" | "sponsor" | "target"): AuditPrincipal | null {
  const id = row[`${prefix}_id`];
  if (!id) return null;
  const email = row[`${prefix}_email`];
  return { id, kind: row[`${prefix}_kind`], name: displayName(row[`${prefix}_name`], email, id), email };
}

export function parseDetail(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function summarize(row: AuditRow): AuditEvent {
  const detail = parseDetail(row.detail);
  const actor = principalOf(row, "actor");
  if (!actor) throw new Error(`event ${row.id} has no actor`);
  return {
    id: Number(row.id),
    at: row.at,
    action: row.action,
    result: row.result,
    deny_reason: row.deny_reason,
    actor,
    on_behalf_of: principalOf(row, "behalf"),
    sponsor: principalOf(row, "sponsor"),
    key: row.key_id ? { id: row.key_id, name: row.key_name } : null,
    surface: typeof detail.surface === "string" ? detail.surface : null,
    artifact: row.artifact_id ? { id: row.artifact_id, title: row.artifact_title } : null,
    project: row.project_id ? { id: row.project_id, name: row.project_name } : null,
    target: principalOf(row, "target"),
    client_name: row.client_name,
    ip: row.ip,
    user_agent: row.user_agent,
    request_id: row.request_id,
    detail
  };
}

/** The newest `limit` events of the organization's log that match, before the event `before` when given, for its admins. */
async function auditRows(config: Config, caller: Caller, filters: AuditFilters, limit: number, before?: number): Promise<{ organization: OrganizationSummary; rows: AuditRow[] }> {
  const organization = await authorizeOrganization(config, caller, "audit", filters.organizationID);
  const where = await matching(config, organization.id, filters);
  if (!where) return { organization, rows: [] };
  if (before !== undefined) {
    where.clauses.push("e.id < ?");
    where.values.push(before);
  }
  const rows = await config.store.query<AuditRow>(`${AUDIT_SELECT} WHERE ${where.clauses.join(" AND ")} ORDER BY e.id DESC LIMIT ?`, [...where.values, limit]);
  return { organization, rows };
}

/** The organization's audit log, newest first. Each page's cursor continues after its last event. */
export async function listAuditEvents(
  config: Config,
  caller: Caller,
  filters: AuditFilters,
  page: { limit: number; cursor?: string }
): Promise<{ organization: OrganizationSummary; events: AuditEvent[]; next_cursor: string | null }> {
  const before = page.cursor === undefined ? undefined : Number(decodeCursor(page.cursor)[1]);
  if (before !== undefined && !Number.isSafeInteger(before)) throw badRequest("cursor is not one this server returned");
  const { organization, rows } = await auditRows(config, caller, filters, page.limit + 1, before);
  const { page: events, next_cursor } = pageOf(rows, page.limit, (row) => [row.at, String(row.id)]);
  return { organization, events: events.map(summarize), next_cursor };
}

const CSV_COLUMNS = [
  "id",
  "at",
  "action",
  "result",
  "deny_reason",
  "actor",
  "actor_kind",
  "on_behalf_of",
  "sponsor",
  "key_id",
  "key",
  "surface",
  "artifact_id",
  "artifact",
  "project_id",
  "project",
  "target",
  "client_name",
  "ip",
  "user_agent",
  "request_id",
  "detail"
] as const;

/** RFC 4180 quoting. A cell that a spreadsheet would run as a formula is prefixed with ', since titles and names are anyone's text. */
function cell(value: string | number | null): string {
  const text = value === null ? "" : String(value);
  const inert = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(inert) ? `"${inert.replaceAll('"', '""')}"` : inert;
}

const who = (principal: AuditPrincipal | null) => principal && (principal.email ?? principal.name);

function csvRow(event: AuditEvent): string {
  const values: Record<(typeof CSV_COLUMNS)[number], string | number | null> = {
    id: event.id,
    at: event.at,
    action: event.action,
    result: event.result,
    deny_reason: event.deny_reason,
    actor: who(event.actor),
    actor_kind: event.actor.kind,
    on_behalf_of: who(event.on_behalf_of),
    sponsor: who(event.sponsor),
    key_id: event.key?.id ?? null,
    key: event.key?.name ?? null,
    surface: event.surface,
    artifact_id: event.artifact?.id ?? null,
    artifact: event.artifact?.title ?? null,
    project_id: event.project?.id ?? null,
    project: event.project?.name ?? null,
    target: who(event.target),
    client_name: event.client_name,
    ip: event.ip,
    user_agent: event.user_agent,
    request_id: event.request_id,
    detail: JSON.stringify(event.detail)
  };
  return CSV_COLUMNS.map((column) => cell(values[column])).join(",");
}

/** The events the filter matches, newest first and at most MAX_CSV_EVENTS, as CSV with a header row. */
export async function auditCSV(config: Config, caller: Caller, filters: AuditFilters): Promise<{ organization: OrganizationSummary; csv: string }> {
  const { organization, rows } = await auditRows(config, caller, filters, MAX_CSV_EVENTS);
  return { organization, csv: [CSV_COLUMNS.join(","), ...rows.map((row) => csvRow(summarize(row)))].join("\r\n") + "\r\n" };
}
