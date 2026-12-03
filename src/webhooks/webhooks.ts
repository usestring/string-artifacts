import { authorize } from "../access";
import { updateStatement } from "../artifacts";
import type { Caller } from "../auth";
import type { Config } from "../config";
import { hmacSign, randomID, randomSecret } from "../crypto_helpers";
import { decodeCursor, keyset, pageOf } from "../cursor";
import { badRequest, conflict, notEnabled, notFound } from "../errors";
import { eventStatement } from "../events";
import { EVENT_TYPES, typeOfAction, type EventType } from "../feed";
import { authorizeOrganization } from "../organizations";
import { authorizeProject } from "../projects";
import { summarizePrincipal, type PrincipalSummary } from "../sharing";
import { statement, type Value } from "../store/store";
import { endpointRefusal } from "../network";
import { creationTime } from "../time";

export const WEBHOOKS_NOT_ENABLED = "Webhooks are not enabled yet: this server's database is waiting for migration 0016_webhooks.sql";

export function webhooksEnabled(config: Config): Promise<boolean> {
  return config.store.hasTable("webhooks");
}

async function assertWebhooksEnabled(config: Config): Promise<void> {
  if (!(await webhooksEnabled(config))) throw notEnabled(WEBHOOKS_NOT_ENABLED);
}

/** Webhooks an organization may have at once, its projects' included. */
export const MAX_WEBHOOKS = 25;

export const DELIVERY_STATUSES = ["pending", "failed", "delivered", "dead"] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export type WebhookRow = {
  id: string;
  organization_id: string;
  project_id: string | null;
  url: string;
  secret_salt: string;
  secret_hint: string;
  event_types: string | null;
  active: number;
  cursor: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

type ListedRow = WebhookRow & { creator_kind: PrincipalSummary["kind"] | null; creator_name: string | null; creator_email: string | null };

export type Webhook = {
  id: string;
  organization_id: string;
  /** The project whose events it takes, with those of the projects inside it; null for its organization's. */
  project_id: string | null;
  url: string;
  /** null for every type, ones added later included. */
  event_types: EventType[] | null;
  active: boolean;
  /** The last four characters of its secret. */
  secret_hint: string;
  created_by: PrincipalSummary | null;
  created_at: string;
  updated_at: string;
};

/** A webhook that was not deleted, in a project that was not deleted either; `w` is the webhook. */
export const LIVE_WEBHOOK = "w.deleted_at IS NULL AND (w.project_id IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.id = w.project_id AND p.deleted_at IS NULL))";

const LISTED = "SELECT w.*, c.kind AS creator_kind, c.name AS creator_name, c.email AS creator_email FROM webhooks w LEFT JOIN principals c ON c.id = w.created_by";

/** The types a webhook takes, null for every type; one this code no longer knows is left out. */
export function eventTypesOf(row: Pick<WebhookRow, "event_types">): EventType[] | null {
  if (row.event_types === null) return null;
  const stored: unknown = JSON.parse(row.event_types);
  return Array.isArray(stored) ? EVENT_TYPES.filter((type) => stored.includes(type)) : [];
}

function summarize(row: ListedRow): Webhook {
  return {
    id: row.id,
    organization_id: row.organization_id,
    project_id: row.project_id,
    url: row.url,
    event_types: eventTypesOf(row),
    active: Boolean(row.active),
    secret_hint: row.secret_hint,
    created_by: row.creator_kind ? summarizePrincipal({ id: row.created_by, kind: row.creator_kind, name: row.creator_name ?? "", email: row.creator_email }) : null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

/** The secret that signs a webhook's deliveries, which nothing stores: its salt and id signed with SIGNING_KEY. */
export async function webhookSecret(config: Config, id: string, salt: string): Promise<string> {
  return `whsec_${await hmacSign(config.signingKey, `webhook-secret:${id}:${salt}`)}`;
}

async function newSecret(config: Config, id: string): Promise<{ secret: string; columns: { secret_salt: string; secret_hint: string } }> {
  const salt = randomSecret();
  const secret = await webhookSecret(config, id, salt);
  return { secret, columns: { secret_salt: salt, secret_hint: secret.slice(-4) } };
}

/** What a webhook stores of the types it takes: each named one once, in the feed's order, or null for every type. */
const storedTypes = (types: readonly EventType[] | null) => types && JSON.stringify(EVENT_TYPES.filter((type) => types.includes(type)));

/** The endpoint a webhook may send to, checked as every send checks it again. */
async function assertEndpoint(config: Config, url: string): Promise<string> {
  const refusal = await endpointRefusal(config.network, url);
  if (refusal) throw badRequest(refusal);
  return url;
}

export async function newestEvent(config: Config): Promise<number> {
  const row = await config.store.first<{ top: number | null }>("SELECT MAX(id) AS top FROM events");
  return Number(row?.top ?? 0);
}

/** An organization's events, or one of its projects' and those of the projects inside it. */
type WebhookScope = { organizationID: string; projectID: string | null };

export type ScopeRequest = { projectID?: string; organizationID?: string };

type WebhookAction = "webhooks" | "list_webhooks";

/** The scope a call names, project_id or else the organization named or the caller's own, once the caller may do `action` there. */
async function authorizeScope(config: Config, caller: Caller, action: WebhookAction, request: ScopeRequest): Promise<WebhookScope> {
  await assertWebhooksEnabled(config);
  if (request.projectID !== undefined) {
    if (request.organizationID !== undefined) throw badRequest("Send project_id or organization_id, not both");
    const { project } = await authorizeProject(config, caller, action, request.projectID);
    return { organizationID: project.organization_id, projectID: project.id };
  }
  const organization = await authorizeOrganization(config, caller, action, request.organizationID);
  return { organizationID: organization.id, projectID: null };
}

/**
 * A live webhook once the caller may do `action` on its organization, or on its project, as making it took. One the
 * caller has no role on the scope of is missing, the same as one that does not exist.
 */
async function authorizeWebhook(config: Config, caller: Caller, action: WebhookAction, id: string): Promise<ListedRow> {
  await assertWebhooksEnabled(config);
  const row = await config.store.first<ListedRow>(`${LISTED} WHERE w.id = ? AND ${LIVE_WEBHOOK}`, [id]);
  if (!row) throw notFound("webhook");
  const unseen = notFound("webhook");
  if (row.project_id) await authorizeProject(config, caller, action, row.project_id, () => ({ unseen }));
  else await authorize(config, caller, action, { type: "org", id: row.organization_id }, { unseen });
  return row;
}

/** One webhook, for whoever may see the webhooks of its organization or project. */
export async function readWebhook(config: Config, caller: Caller, id: string): Promise<Webhook> {
  return summarize(await authorizeWebhook(config, caller, "list_webhooks", id));
}

/** The webhooks of an organization, or of one project, oldest first. */
export async function listWebhooks(config: Config, caller: Caller, request: ScopeRequest): Promise<{ organization_id: string; project_id: string | null; webhooks: Webhook[] }> {
  const scope = await authorizeScope(config, caller, "list_webhooks", request);
  const where = scope.projectID === null ? "w.organization_id = ? AND w.project_id IS NULL" : "w.project_id = ?";
  const rows = await config.store.query<ListedRow>(`${LISTED} WHERE ${where} AND w.deleted_at IS NULL ORDER BY w.created_at, w.id`, [scope.projectID ?? scope.organizationID]);
  return { organization_id: scope.organizationID, project_id: scope.projectID, webhooks: rows.map(summarize) };
}

type NewWebhook = ScopeRequest & { url: string; eventTypes: EventType[] | null };

/**
 * A webhook for the scope the caller names, which sends what happens from now on, signed with a secret returned
 * this once. An organization has at most MAX_WEBHOOKS, its projects' included.
 */
export async function createWebhook(config: Config, caller: Caller, input: NewWebhook): Promise<Webhook & { secret: string }> {
  const scope = await authorizeScope(config, caller, "webhooks", input);
  const url = await assertEndpoint(config, input.url);
  const id = randomID("whk");
  const [{ secret, columns }, cursor] = await Promise.all([newSecret(config, id), newestEvent(config)]);
  const now = creationTime();
  const types = storedTypes(input.eventTypes);
  const [created] = await config.store.batch([
    statement(
      `INSERT INTO webhooks (id, organization_id, project_id, url, secret_salt, secret_hint, event_types, active, cursor, created_by, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM webhooks w WHERE w.organization_id = ? AND ${LIVE_WEBHOOK}) < ?`,
      [id, scope.organizationID, scope.projectID, url, columns.secret_salt, columns.secret_hint, types, cursor, caller.principal.id, now, now, scope.organizationID, MAX_WEBHOOKS]
    ),
    eventStatement(
      caller,
      "webhook.create",
      null,
      { webhook_id: id, organization_id: scope.organizationID, project_id: scope.projectID, url_host: new URL(url).host, event_types: eventTypesOf({ event_types: types }) },
      now,
      { sql: "EXISTS (SELECT 1 FROM webhooks WHERE id = ?)", values: [id] }
    )
  ]);
  if (created.changes === 0) throw conflict(`A team has at most ${MAX_WEBHOOKS} webhooks; delete one first`);
  const row = await config.store.first<ListedRow>(`${LISTED} WHERE w.id = ?`, [id]);
  if (!row) throw new Error(`webhook ${id} missing right after it was made`);
  return { ...summarize(row), secret };
}

type WebhookPatch = { url?: string; eventTypes?: EventType[] | null; active?: boolean; rotateSecret?: boolean };

/**
 * Changes a webhook: its url, checked as a new one is, its types, whether it is active, or its secret, which a
 * rotation returns this once. Resuming skips what happened while it was paused. Whoever changes where it sends,
 * or takes its new secret, becomes its creator, so it sends only what they can see.
 */
export async function updateWebhook(config: Config, caller: Caller, id: string, patch: WebhookPatch): Promise<Webhook & { secret?: string }> {
  const row = await authorizeWebhook(config, caller, "webhooks", id);
  const columns: Record<string, Value> = {};
  const detail: Record<string, unknown> = {};
  if (patch.url !== undefined && patch.url !== row.url) {
    columns.url = await assertEndpoint(config, patch.url);
    detail.url_host = new URL(patch.url).host;
  }
  const types = patch.eventTypes === undefined ? undefined : storedTypes(patch.eventTypes);
  if (types !== undefined && types !== row.event_types) {
    columns.event_types = types;
    detail.event_types = eventTypesOf({ event_types: types });
  }
  if (patch.active !== undefined && patch.active !== Boolean(row.active)) {
    columns.active = patch.active ? 1 : 0;
    if (patch.active) columns.cursor = await newestEvent(config);
    detail.active = patch.active;
  }
  const rotated = patch.rotateSecret ? await newSecret(config, row.id) : null;
  if (rotated) {
    Object.assign(columns, rotated.columns);
    detail.secret_rotated = true;
  }
  if ((columns.url !== undefined || rotated) && caller.principal.id !== row.created_by) {
    columns.created_by = caller.principal.id;
    detail.created_by = caller.principal.id;
  }
  if (Object.keys(columns).length === 0) return summarize(row);
  const now = new Date().toISOString();
  await config.store.batch([
    updateStatement("webhooks", { ...columns, updated_at: now }, "id = ? AND deleted_at IS NULL", row.id),
    eventStatement(caller, "webhook.update", null, { webhook_id: row.id, organization_id: row.organization_id, project_id: row.project_id, ...detail }, now)
  ]);
  const updated = await config.store.first<ListedRow>(`${LISTED} WHERE w.id = ?`, [row.id]);
  if (!updated) throw new Error(`webhook ${row.id} missing right after it was changed`);
  return rotated ? { ...summarize(updated), secret: rotated.secret } : summarize(updated);
}

/** Deletes a webhook: nothing more is queued or sent to it, and what was queued stays in its log until it is pruned. */
export async function deleteWebhook(config: Config, caller: Caller, id: string): Promise<{ id: string; deleted: true; organization_id: string; project_id: string | null }> {
  const row = await authorizeWebhook(config, caller, "webhooks", id);
  const now = new Date().toISOString();
  await config.store.batch([
    updateStatement("webhooks", { deleted_at: now, updated_at: now }, "id = ? AND deleted_at IS NULL", row.id),
    eventStatement(caller, "webhook.delete", null, { webhook_id: row.id, organization_id: row.organization_id, project_id: row.project_id, url_host: new URL(row.url).host }, now)
  ]);
  return { id: row.id, deleted: true, organization_id: row.organization_id, project_id: row.project_id };
}

type DeliveryRow = {
  id: string;
  webhook_id: string;
  event_id: number;
  replay_of: string | null;
  attempt: number;
  status: DeliveryStatus;
  response_status: number | null;
  error: string | null;
  next_attempt_at: string | null;
  delivered_at: string | null;
  created_at: string;
  action: string | null;
};

export type Delivery = Omit<DeliveryRow, "action"> & { event_type: EventType | null };

const toDelivery = ({ action, ...row }: DeliveryRow): Delivery => ({ ...row, event_id: Number(row.event_id), event_type: action === null ? null : typeOfAction(action) });

const DELIVERY_SELECT = "SELECT d.*, e.action FROM webhook_deliveries d LEFT JOIN events e ON e.id = d.event_id";
const NEWEST_FIRST = keyset("d.created_at", "d.id", "DESC");

/** A webhook's deliveries, newest first, with `status` only those in it. */
export async function listDeliveries(
  config: Config,
  caller: Caller,
  id: string,
  page: { status?: DeliveryStatus; limit: number; cursor?: string }
): Promise<{ webhook_id: string; deliveries: Delivery[]; next_cursor: string | null }> {
  const row = await authorizeWebhook(config, caller, "list_webhooks", id);
  const clauses = ["d.webhook_id = ?"];
  const values: Value[] = [row.id];
  if (page.status) {
    clauses.push("d.status = ?");
    values.push(page.status);
  }
  if (page.cursor) {
    const [createdAt, deliveryID] = decodeCursor(page.cursor);
    clauses.push(NEWEST_FIRST.after);
    values.push(createdAt, createdAt, deliveryID);
  }
  const rows = await config.store.query<DeliveryRow>(`${DELIVERY_SELECT} WHERE ${clauses.join(" AND ")} ORDER BY ${NEWEST_FIRST.by} LIMIT ?`, [...values, page.limit + 1]);
  const { page: listed, next_cursor } = pageOf(rows, page.limit, (delivery) => [delivery.created_at, delivery.id]);
  return { webhook_id: row.id, deliveries: listed.map(toDelivery), next_cursor };
}

/**
 * Queues a delivered or dead delivery's event to send again, as a new delivery whose replay_of names it. The send
 * checks again that the webhook's creator may see the event.
 */
export async function replayDelivery(config: Config, caller: Caller, id: string, deliveryID: string): Promise<Delivery> {
  const row = await authorizeWebhook(config, caller, "webhooks", id);
  const original = await config.store.first<DeliveryRow>(`${DELIVERY_SELECT} WHERE d.id = ? AND d.webhook_id = ?`, [deliveryID, row.id]);
  if (!original) throw notFound("delivery");
  if (original.status === "pending" || original.status === "failed") {
    throw conflict("This delivery is still being sent; replay it once it is delivered or dead");
  }
  const replay: DeliveryRow = {
    ...original,
    id: randomID("whd"),
    replay_of: original.id,
    attempt: 0,
    status: "pending",
    response_status: null,
    error: null,
    next_attempt_at: new Date().toISOString(),
    delivered_at: null,
    created_at: new Date().toISOString()
  };
  await config.store.batch([
    statement("INSERT INTO webhook_deliveries (id, webhook_id, event_id, replay_of, status, next_attempt_at, created_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)", [
      replay.id,
      row.id,
      original.event_id,
      original.id,
      replay.next_attempt_at,
      replay.created_at
    ]),
    eventStatement(
      caller,
      "webhook.replay",
      null,
      { webhook_id: row.id, organization_id: row.organization_id, project_id: row.project_id, delivery_id: original.id, replay_id: replay.id, event_id: Number(original.event_id) },
      replay.created_at
    )
  ]);
  return toDelivery(replay);
}
