import { buildCaller, type Caller } from "../auth";
import type { Config } from "../config";
import { hmacHex, randomID } from "../crypto_helpers";
import { eventsByID, webhookEvents, type FeedEvent } from "../feed";
import { getPrincipal } from "../identity";
import type { Job } from "../jobs";
import { insertRows, marks, queryIn, statement, type Value } from "../store/store";
import { checkEndpoint, fetchChecked, type Endpoint } from "../network";
import { eventTypesOf, LIVE_WEBHOOK, newestEvent, webhookSecret, webhooksEnabled, type DeliveryStatus, type WebhookRow } from "./webhooks";

const BUDGET_MS = 40_000;
/** The part of the budget queuing may take, so sending always gets the rest. */
const QUEUE_MS = 10_000;
const WEBHOOKS_PER_RUN = 100;
const EVENTS_PER_WEBHOOK = 200;
export const SENDS_PER_RUN = 50;
const PARALLEL_SENDS = 5;
const SEND_TIMEOUT_MS = 10_000;
/** How long a send in progress holds its delivery before another run may take it. */
const CLAIM_MS = 2 * 60_000;
/** Minutes before each retry; a delivery whose last retry fails is dead. */
export const RETRY_MINUTES = [1, 5, 30, 120, 600];
export const KEEP_DAYS = 30;
const PRUNED_PER_RUN = 500;
const MAX_ERROR = 200;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export const HIDDEN = "the webhook's creator can no longer see this event";

/**
 * Whom a webhook's events are checked as: its creator, while they could still use a key, so a creator who is
 * disabled, or an agent whose sponsor is, gets nothing.
 */
async function creatorOf(config: Config, principalID: string): Promise<Caller | null> {
  const principal = await getPrincipal(config.store, principalID);
  if (!principal || principal.disabled_at) return null;
  const sponsor = principal.kind === "agent" && principal.sponsor_id ? await getPrincipal(config.store, principal.sponsor_id) : null;
  if (principal.kind === "agent" && (!sponsor || sponsor.disabled_at)) return null;
  return buildCaller(config, principal, principal, "read", "rest", principal.organization_id, null, false, sponsor);
}

type Creators = (principalID: string) => Promise<Caller | null>;

/** For each webhook behind the log, the events after its cursor its creator may see, as pending deliveries. */
async function queueDeliveries(config: Config, creators: Creators, now: Date, deadline: number): Promise<{ webhooks: number; queued: number }> {
  const { store } = config;
  const top = await newestEvent(config);
  const behind = await store.query<WebhookRow>(`SELECT w.* FROM webhooks w WHERE w.active = 1 AND ${LIVE_WEBHOOK} AND w.cursor < ? ORDER BY w.cursor LIMIT ?`, [
    top,
    WEBHOOKS_PER_RUN
  ]);
  const at = now.toISOString();
  let webhooks = 0;
  let queued = 0;
  for (const webhook of behind) {
    if (Date.now() >= deadline) break;
    const creator = await creators(webhook.created_by);
    const filter = { organizationID: webhook.organization_id, projectID: webhook.project_id, types: eventTypesOf(webhook) };
    const { events, last } = creator ? await webhookEvents(config, creator, filter, Number(webhook.cursor), top, EVENTS_PER_WEBHOOK) : { events: [], last: top };
    const rows = events.map((event): Value[] => [randomID("whd"), webhook.id, event.id, "pending", at, at]);
    const results = await store.batch([
      ...insertRows("webhook_deliveries", ["id", "webhook_id", "event_id", "status", "next_attempt_at", "created_at"], rows, " ON CONFLICT DO NOTHING"),
      statement("UPDATE webhooks SET cursor = ? WHERE id = ? AND cursor < ?", [last, webhook.id, last])
    ]);
    queued += results.slice(0, -1).reduce((sum, result) => sum + result.changes, 0);
    webhooks++;
  }
  return { webhooks, queued };
}

type DueRow = { id: string; webhook_id: string; event_id: number; attempt: number; next_attempt_at: string };

/** How an attempt ended: the endpoint's status, if it answered, and why it failed, when that is more than its status. */
type Sent = { status: number | null; error: string | null };

const delivered = (sent: Sent) => sent.status !== null && sent.status >= 200 && sent.status < 300;

const USER_AGENT = "String-Artifacts-Webhooks/1";

/**
 * The request a delivery makes, to one of the endpoint's checked `addresses`; nothing of the answer is read past its
 * status, and a redirect is a failure. It may go on to the next address, as a retry would: a delivery comes at least
 * once, with an id the endpoint drops a repeat by.
 */
async function send(config: Config, webhook: WebhookRow, addresses: string[], secret: string, deliveryID: string, event: FeedEvent): Promise<Sent> {
  const body = JSON.stringify({ id: event.id, type: event.type, at: event.at, data: event });
  const timestamp = Math.floor(Date.now() / 1000);
  try {
    const init: RequestInit = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        "x-artifacts-event": event.type,
        "x-artifacts-delivery": deliveryID,
        "x-artifacts-signature": `t=${timestamp},v1=${await hmacHex(secret, `${timestamp}.${body}`)}`
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
    };
    const response = await fetchChecked(config.network, webhook.url, addresses, init, { repeatable: true });
    await response.body?.cancel().catch(() => {});
    return { status: response.status, error: response.status >= 300 && response.status < 400 ? "redirects are not followed" : null };
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name;
    const reason = name === "TimeoutError" || name === "AbortError" ? `no answer within ${SEND_TIMEOUT_MS / 1000} seconds` : `could not connect: ${error instanceof Error ? error.message : String(error)}`;
    return { status: null, error: reason.slice(0, MAX_ERROR) };
  }
}

type Tally = Record<"delivered" | "failed" | "dead", number>;

/**
 * How one run sends to one webhook: the secret, and where its endpoint may be sent to now or why not, looked up once
 * before its first send.
 */
type Sender = { webhook: WebhookRow; secret: string; target(): Promise<Endpoint> };

/**
 * Claims a due delivery, sends it unless its event is one the creator can no longer see or the endpoint is refused,
 * and records how it went. Null when another run claimed it first; `endpoint` is whether the endpoint failed.
 */
async function attempt(config: Config, sender: Sender, delivery: DueRow, event: FeedEvent | null, now: Date): Promise<{ status: Exclude<DeliveryStatus, "pending">; endpoint: boolean } | null> {
  const { store } = config;
  const number = delivery.attempt + 1;
  const claim = new Date(now.getTime() + CLAIM_MS).toISOString();
  const claimed = await store.run(
    "UPDATE webhook_deliveries SET attempt = ?, next_attempt_at = ? WHERE id = ? AND status IN ('pending', 'failed') AND attempt = ? AND next_attempt_at = ?",
    [number, claim, delivery.id, delivery.attempt, delivery.next_attempt_at]
  );
  if (claimed.changes === 0) return null;
  const record = (status: Exclude<DeliveryStatus, "pending">, sent: Sent, retryAt: string | null) =>
    store.run(
      "UPDATE webhook_deliveries SET status = ?, response_status = ?, error = ?, next_attempt_at = ?, delivered_at = ? WHERE id = ? AND attempt = ? AND next_attempt_at = ?",
      [status, sent.status, sent.error, retryAt, status === "delivered" ? now.toISOString() : null, delivery.id, number, claim]
    );
  if (!event) {
    await record("dead", { status: null, error: HIDDEN }, null);
    return { status: "dead", endpoint: false };
  }
  const target = await sender.target();
  const sent = target.refusal !== null ? { status: null, error: target.refusal } : await send(config, sender.webhook, target.addresses, sender.secret, delivery.id, event);
  if (delivered(sent)) {
    await record("delivered", sent, null);
    return { status: "delivered", endpoint: false };
  }
  const retries = number <= RETRY_MINUTES.length;
  await record(retries ? "failed" : "dead", sent, retries ? new Date(now.getTime() + RETRY_MINUTES[number - 1] * MINUTE_MS).toISOString() : null);
  return { status: retries ? "failed" : "dead", endpoint: true };
}

/**
 * One webhook's due deliveries in order, so a slow endpoint holds up only its own: after one fails, the rest wait
 * for the next run.
 */
async function sendInOrder(config: Config, creators: Creators, webhook: WebhookRow, due: DueRow[], now: Date, deadline: number, tally: Tally): Promise<void> {
  const creator = await creators(webhook.created_by);
  const [events, secret] = await Promise.all([
    creator ? eventsByID(config, creator, due.map((delivery) => Number(delivery.event_id))) : new Map<number, FeedEvent>(),
    webhookSecret(config, webhook.id, webhook.secret_salt)
  ]);
  let target: Promise<Endpoint> | undefined;
  const sender: Sender = { webhook, secret, target: () => (target ??= checkEndpoint(config.network, webhook.url)) };
  for (const delivery of due) {
    if (Date.now() >= deadline) return;
    const outcome = await attempt(config, sender, delivery, events.get(Number(delivery.event_id)) ?? null, now);
    if (!outcome) continue;
    tally[outcome.status]++;
    if (outcome.endpoint) return;
  }
}

/** Of each webhook's due deliveries, the oldest this many are taken in a run, so one with a backlog leaves room for the rest. */
const SENDS_PER_WEBHOOK = 10;

/** Up to SENDS_PER_RUN due deliveries of active webhooks, sharing slots before age, PARALLEL_SENDS webhooks at a time. */
async function sendDue(config: Config, creators: Creators, now: Date, deadline: number): Promise<Tally & { due: number }> {
  const { store } = config;
  const due = await store.query<DueRow>(
    `SELECT id, webhook_id, event_id, attempt, next_attempt_at FROM (
       SELECT d.id, d.webhook_id, d.event_id, d.attempt, d.next_attempt_at,
         ROW_NUMBER() OVER (PARTITION BY d.webhook_id ORDER BY d.next_attempt_at, d.event_id) AS place
       FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id
       WHERE d.status IN ('pending', 'failed') AND d.next_attempt_at <= ? AND w.active = 1 AND ${LIVE_WEBHOOK}) due
     WHERE place <= ? ORDER BY place, next_attempt_at, event_id LIMIT ?`,
    [now.toISOString(), SENDS_PER_WEBHOOK, SENDS_PER_RUN]
  );
  const tally: Tally = { delivered: 0, failed: 0, dead: 0 };
  const byWebhook = new Map<string, DueRow[]>();
  for (const delivery of due) {
    const queued = byWebhook.get(delivery.webhook_id);
    if (queued) queued.push(delivery);
    else byWebhook.set(delivery.webhook_id, [delivery]);
  }
  const rows = await queryIn<WebhookRow>(store, [...byWebhook.keys()], (slice) => statement(`SELECT * FROM webhooks WHERE id IN (${marks(slice)})`, slice));
  const webhooks = new Map(rows.map((webhook) => [webhook.id, webhook]));
  const queue = [...byWebhook.keys()].flatMap((id) => webhooks.get(id) ?? []);
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL_SENDS, queue.length) }, async () => {
      for (let webhook = queue.shift(); webhook; webhook = queue.shift()) {
        await sendInOrder(config, creators, webhook, byWebhook.get(webhook.id) ?? [], now, deadline, tally);
      }
    })
  );
  return { due: due.length, ...tally };
}

/** Deliveries go KEEP_DAYS after they were queued, PRUNED_PER_RUN a run. */
async function prune(config: Config, now: Date): Promise<number> {
  const before = new Date(now.getTime() - KEEP_DAYS * DAY_MS).toISOString();
  const { changes } = await config.store.run("DELETE FROM webhook_deliveries WHERE id IN (SELECT id FROM webhook_deliveries WHERE created_at < ? LIMIT ?)", [
    before,
    PRUNED_PER_RUN
  ]);
  return changes;
}

/** Queues what happened for each webhook, sends what is due, and prunes old deliveries. */
export async function deliverWebhooks(config: Config, now: Date, deadline: number): Promise<Record<string, unknown>> {
  if (!(await webhooksEnabled(config))) return { skipped: "migration 0016_webhooks.sql is not applied" };
  const callers = new Map<string, Promise<Caller | null>>();
  const creators: Creators = (id) => {
    let caller = callers.get(id);
    if (!caller) callers.set(id, (caller = creatorOf(config, id)));
    return caller;
  };
  const queued = await queueDeliveries(config, creators, now, Math.min(deadline, Date.now() + QUEUE_MS));
  const sent = await sendDue(config, creators, now, deadline);
  return { ...queued, ...sent, pruned: await prune(config, now) };
}

export const DELIVER_WEBHOOKS: Job = { name: "webhooks", budgetMs: BUDGET_MS, run: deliverWebhooks };
