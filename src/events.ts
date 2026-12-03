import type { Caller } from "./auth";
import { recordsMembers, SYSTEM_PRINCIPAL_ID } from "./identity";
import { statement, type Statement, type Store, type Value } from "./store/store";

export function onBehalfOf(caller: Caller): string | null {
  return caller.actor.id === caller.principal.id ? null : caller.principal.id;
}

/** A condition the row is written under, so an event can share a batch with a guarded write that may change nothing. */
export type EventGuard = { sql: string; values: Value[] };

/** The state an artifact must be in for a write to apply. */
export type Condition = { where: string; values: Value[] };

/** The guard that holds while artifact `id` is in the state `condition` describes. */
export function artifactIn(id: string, condition: Condition): EventGuard {
  return { sql: `EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND ${condition.where})`, values: [id, ...condition.values] };
}

/** Migration 0011 adds the audit columns of events with the organization tables, so one probe answers for both. */
export function recordsAudit(store: Store): Promise<boolean> {
  return recordsMembers(store);
}

/** Where a call came from, for the audit columns of its events. clientName is what the caller says it is, unverified. */
export type CallOrigin = { requestID: string; ip: string | null; userAgent: string | null; clientName: string | null };

type Audit = {
  result: "ok" | "denied";
  denyReason: string | null;
  keyID: string | null;
  actorKind: string;
  sponsorID: string | null;
  origin: CallOrigin | null;
  /** The caller's own organization, for an event that names nothing else. */
  home: string | null;
};

type Row = [at: string, actorID: string, onBehalfOf: string | null, action: string, artifactID: string | null, detail: string];

const INSERT_EVENT = "INSERT INTO events (at, actor_id, on_behalf_of, action, artifact_id, detail)";
const AUDIT_COLUMNS = "organization_id, project_id, result, deny_reason, key_id, actor_kind, sponsor_id, client_name, ip, user_agent, request_id, target_principal_id";
const ORGANIZATION_OF = `COALESCE(?, (SELECT organization_id FROM artifacts WHERE id = ?), (SELECT organization_id FROM projects WHERE id = ?),
  (SELECT organization_id FROM principals WHERE id = ? AND kind = 'agent'), ?)`;
const PROJECT_OF = "COALESCE(?, (SELECT project_id FROM artifacts WHERE id = ?))";

const idIn = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/**
 * What an event is about, as every writer records it: its artifact, and in its detail organization_id
 * (from_organization_id first, for a page that leaves one), project_id, a grant's resource_type and
 * resource_id, and principal_id or agent_id for whom it was done to. Its organization is the first of these
 * that names one, so an organization's audit log holds what happened to its own artifacts, projects, members
 * and agents, whoever did it.
 */
function subjectOf(detail: Record<string, unknown>) {
  const resource = idIn(detail.resource_id);
  const agent = idIn(detail.agent_id);
  return {
    organization: idIn(detail.from_organization_id) ?? idIn(detail.organization_id) ?? (detail.resource_type === "org" ? resource : null),
    project: idIn(detail.project_id) ?? (detail.resource_type === "project" ? resource : null),
    agent,
    target: idIn(detail.principal_id) ?? agent
  };
}

function insertEvent(row: Row, detail: Record<string, unknown>, audit: Audit | null, when?: EventGuard): Statement {
  if (!audit) {
    return when
      ? statement(`${INSERT_EVENT} SELECT ?, ?, ?, ?, ?, ? WHERE ${when.sql}`, [...row, ...when.values])
      : statement(`${INSERT_EVENT} VALUES (?, ?, ?, ?, ?, ?)`, row);
  }
  const artifactID = row[4];
  const subject = subjectOf(detail);
  const named = artifactID !== null || Object.values(subject).some((value) => value !== null);
  const { origin } = audit;
  const values = [
    ...row,
    subject.organization,
    artifactID,
    subject.project,
    subject.agent,
    named ? null : audit.home,
    subject.project,
    artifactID,
    audit.result,
    audit.denyReason,
    audit.keyID,
    audit.actorKind,
    audit.sponsorID,
    origin?.clientName ?? null,
    origin?.ip ?? null,
    origin?.userAgent ?? null,
    origin?.requestID ?? null,
    subject.target
  ];
  return statement(
    `INSERT INTO events (at, actor_id, on_behalf_of, action, artifact_id, detail, ${AUDIT_COLUMNS})
     SELECT ?, ?, ?, ?, ?, ?, ${ORGANIZATION_OF}, ${PROJECT_OF}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${when ? ` WHERE ${when.sql}` : ""}`,
    [...values, ...(when?.values ?? [])]
  );
}

/**
 * One row of the event log; `artifactID` is null for an event about anything else. A refusal's detail
 * carries result: denied and its deny_reason.
 */
export function eventStatement(
  caller: Caller,
  action: string,
  artifactID: string | null,
  detail: Record<string, unknown>,
  now: string,
  when?: EventGuard
): Statement {
  const recorded = JSON.stringify({ ...detail, surface: caller.surface, ...(caller.key ? { key_id: caller.key.id } : {}) });
  const audit: Audit | null = caller.origin && {
    result: detail.result === "denied" ? "denied" : "ok",
    denyReason: idIn(detail.deny_reason),
    keyID: caller.key?.id ?? null,
    actorKind: caller.actor.kind,
    sponsorID: caller.sponsor?.principal.id ?? null,
    origin: caller.origin,
    home: caller.viewer.organizationID
  };
  return insertEvent([now, caller.actor.id, onBehalfOf(caller), action, artifactID, recorded], detail, audit, when);
}

/**
 * An event without a signed-in caller: it acts as the system account, through no surface. `audited` is what
 * recordsAudit says; `origin` is where the request that caused it came from, when one did.
 */
export function systemEventStatement(
  action: string,
  artifactID: string | null,
  detail: Record<string, unknown>,
  now: string,
  when: EventGuard | undefined,
  audited: boolean,
  origin: CallOrigin | null = null
): Statement {
  const audit: Audit | null = audited
    ? {
        result: detail.result === "denied" ? "denied" : "ok",
        denyReason: idIn(detail.deny_reason),
        keyID: null,
        actorKind: "service",
        sponsorID: null,
        origin,
        home: null
      }
    : null;
  return insertEvent([now, SYSTEM_PRINCIPAL_ID, null, action, artifactID, JSON.stringify(detail)], detail, audit, when);
}

/** Who an OAuth connection acts as, and the key underneath it. */
export type ConnectionActor = { id: string; kind: string; organizationID: string | null; sponsorID: string | null; keyID: string };

/**
 * An event an OAuth client's own request causes, outside any tool call: it is recorded as the principal its connection
 * acts as. `audited` is what recordsAudit says.
 */
export function principalEventStatement(
  actor: ConnectionActor,
  action: string,
  detail: Record<string, unknown>,
  now: string,
  audited: boolean,
  when?: EventGuard
): Statement {
  const audit: Audit | null = audited
    ? { result: "ok", denyReason: null, keyID: actor.keyID, actorKind: actor.kind, sponsorID: actor.sponsorID, origin: null, home: actor.organizationID }
    : null;
  return insertEvent([now, actor.id, null, action, null, JSON.stringify(detail)], detail, audit, when);
}
