import { keyLimited, permits, READ_ONLY, refuse } from "./access";
import { artifactResource, artifactURL, getLiveArtifact, liveArtifact, opensNow } from "./artifacts";
import { parseDetail } from "./audit";
import { actsForItself, OWNER_OVERRIDE, personCaller, type Caller } from "./auth";
import { TEAM, type Config } from "./config";
import { randomID } from "./crypto_helpers";
import { badRequest, forbidden, notEnabled, oneOf } from "./errors";
import { eventStatement } from "./events";
import { actionsOf, distinct, eventsByID, plain, quoted, typeOfAction } from "./feed";
import { clip, escapeHTML, utcStamp } from "./html";
import { displayName, principalsByID } from "./identity";
import type { Job } from "./jobs";
import { MailError } from "./mail";
import { getLiveProjects, projectResource, summarizeProject } from "./projects";
import { awaitingDecisionBy, decidersOf } from "./review_requests";
import { reviewURL } from "./reviews";
import { mrkdwn, retryable, slackMemberOf } from "./slack";
import { insertRows, marks, queryIn, statement, type Value } from "./store/store";
import { KEEP_DAYS, RETRY_MINUTES } from "./webhooks/deliver";
import { newestEvent } from "./webhooks/webhooks";

/**
 * What a person hears about: a page or folder shared with them, a comment on their page or a reply in their thread,
 * a mention, a change waiting for their review, and a share about to expire, their page's link or their own access.
 */
export const NOTIFICATION_KINDS = ["shared", "comment", "mention", "review", "expiring"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
const CHANNELS = ["slack", "email", "off"] as const;
type Channel = (typeof CHANNELS)[number];
type Reach = Exclude<Channel, "off">;
/** A person's setting for a kind; default is Slack where they are in the workspace, else email. */
export const NOTIFICATION_SETTINGS = ["default", ...CHANNELS] as const;
export type NotificationSetting = (typeof NOTIFICATION_SETTINGS)[number];

export const NOTIFICATIONS_NOT_ENABLED = "Notifications are not enabled yet: this server's database is waiting for migration 0024_notifications.sql";

/** The log's actions a notification is made from; the rest of what happens reaches people through the feed and webhooks. */
const NOTIFIED = actionsOf(["grant.created", "comment.created", "comment.replied", "review.requested"]);

const BUDGET_MS = 30_000;
/** The part of the budget reading the log may take, so sending always gets the rest. */
const QUEUE_MS = 10_000;
const EVENTS_PER_RUN = 200;
/** How much of the log one run reads at most, so a job far behind catches up a stretch at a time. */
const SPAN = 10_000;
const SENDS_PER_RUN = 25;
/** How many sends a run makes at once, each a different notification. */
const SENDING_AT_ONCE = 5;
const EXPIRING_PER_RUN = 100;
/** How long a send in progress holds its notification before another run may take it. */
const CLAIM_MS = 2 * 60_000;
/** How long before a share expires its people hear of it; one made to last no longer than this is not worth a warning. */
const NOTICE_MS = 2 * 86_400_000;
const PRUNED_PER_RUN = 500;
const EXCERPT = 280;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export function notificationsEnabled(config: Config): Promise<boolean> {
  return config.store.hasTable("notifications");
}

async function assertNotificationsEnabled(config: Config): Promise<void> {
  if (!(await notificationsEnabled(config))) throw notEnabled(NOTIFICATIONS_NOT_ENABLED);
}

/** The ways this server reaches people: Slack once it runs a Slack app, email once it sends mail. */
export function channelsOf(config: Config): Reach[] {
  return [...(config.slack ? (["slack"] as const) : []), ...(config.mailer ? (["email"] as const) : [])];
}

export type NotificationSettings = { channels: Reach[]; settings: Record<NotificationKind, NotificationSetting> };

/** Notifications go to people, whose settings are their own: not an agent's or a service's, nor a service's acting for them, nor a key's kept to some projects. */
async function assertPerson(config: Config, caller: Caller): Promise<void> {
  if (caller.principal.kind !== "user") throw badRequest("Notifications go to people, and this key acts as an agent or a service");
  if (!actsForItself(caller)) throw forbidden("A service acting for someone cannot read or change their notification settings");
  if (keyLimited(caller)) {
    await refuse(config, caller, "notification.settings", forbidden("A key limited to projects or artifacts cannot read or change notification settings, which lie outside them"));
  }
}

async function settingsOf(config: Config, principalID: string): Promise<NotificationSettings> {
  const rows = await config.store.query<{ kind: NotificationKind; channel: Channel }>("SELECT kind, channel FROM notification_settings WHERE principal_id = ?", [principalID]);
  const chosen = new Map(rows.map((row) => [row.kind, row.channel]));
  return {
    channels: channelsOf(config),
    settings: Object.fromEntries(NOTIFICATION_KINDS.map((kind) => [kind, chosen.get(kind) ?? "default"])) as Record<NotificationKind, NotificationSetting>
  };
}

export async function getNotificationSettings(config: Config, caller: Caller): Promise<NotificationSettings> {
  await assertNotificationsEnabled(config);
  await assertPerson(config, caller);
  return settingsOf(config, caller.principal.id);
}

export type SettingsPatch = Partial<Record<NotificationKind, NotificationSetting>>;

export function parseNotificationSettings(value: unknown): SettingsPatch {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw badRequest(`settings must be an object whose keys are ${NOTIFICATION_KINDS.join(", ")}, each ${NOTIFICATION_SETTINGS.join(", ")}`);
  }
  const patch: SettingsPatch = {};
  for (const [kind, setting] of Object.entries(value)) patch[oneOf(NOTIFICATION_KINDS, kind, "settings")] = oneOf(NOTIFICATION_SETTINGS, setting, `settings.${kind}`);
  return patch;
}

/** Sets how the caller hears about each kind it names; default goes back to Slack, else email. Each change is an event. */
export async function updateNotificationSettings(config: Config, caller: Caller, patch: SettingsPatch): Promise<NotificationSettings> {
  await assertNotificationsEnabled(config);
  await assertPerson(config, caller);
  if (caller.scope === "read") throw forbidden(READ_ONLY);
  const entries = Object.entries(patch) as [NotificationKind, NotificationSetting][];
  for (const [, setting] of entries) {
    if (setting === "slack" && !config.slack) throw badRequest("This server runs no Slack app, so nothing reaches you in Slack");
    if (setting === "email" && !config.mailer) throw badRequest("This server sends no email");
  }
  if (entries.length > 0) {
    const now = new Date().toISOString();
    const id = caller.principal.id;
    await config.store.batch([
      ...entries.map(([kind, setting]) =>
        setting === "default"
          ? statement("DELETE FROM notification_settings WHERE principal_id = ? AND kind = ?", [id, kind])
          : statement(
              "INSERT INTO notification_settings (principal_id, kind, channel, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (principal_id, kind) DO UPDATE SET channel = excluded.channel, updated_at = excluded.updated_at",
              [id, kind, setting, now]
            )
      ),
      eventStatement(caller, "notification.settings", null, { settings: patch }, now)
    ]);
  }
  return settingsOf(config, caller.principal.id);
}

/** One notification as the job makes it: for whom, what kind, and the subject that keeps it to one per person. */
type Queued = { principal: string; kind: NotificationKind; subject: string; eventID: number | null; artifactID: string | null; detail: Record<string, unknown> };

type LogRow = { id: number; action: string; artifact_id: string | null; actor_id: string; target_principal_id: string | null; detail: string };

/** Each principal's person: a live person themselves, and a live agent the live person who made it. */
async function peopleOf(config: Config, ids: string[]): Promise<Map<string, string>> {
  const principals = await principalsByID(config.store, ids);
  const sponsors = await principalsByID(config.store, distinct([...principals.values()].map((principal) => (principal.kind === "agent" ? principal.sponsor_id : null))));
  const people = new Map<string, string>();
  for (const principal of principals.values()) {
    const person = principal.kind === "user" ? principal : principal.kind === "agent" && principal.sponsor_id ? sponsors.get(principal.sponsor_id) : undefined;
    if (person?.kind === "user" && !person.disabled_at && !principal.disabled_at) people.set(principal.id, person.id);
  }
  return people;
}

/**
 * Whom each event tells: a share the person it was shared with, unless it only changed a role they held, and one an
 * owner made as an override the page's owner too; a comment
 * its page's owner, and a reply its thread's author too; a mention whom it names; a review request the people who may
 * decide it. An agent's page and thread tell the person who made the agent. Nobody hears of what they did
 * themselves, and only people hear anything.
 */
async function recipientsOf(config: Config, rows: LogRow[]): Promise<Queued[]> {
  const events = rows.map((row) => ({ row, type: typeOfAction(row.action), detail: parseDetail(row.detail) }));
  const comments = events.filter((event) => event.type === "comment.created" || event.type === "comment.replied");
  const overrides = events.filter((event) => event.type === "grant.created" && event.detail.override === OWNER_OVERRIDE);
  const threadIDs = distinct(comments.map((event) => (event.type === "comment.replied" ? (event.detail.thread_id as string) : null)));
  const [owners, threads] = await Promise.all([
    queryIn<{ id: string; owner_id: string }>(config.store, distinct([...comments, ...overrides].map((event) => event.row.artifact_id)), (slice) =>
      statement(`SELECT id, owner_id FROM artifacts WHERE id IN (${marks(slice)})`, slice)
    ),
    queryIn<{ id: string; author_id: string }>(config.store, threadIDs, (slice) => statement(`SELECT id, author_id FROM comments WHERE id IN (${marks(slice)})`, slice))
  ]);
  const ownerOf = new Map(owners.map((row) => [row.id, row.owner_id]));
  const authorOf = new Map(threads.map((row) => [row.id, row.author_id]));
  const mentionsOf = (detail: Record<string, unknown>) => (Array.isArray(detail.mentions) ? distinct(detail.mentions.map(String)) : []);
  const named = distinct([
    ...events.map((event) => event.row.target_principal_id),
    ...comments.flatMap((event) => [ownerOf.get(event.row.artifact_id ?? ""), authorOf.get(String(event.detail.thread_id ?? "")), ...mentionsOf(event.detail)]),
    ...overrides.map((event) => ownerOf.get(event.row.artifact_id ?? ""))
  ]);
  const reviews = events.filter((event) => event.type === "review.requested");
  const [people, deciders] = await Promise.all([peopleOf(config, named), Promise.all(reviews.map((event) => decidersOf(config, String(event.detail.review_id ?? ""))))]);
  const decidersFor = new Map(reviews.map((event, index) => [event.row.id, deciders[index]]));
  const person = (id: string | null | undefined) => (id ? (people.get(id) ?? null) : null);

  const queued: Queued[] = [];
  const told = new Set<string>();
  for (const { row, type, detail } of events) {
    const tell = (principal: string | null, kind: NotificationKind, about: Record<string, unknown>) => {
      if (!principal || principal === row.actor_id || told.has(`${principal} ${row.id}`)) return;
      told.add(`${principal} ${row.id}`);
      queued.push({ principal, kind, subject: `event:${row.id}`, eventID: row.id, artifactID: row.artifact_id, detail: about });
    };
    if (type === "review.requested") {
      for (const reviewer of decidersFor.get(row.id) ?? []) tell(reviewer.principal.id, "review", { review_id: detail.review_id });
      continue;
    }
    if (type === "grant.created") {
      const grantee = row.target_principal_id;
      // WHY: an owner's override reaches a page its owner never shared, so its owner hears of each, whoever got what.
      if (detail.override === OWNER_OVERRIDE) {
        const about = { resource_type: detail.resource_type, resource_id: detail.resource_id, role: detail.role, override: OWNER_OVERRIDE, principal_id: grantee };
        tell(person(ownerOf.get(row.artifact_id ?? "")), "shared", grantee === row.actor_id ? { ...about, themselves: true } : about);
      }
      // WHY: a person is their own person, so this keeps a share made to an agent from reaching whoever made it.
      if (detail.replaces || !grantee || people.get(grantee) !== grantee || (detail.resource_type !== "artifact" && detail.resource_type !== "project")) continue;
      tell(grantee, "shared", { resource_type: detail.resource_type, resource_id: detail.resource_id, role: detail.role });
      continue;
    }
    const about = { comment_id: detail.comment_id, ...(detail.thread_id ? { thread_id: detail.thread_id } : {}) };
    // A mention says more than a comment does, so whoever a comment names hears of the mention.
    for (const mentioned of mentionsOf(detail)) tell(person(mentioned), "mention", about);
    if (type === "comment.replied") tell(person(authorOf.get(String(detail.thread_id))), "comment", about);
    tell(person(ownerOf.get(row.artifact_id ?? "")), "comment", about);
  }
  return queued;
}

const COLUMNS = ["id", "principal_id", "kind", "subject", "event_id", "artifact_id", "detail", "status", "reason", "next_attempt_at", "created_at"] as const;

/** A notification's row: pending, or recorded as skipped for `skipped`, so it is read once. */
const rowOf = (entry: Queued, at: string, skipped: string | null = null): Value[] => [
  randomID("ntf"),
  entry.principal,
  entry.kind,
  entry.subject,
  entry.eventID,
  entry.artifactID,
  JSON.stringify(entry.detail),
  skipped === null ? "pending" : "skipped",
  skipped,
  at,
  at
];

/** Reads the log past the job's cursor, a stretch a run, and queues what it tells whom, then moves the cursor on in the same batch. */
async function queueFromEvents(config: Config, now: Date, deadline: number): Promise<number> {
  const { store } = config;
  const [cursor, newest] = await Promise.all([store.first<{ event_id: number }>("SELECT event_id FROM notification_cursor WHERE id = 1"), newestEvent(config)]);
  const at = now.toISOString();
  let after = Number(cursor?.event_id ?? 0);
  let queued = 0;
  while (after < newest && Date.now() < deadline) {
    const upTo = Math.min(newest, after + SPAN);
    const rows = await store.query<LogRow>(
      `SELECT e.id, e.action, e.artifact_id, COALESCE(e.on_behalf_of, e.actor_id) AS actor_id, e.target_principal_id, e.detail FROM events e
       WHERE e.action IN (${marks(NOTIFIED)}) AND e.id > ? AND e.id <= ? ORDER BY e.id LIMIT ?`,
      [...NOTIFIED, after, upTo, EVENTS_PER_RUN]
    );
    const last = rows.length === EVENTS_PER_RUN ? rows[rows.length - 1].id : upTo;
    const entries = await recipientsOf(config, rows);
    const results = await store.batch([
      ...insertRows("notifications", COLUMNS, entries.map((entry) => rowOf(entry, at)), " ON CONFLICT DO NOTHING"),
      statement("UPDATE notification_cursor SET event_id = ? WHERE id = 1 AND event_id < ?", [last, last])
    ]);
    queued += results.slice(0, -1).reduce((sum, result) => sum + result.changes, 0);
    after = last;
  }
  return queued;
}

/**
 * Queues a notice for each share about to expire: a page's live link to the page's owner, and a role on a page or a
 * folder to the person who holds it. A share made to last no longer than the notice is recorded as skipped, so it
 * is read once.
 */
async function queueExpiring(config: Config, now: Date): Promise<number> {
  const { store } = config;
  const at = now.toISOString();
  const soon = new Date(now.getTime() + NOTICE_MS).toISOString();
  const [links, grants] = await Promise.all([
    store.query<{ id: string; artifact_id: string; owner_id: string; expires_at: string; created_at: string }>(
      `SELECT l.id, l.artifact_id, a.owner_id, l.expires_at, l.created_at FROM share_links l JOIN artifacts a ON a.id = l.artifact_id
       WHERE l.revoked_at IS NULL AND l.expires_at > ? AND l.expires_at <= ? AND a.deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.subject = 'link:' || l.id || ':' || l.expires_at)
       ORDER BY l.expires_at LIMIT ?`,
      [at, soon, EXPIRING_PER_RUN]
    ),
    store.query<{ id: string; principal_id: string; resource_type: string; resource_id: string; expires_at: string; created_at: string }>(
      `SELECT g.id, g.principal_id, g.resource_type, g.resource_id, g.expires_at, g.created_at FROM grants g JOIN principals p ON p.id = g.principal_id
       WHERE g.revoked_at IS NULL AND g.expires_at > ? AND g.expires_at <= ? AND p.kind = 'user' AND p.disabled_at IS NULL AND g.resource_type <> 'org'
         AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.subject = 'grant:' || g.id || ':' || g.expires_at)
       ORDER BY g.expires_at LIMIT ?`,
      [at, soon, EXPIRING_PER_RUN]
    )
  ]);
  const people = await peopleOf(config, distinct(links.map((link) => link.owner_id)));
  const brief = (made: string, expires: string) => Date.parse(expires) - Date.parse(made) <= NOTICE_MS;
  const notices: { entry: Queued; skip: boolean }[] = [
    ...links.map((link) => ({
      entry: {
        principal: people.get(link.owner_id) ?? link.owner_id,
        kind: "expiring" as const,
        subject: `link:${link.id}:${link.expires_at}`,
        eventID: null,
        artifactID: link.artifact_id,
        detail: { link_id: link.id, expires_at: link.expires_at }
      },
      skip: !people.has(link.owner_id) || brief(link.created_at, link.expires_at)
    })),
    ...grants.map((grant) => ({
      entry: {
        principal: grant.principal_id,
        kind: "expiring" as const,
        subject: `grant:${grant.id}:${grant.expires_at}`,
        eventID: null,
        artifactID: grant.resource_type === "artifact" ? grant.resource_id : null,
        detail: { grant_id: grant.id, resource_type: grant.resource_type, resource_id: grant.resource_id, expires_at: grant.expires_at }
      },
      skip: brief(grant.created_at, grant.expires_at)
    }))
  ];
  const inserts = insertRows("notifications", COLUMNS, notices.filter((notice) => !notice.skip).map((notice) => rowOf(notice.entry, at)), " ON CONFLICT DO NOTHING");
  const skipped = insertRows("notifications", COLUMNS, notices.filter((notice) => notice.skip).map((notice) => rowOf(notice.entry, at, "nobody to warn")), " ON CONFLICT DO NOTHING");
  // WHY: D1 refuses an empty batch, and in most minutes no share newly comes due.
  if (inserts.length + skipped.length === 0) return 0;
  const results = await store.batch([...inserts, ...skipped]);
  return results.slice(0, inserts.length).reduce((sum, result) => sum + result.changes, 0);
}

type NotificationRow = {
  id: string;
  principal_id: string;
  kind: NotificationKind;
  event_id: number | null;
  artifact_id: string | null;
  detail: string;
  status: "pending" | "sending";
  attempts: number;
  next_attempt_at: string;
  /** Its person's setting for its kind, null for the default. */
  setting: Channel | null;
};

/** What a notification says: `before`, the title it is about, `after`, and a comment's words when it is about one. */
type Message = { before: string; title: string; after: string; excerpt: string | null; url: string };

const lineOf = (message: Message) => `${message.before}${quoted(message.title)}${message.after}`;

// WHY: titles and names are anyone's text, and a notification line must stay one line in a subject and a Slack message.
const oneLine = (text: string) => plain(text).trim();

const excerptOf = (body: string) => clip(body.replace(/\s+/g, " ").trim(), EXCERPT);

/** A share about to expire, as its person may see it now: the same link or role still live with the same expiry. */
async function expiringMessage(config: Config, recipient: Caller, detail: Record<string, unknown>, now: string): Promise<Message | null> {
  const expires = String(detail.expires_at ?? "");
  if (expires <= now) return null;
  if (typeof detail.link_id === "string") {
    const link = await config.store.first<{ artifact_id: string; expires_at: string | null }>("SELECT artifact_id, expires_at FROM share_links WHERE id = ? AND revoked_at IS NULL", [detail.link_id]);
    const artifact = link?.expires_at === expires ? await liveArtifact(config, link.artifact_id) : null;
    if (!artifact || !(await permits(config, recipient, artifactResource(artifact), "list_links"))) return null;
    return { before: "The share link of ", title: oneLine(artifact.title), after: ` expires ${utcStamp(expires)}`, excerpt: null, url: artifactURL(config, artifact.id) };
  }
  const grant = await config.store.first<{ expires_at: string | null }>("SELECT expires_at FROM grants WHERE id = ? AND revoked_at IS NULL", [String(detail.grant_id ?? "")]);
  if (grant?.expires_at !== expires) return null;
  const shared = await sharedThing(config, recipient, detail);
  return shared && { before: shared.folder ? "Your access to the folder " : "Your access to ", title: shared.title, after: ` ends ${utcStamp(expires)}`, excerpt: null, url: shared.url };
}

/** The page or folder a share is about, while `recipient` opens it. */
async function sharedThing(config: Config, recipient: Caller, detail: Record<string, unknown>): Promise<{ title: string; url: string; folder: boolean } | null> {
  const id = String(detail.resource_id ?? "");
  if (detail.resource_type === "project") {
    const [project] = await getLiveProjects(config, [id]);
    if (!project || !(await permits(config, recipient, projectResource(project), "read"))) return null;
    const summary = summarizeProject(config, project);
    return { title: oneLine(summary.path), url: summary.url, folder: true };
  }
  const artifact = await getLiveArtifact(config, id);
  if (!artifact || !(await opensNow(config, recipient, artifact))) return null;
  return { title: oneLine(artifact.title), url: artifactURL(config, artifact.id), folder: false };
}

/**
 * What a notification says to its recipient now, as the events feed would show them what happened, and only if it
 * would: a role lost, a thread made internal to an organization they are not in, a page deleted or a comment taken
 * back since leaves nothing to say, and null.
 */
async function messageFor(config: Config, recipient: Caller, row: NotificationRow, now: string): Promise<Message | null> {
  const detail = parseDetail(row.detail);
  if (row.kind === "expiring") return expiringMessage(config, recipient, detail, now);
  // WHY: the review gate says who may decide a request, counting what an agent asked as its sponsor's own, which the
  // feed's read check would not.
  if (row.kind === "review") return reviewMessage(config, recipient, String(detail.review_id ?? ""));
  if (row.event_id === null) return null;
  const event = (await eventsByID(config, recipient, [row.event_id], true)).get(row.event_id);
  if (!event) return null;
  const actor = oneLine(event.actor.name);
  if (row.kind === "shared") {
    const shared = await sharedThing(config, recipient, detail);
    if (shared && detail.override === OWNER_OVERRIDE) {
      const id = String(detail.principal_id ?? "");
      const grantee = (await principalsByID(config.store, [id])).get(id);
      const whom = detail.themselves ? "themselves" : id === recipient.principal.id ? "you" : grantee ? oneLine(displayName(grantee.name, grantee.email, grantee.id)) : "someone";
      return { before: `${actor} used the owner override to share `, title: shared.title, after: ` with ${whom} as ${String(detail.role)}`, excerpt: null, url: shared.url };
    }
    return shared && { before: `${actor} shared ${shared.folder ? "the folder " : ""}`, title: shared.title, after: ` with you as ${String(detail.role)}`, excerpt: null, url: shared.url };
  }
  const artifact = row.artifact_id ? await getLiveArtifact(config, row.artifact_id) : null;
  const comment = artifact && (await opensNow(config, recipient, artifact)) ? await config.store.first<{ body: string }>("SELECT body FROM comments WHERE id = ? AND deleted_at IS NULL", [String(detail.comment_id ?? "")]) : null;
  if (!artifact || !comment) return null;
  const before = row.kind === "mention" ? `${actor} mentioned you on ` : event.type === "comment.replied" ? `${actor} replied on ` : `${actor} commented on `;
  return { before, title: oneLine(artifact.title), after: "", excerpt: excerptOf(comment.body), url: `${artifactURL(config, artifact.id)}#c-${encodeURIComponent(String(detail.comment_id))}` };
}

/** A review request while it still waits for `recipient` to decide it. */
async function reviewMessage(config: Config, recipient: Caller, reviewID: string): Promise<Message | null> {
  const request = await awaitingDecisionBy(config, recipient, reviewID);
  if (!request) return null;
  const change = request.change === "publish" ? `: publishing v${request.version}` : request.change === "visibility" ? `: making it ${request.visibility === "org" ? "visible to its team" : "public"}` : ": sharing it";
  return { before: `${oneLine(request.requester)} asks you to review `, title: oneLine(request.title), after: change, excerpt: null, url: reviewURL(config, reviewID) };
}

const settingsURL = (config: Config) => `${config.appOrigin}/settings`;

/** The Slack message of a notification: its line with the title linked, the comment quoted, and where to change what one hears. */
function slackMessage(config: Config, message: Message): Record<string, unknown> {
  const line = `${mrkdwn(message.before)}<${message.url}|${mrkdwn(message.title)}>${mrkdwn(message.after)}`;
  const quote = message.excerpt ? `\n>${mrkdwn(message.excerpt)}` : "";
  return {
    // WHY: Slack reads this as mrkdwn too, for the alert a person sees first.
    text: mrkdwn(lineOf(message)),
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: `${line}${quote}` } },
      { type: "context", elements: [{ type: "mrkdwn", text: `String Artifacts · <${settingsURL(config)}|Notification settings>` }] }
    ],
    unfurl_links: false,
    unfurl_media: false
  };
}

function mailOf(config: Config, message: Message): { subject: string; text: string; html: string } {
  const quote = message.excerpt ? `\n\n${message.excerpt}` : "";
  return {
    subject: lineOf(message),
    text: `${lineOf(message)}${quote}\n\n${message.url}\n\nChange what you hear about: ${settingsURL(config)}\n`,
    html: `<p>${escapeHTML(message.before)}<a href="${escapeHTML(message.url)}">“${escapeHTML(message.title)}”</a>${escapeHTML(message.after)}</p>${
      message.excerpt ? `<blockquote>${escapeHTML(message.excerpt)}</blockquote>` : ""
    }<p style="color:#5a6379;font-size:12px"><a href="${escapeHTML(settingsURL(config))}">Notification settings</a></p>`
  };
}

type Outcome = { status: "sent"; channel: Reach } | { status: "skipped" | "failed" | "retry"; reason: string };

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 200);

/** What a run looks up once a person, however many of their notifications it sends: who they are and their Slack member. */
type Lookups = { personOf(id: string): Promise<Caller | null>; memberOf(email: string): ReturnType<typeof slackMemberOf> };

function lookups(config: Config): Lookups {
  const people = new Map<string, Promise<Caller | null>>();
  const members = new Map<string, ReturnType<typeof slackMemberOf>>();
  const once = <T>(found: Map<string, T>, key: string, look: () => T): T => {
    if (!found.has(key)) found.set(key, look());
    return found.get(key)!;
  };
  return {
    personOf: (id) => once(people, id, () => personCaller(config, id)),
    memberOf: (email) => once(members, email, () => (config.slack ? slackMemberOf(config.slack, email) : Promise.resolve(null)))
  };
}

/**
 * Sends one notification as its person's setting for its kind says now: Slack where the workspace has them, else
 * email, unless they chose one of the two or turned it off; a choice of a way the server no longer has is the
 * default, as the settings page shows it. Slack reaches only full members of the workspace, and only people of the
 * organization it serves when it names one, as unfurls do. Email reaches only an address its owner showed is theirs
 * by signing in. A Slack that cannot reach them falls back to email.
 */
async function deliver(config: Config, row: NotificationRow, now: string, look: Lookups): Promise<Outcome> {
  const setting = (row.setting === "slack" && !config.slack) || (row.setting === "email" && !config.mailer) ? null : row.setting;
  if (setting === "off") return { status: "skipped", reason: "turned off" };
  const recipient = await look.personOf(row.principal_id);
  if (!recipient) return { status: "skipped", reason: "they are disabled" };
  const { principal } = recipient;
  const message = await messageFor(config, recipient, row, now);
  if (!message) return { status: "skipped", reason: "they can no longer see it" };
  // WHY: the app is installed in the team's workspace, so it messages only the team's members.
  const served = principal.organization_id === TEAM.id;
  if (setting !== "email" && config.slack && served && principal.email) {
    const member = await look.memberOf(principal.email);
    if (member && "error" in member && retryable(member.error)) return { status: "retry", reason: `Slack: ${member.error}` };
    if (member && "id" in member) {
      const posted = await config.slack.api.call("chat.postMessage", { channel: member.id, ...slackMessage(config, message) });
      if (posted.ok) return { status: "sent", channel: "slack" };
      if (retryable(posted.error)) return { status: "retry", reason: `Slack: ${posted.error}` };
    }
  }
  if (config.mailer && principal.email && principal.signed_in_at) {
    try {
      await config.mailer.send({ to: principal.email, ...mailOf(config, message), idempotencyKey: row.id });
      return { status: "sent", channel: "email" };
    } catch (error) {
      return { status: error instanceof MailError && error.permanent ? "failed" : "retry", reason: reasonOf(error) };
    }
  }
  return { status: "skipped", reason: "nothing reaches them" };
}

/** Takes a due notification for this run, so overlapping runs never send one twice at once. */
async function claim(config: Config, row: NotificationRow, now: Date): Promise<boolean> {
  const claimed = await config.store.run("UPDATE notifications SET status = 'sending', attempts = attempts + 1, next_attempt_at = ? WHERE id = ? AND status = ? AND next_attempt_at = ?", [
    new Date(now.getTime() + CLAIM_MS).toISOString(),
    row.id,
    row.status,
    row.next_attempt_at
  ]);
  return claimed.changes === 1;
}

/** Records a send's outcome, only while the claim it was made under still holds: a later run's claim counts another attempt. */
async function record(config: Config, row: NotificationRow, outcome: Outcome, now: Date): Promise<void> {
  const at = now.toISOString();
  const attempts = row.attempts + 1;
  if (outcome.status === "sent") {
    await config.store.run("UPDATE notifications SET status = 'sent', channel = ?, sent_at = ?, reason = NULL WHERE id = ? AND status = 'sending' AND attempts = ?", [outcome.channel, at, row.id, attempts]);
    return;
  }
  const retries = outcome.status === "retry" && attempts <= RETRY_MINUTES.length;
  const status = retries ? "pending" : outcome.status === "retry" ? "failed" : outcome.status;
  const next = retries ? new Date(now.getTime() + RETRY_MINUTES[attempts - 1] * MINUTE_MS).toISOString() : at;
  await config.store.run("UPDATE notifications SET status = ?, next_attempt_at = ?, reason = ? WHERE id = ? AND status = 'sending' AND attempts = ?", [status, next, outcome.reason, row.id, attempts]);
}

/** Claims, sends and records one notification; null when another run holds it. */
async function sendOne(config: Config, row: NotificationRow, now: Date, look: Lookups): Promise<Outcome | null> {
  if (!(await claim(config, row, now))) return null;
  let outcome: Outcome;
  try {
    outcome = await deliver(config, row, new Date().toISOString(), look);
  } catch (error) {
    outcome = { status: "retry", reason: reasonOf(error) };
  }
  await record(config, row, outcome, new Date());
  return outcome;
}

/** Sends what is due, a few a run, each once its claim holds, and a claim left by a run that stopped once it lapses. */
async function sendDue(config: Config, now: Date, deadline: number): Promise<Record<string, number>> {
  const at = now.toISOString();
  const due = await config.store.query<NotificationRow>(
    `SELECT n.id, n.principal_id, n.kind, n.event_id, n.artifact_id, n.detail, n.status, n.attempts, n.next_attempt_at, s.channel AS setting
     FROM notifications n LEFT JOIN notification_settings s ON s.principal_id = n.principal_id AND s.kind = n.kind
     WHERE n.status IN ('pending', 'sending') AND n.next_attempt_at <= ? ORDER BY n.next_attempt_at, n.id LIMIT ?`,
    [at, SENDS_PER_RUN]
  );
  const counts: Record<string, number> = { sent: 0, skipped: 0, retried: 0, failed: 0 };
  const look = lookups(config);
  for (let start = 0; start < due.length && Date.now() < deadline; start += SENDING_AT_ONCE) {
    for (const outcome of await Promise.all(due.slice(start, start + SENDING_AT_ONCE).map((row) => sendOne(config, row, now, look)))) {
      if (outcome) counts[outcome.status === "retry" ? "retried" : outcome.status]++;
    }
  }
  return counts;
}

/** Drops what settled 30 days ago. A settled notification's next_attempt_at is when it settled, which notifications_due indexes. */
async function prune(config: Config, now: Date): Promise<number> {
  const before = new Date(now.getTime() - KEEP_DAYS * DAY_MS).toISOString();
  const pruned = await config.store.run(
    "DELETE FROM notifications WHERE id IN (SELECT id FROM notifications WHERE status IN ('sent', 'skipped', 'failed') AND next_attempt_at < ? LIMIT ?)",
    [before, PRUNED_PER_RUN]
  );
  return pruned.changes;
}

/**
 * The notify job: reads the log for what tells whom, finds the shares about to expire, sends what is due and drops
 * what was settled 30 days ago. With no Slack app and no mail it reads the log on without queueing anything and
 * settles what was waiting, so connecting one later brings no flood of what happened before.
 */
export async function notify(config: Config, now: Date, deadline: number): Promise<Record<string, unknown>> {
  if (!(await notificationsEnabled(config))) return { skipped: "notifications wait for migration 0024_notifications.sql" };
  if (channelsOf(config).length === 0) {
    await config.store.batch([
      statement("UPDATE notification_cursor SET event_id = (SELECT COALESCE(MAX(id), 0) FROM events) WHERE id = 1"),
      statement("UPDATE notifications SET status = 'skipped', reason = 'nothing reaches them', next_attempt_at = ? WHERE status = 'pending'", [now.toISOString()])
    ]);
    return { skipped: "no Slack app and no mail", pruned: await prune(config, now) };
  }
  const queued = await queueFromEvents(config, now, Math.min(deadline, Date.now() + QUEUE_MS));
  const expiring = await queueExpiring(config, now);
  const sent = await sendDue(config, now, deadline);
  return { queued, expiring, ...sent, pruned: await prune(config, now) };
}

export const NOTIFY: Job = { name: "notify", budgetMs: BUDGET_MS, run: notify };
