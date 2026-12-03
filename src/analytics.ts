import { addressHash } from "./abuse";
import { heldGrants, readsAnalytics, type Access } from "./access";
import { authorizeArtifact, type ArtifactRow, type ArtifactSummary } from "./artifacts";
import { viewerOf, type Caller } from "./auth";
import { bound } from "./audit";
import type { Config } from "./config";
import { hmacSign, randomID } from "./crypto_helpers";
import { badRequest, conflict, notEnabled } from "./errors";
import { eventStatement } from "./events";
import { displayName, type Principal } from "./identity";
import type { Job } from "./jobs";
import { authorizeOrganization, organizationRowStatement, type OrganizationSummary } from "./organizations";
import { authorizeProject, SUBTREE_IDS, type Project } from "./projects";
import { marks, queryIn, statement, type Statement, type Store, type Value } from "./store/store";
import { DAY_MS } from "./time";
import { ANALYTICS_NOT_ENABLED, daysSince, LISTED_DAYS, MAX_CLICKS, MAX_DURATION_MS, MAX_LINKS, recordsViews, type Beacon } from "./views";

const MAX_HREF = 500;
const MAX_LINK_TEXT = 100;
/** sendBeacon's own limit, which a full report of 50 links stays under. */
const MAX_BEACON_BYTES = 64 * 1024;
/** index.html files up to this size get the beacon, read whole to place it; a larger one streams as it is. */
export const MAX_INJECTED_BYTES = 2 * 1024 * 1024;

async function assertAnalyticsEnabled(config: Config): Promise<void> {
  if (!(await recordsViews(config.store))) throw notEnabled(ANALYTICS_NOT_ENABLED);
}

/** Link unfurlers, crawlers and scripts, whose fetch of a page is nobody looking at it. */
const BOT = /bot\b|bot\/|crawl|spider|slurp|facebookexternalhit|embedly|iframely|preview|whatsapp|headless|curl\/|wget\/|python|go-http-client|okhttp|java\//i;

/** The browser a user agent names, coarsely enough that it identifies nobody. */
export function browserFamily(userAgent: string): string {
  if (/Edg(e|A|iOS)?\//.test(userAgent)) return "Edge";
  if (/OPR\/|Opera/.test(userAgent)) return "Opera";
  if (/SamsungBrowser\//.test(userAgent)) return "Samsung Internet";
  if (/Firefox\/|FxiOS\//.test(userAgent)) return "Firefox";
  if (/Chrome\/|CriOS\/|Chromium\//.test(userAgent)) return "Chrome";
  if (/Safari\//.test(userAgent)) return "Safari";
  return "Other";
}

/** The site a visitor came from; null for none, and for this service's own hosts, which every click within it names. */
function referrerHost(config: Config, request: Request): string | null {
  const referrer = request.headers.get("referer");
  if (!referrer) return null;
  try {
    const { protocol, host, hostname } = new URL(referrer);
    if ((protocol !== "http:" && protocol !== "https:") || [config.appOrigin, config.contentOrigin].some((origin) => new URL(origin).host === host)) return null;
    return hostname.toLowerCase().slice(0, 255) || null;
  } catch {
    return null;
  }
}

/** The same visitor hashes alike all day and differently the next, and the hash is keyed, so it reveals no address. */
async function anonymousHash(config: Config, request: Request, at: string): Promise<string> {
  const salt = await hmacSign(config.signingKey, `views:${at.slice(0, 10)}`);
  return hmacSign(salt, `${await addressHash(config, request)}\n${request.headers.get("user-agent") ?? ""}`);
}

/**
 * Records that `viewer`, or an anonymous visitor when null, opened `version` of an artifact, and returns the
 * view's id for its view token. Nothing is recorded, and null returned, before migration 0018 and for a bot. The
 * owner's own looks count like anyone's. The row is written after the response, through the view queue, so a write
 * that fails never keeps the page from opening.
 */
export async function recordView(
  config: Config,
  request: Request,
  viewer: Caller | null,
  artifact: Pick<ArtifactRow, "id">,
  version: number
): Promise<string | null> {
  const userAgent = request.headers.get("user-agent") ?? "";
  if (!userAgent || BOT.test(userAgent) || !(await recordsViews(config.store))) return null;
  const id = randomID("vw");
  const at = new Date().toISOString();
  const view = {
    id,
    artifact_id: artifact.id,
    version,
    viewer_id: viewer?.principal.id ?? null,
    anon_hash: viewer ? null : await anonymousHash(config, request, at),
    at,
    referrer_host: referrerHost(config, request),
    ua_family: browserFamily(userAgent)
  };
  // WHY: the id is made here, so the token can carry it while the row is written after the response.
  config.defer(config.views.add({ view }));
  return id;
}

/** Global Privacy Control and Do Not Track, either of which keeps the beacon off. */
export function optsOutOfTracking(request: Request): boolean {
  return request.headers.get("sec-gpc") === "1" || request.headers.get("dnt") === "1";
}

const encoder = new TextEncoder();
const BODY_END = encoder.encode("</body");

/** Where the last `</body` starts, in any case; -1 when there is none. */
function lastBodyEnd(html: Uint8Array): number {
  for (let at = html.length - BODY_END.length; at >= 0; at--) {
    let matched = true;
    // WHY: ORing 0x20 lowercases an ASCII letter and leaves "<" and "/" as they are.
    for (let index = 0; index < BODY_END.length && matched; index++) matched = index < 2 ? html[at + index] === BODY_END[index] : (html[at + index] | 0x20) === BODY_END[index];
    if (matched) return at;
  }
  return -1;
}

const OPT_OUT = /<meta\b[^>]*\bname\s*=\s*["']?string-artifacts["'\s>/][^>]*>/gi;

/** Whether the page carries `<meta name="string-artifacts" content="…">` naming `word`, such as no-beacon or no-errors. */
export function pageOptsOut(html: string, word: string): boolean {
  for (const [tag] of html.matchAll(OPT_OUT)) {
    const content = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    if ((content?.[1] ?? content?.[2] ?? content?.[3] ?? "").toLowerCase().split(/[\s,]+/).includes(word)) return true;
  }
  return false;
}

/** `<meta name="string-artifacts" content="no-beacon">`, which a page carries to keep the beacon out. */
export function optsOutOfBeacon(html: string): boolean {
  return pageOptsOut(html, "no-beacon");
}

/**
 * The script the content host adds to an artifact's index.html. It counts clicks, records links clicked to
 * other hosts and how long the page is visible, and sends what it gathered since it last sent whenever the
 * page is hidden or closed. It runs in the sandbox like the page's own scripts, and talks only to `beaconURL`.
 */
function beaconScript(beaconURL: string, contentHost: string): string {
  return `(() => {
  const url = ${JSON.stringify(beaconURL)}, host = ${JSON.stringify(contentHost)};
  let shown = document.visibilityState === "visible" ? Date.now() : 0, visible = 0, clicks = 0, links = [];
  const record = (event) => {
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!link || links.length >= ${MAX_LINKS}) return;
    try {
      const href = new URL(link.getAttribute("href"), document.baseURI);
      if (/^https?:$/.test(href.protocol) && href.host !== host) {
        links.push({ href: href.href.slice(0, ${MAX_HREF}), text: (link.textContent || "").replace(/\\s+/g, " ").trim().slice(0, ${MAX_LINK_TEXT}) });
      }
    } catch {}
  };
  addEventListener("click", (event) => { clicks++; record(event); }, true);
  addEventListener("auxclick", record, true);
  const send = () => {
    if (shown) { visible += Date.now() - shown; shown = 0; }
    if (!visible && !clicks && !links.length) return;
    navigator.sendBeacon(url, JSON.stringify({ duration_ms: visible, clicks, links }));
    visible = clicks = 0;
    links = [];
  };
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") shown = Date.now(); else send(); });
  addEventListener("pagehide", send);
})();`;
}

/**
 * `html` with the beacon before its last `</body>`, or at its end when it has none, and every other byte as it
 * was; null when the page opts out.
 */
export function withBeacon(html: Uint8Array<ArrayBuffer>, beaconURL: string, contentHost: string): Uint8Array<ArrayBuffer> | null {
  // WHY: latin1 decodes each byte to one character, so the page's own encoding cannot hide the tag.
  if (optsOutOfBeacon(new TextDecoder("latin1").decode(html))) return null;
  const end = lastBodyEnd(html);
  const at = end === -1 ? html.length : end;
  const script = encoder.encode(`<script data-string-artifacts="beacon">${beaconScript(beaconURL, contentHost)}</script>`);
  const injected = new Uint8Array(html.length + script.length);
  injected.set(html.subarray(0, at));
  injected.set(script, at);
  injected.set(html.subarray(at), at + script.length);
  return injected;
}

const clamp = (value: unknown, max: number) => (typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(Math.round(value), 0), max) : 0);

function parseBeacon(body: string): Beacon {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw badRequest("A beacon is a JSON object");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw badRequest("A beacon is a JSON object");
  const beacon = parsed as Record<string, unknown>;
  const links = Array.isArray(beacon.links) ? beacon.links.slice(0, MAX_LINKS) : [];
  return {
    durationMs: clamp(beacon.duration_ms, MAX_DURATION_MS),
    clicks: clamp(beacon.clicks, MAX_CLICKS),
    links: links.flatMap((link) => {
      if (typeof link !== "object" || link === null) return [];
      const { href, text } = link as Record<string, unknown>;
      if (typeof href !== "string" || !/^https?:\/\//i.test(href)) return [];
      return [{ href: href.slice(0, MAX_HREF), text: typeof text === "string" ? text.slice(0, MAX_LINK_TEXT) : "" }];
    })
  };
}

/** A page's report, read no further than `maxBytes`; `tooLarge` is the refusal of a longer one. */
export async function readReport(request: Request, maxBytes: number, tooLarge: string): Promise<string> {
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const chunk = await reader?.read();
    if (!chunk || chunk.done) break;
    size += chunk.value.length;
    if (size > maxBytes) {
      await reader?.cancel();
      throw badRequest(tooLarge);
    }
    chunks.push(chunk.value);
  }
  const body = new Uint8Array(size);
  chunks.reduce((offset, chunk) => (body.set(chunk, offset), offset + chunk.length), 0);
  return new TextDecoder().decode(body);
}

/** A beacon's body, read no further than MAX_BEACON_BYTES. */
export function readBeacon(request: Request): Promise<string> {
  return readReport(request, MAX_BEACON_BYTES, "A beacon is at most 64 KB");
}

/** Takes what a page's beacon sent for view `viewID` of `artifactID`, every field capped, to add to the view after the response. */
export function recordBeacon(config: Config, viewID: string, artifactID: string, body: string): void {
  config.defer(config.views.add({ viewID, artifactID, beacon: parseBeacon(body) }));
}

/** A time range; since null reads everything kept. */
/** `untilIncluded` is whether a view at `until` itself counts: one at a given time or now does, one at the midnight after a given date does not. */
export type Range = { since: string | null; until: string; untilIncluded: boolean };

/** since and until as list_audit_events takes them: dates or ISO times, until included. */
export function parseRange(since: string | undefined, until: string | undefined, now = new Date()): Range {
  const range = {
    since: since ? bound(since, "since") : null,
    until: until ? bound(until, "until") : now.toISOString(),
    untilIncluded: !until || !/^\d{4}-\d{2}-\d{2}$/.test(until)
  };
  if (range.since !== null && range.since >= range.until) throw badRequest("since must be before until");
  return range;
}

/** The last `days` days in UTC, today included, as the pages show them. */
export const lastDays = (days: number, now = Date.now()): Range => ({ since: daysSince(days, now), until: new Date(now).toISOString(), untilIncluded: true });

/** The figures every scope shares. Unique viewers are signed-in people, each once, plus anonymous visitors, each once a day. */
export type ViewFigures = {
  since: string | null;
  until: string;
  views: number;
  unique_viewers: number;
  signed_in_viewers: number;
  anonymous_visitors: number;
  /** Over the views whose beacon reported back; null when none did. */
  median_duration_ms: number | null;
  clicks: number;
  link_clicks: number;
  by_day: { date: string; views: number }[];
  top_links: { href: string; text: string; clicks: number }[];
  referrers: { host: string; views: number }[];
  browsers: { family: string; views: number }[];
};

/** The views a scope covers, as SQL over views v. */
type Scope = { sql: string; values: Value[] };

const VISITOR_DAY = "substr(v.at, 1, 10) || ':' || v.anon_hash";
const ANONYMOUS_VISITORS = `COUNT(DISTINCT CASE WHEN v.viewer_id IS NULL THEN ${VISITOR_DAY} END)`;
const UNIQUE_VIEWERS = `COUNT(DISTINCT COALESCE(v.viewer_id, ${VISITOR_DAY}))`;

function within(scope: Scope, range: Range): Scope {
  return { sql: `${scope.sql} AND v.at >= ? AND v.at ${range.untilIncluded ? "<=" : "<"} ?`, values: [...scope.values, range.since ?? "", range.until] };
}

/** `where`, a scope already within its range. */
async function figures(config: Config, where: Scope, range: Range): Promise<ViewFigures> {
  const { store } = config;
  const link = (field: string, type: "text" | "integer") => store.jsonValue("j.value", field, type);
  const [totals, middle, days, links, referrers, browsers] = await Promise.all([
    store.first<{ views: number; signed_in: number; anonymous: number; clicks: number }>(
      `SELECT COUNT(*) AS views, COUNT(DISTINCT v.viewer_id) AS signed_in, ${ANONYMOUS_VISITORS} AS anonymous, CAST(COALESCE(SUM(v.clicks), 0) AS INTEGER) AS clicks
       FROM views v WHERE ${where.sql}`,
      where.values
    ),
    store.first<{ median: number | null }>(
      `SELECT CAST(ROUND(AVG(m.duration_ms)) AS INTEGER) AS median FROM (
         SELECT v.duration_ms, ROW_NUMBER() OVER (ORDER BY v.duration_ms) AS n, COUNT(*) OVER () AS total FROM views v WHERE ${where.sql} AND v.duration_ms IS NOT NULL
       ) m WHERE m.n IN ((m.total + 1) / 2, (m.total + 2) / 2)`,
      where.values
    ),
    store.query<{ date: string; views: number }>(
      `SELECT substr(v.at, 1, 10) AS date, COUNT(*) AS views FROM views v WHERE ${where.sql} GROUP BY substr(v.at, 1, 10) ORDER BY date`,
      where.values
    ),
    store.query<{ href: string; text: string; clicks: number }>(
      `SELECT ${link("href", "text")} AS href, MAX(${link("text", "text")}) AS text, CAST(SUM(${link("count", "integer")}) AS INTEGER) AS clicks
       FROM views v, ${store.jsonElements("v.link_clicks")} AS j WHERE ${where.sql}
       GROUP BY ${link("href", "text")} ORDER BY clicks DESC, href`,
      where.values
    ),
    store.query<{ host: string; views: number }>(
      `SELECT v.referrer_host AS host, COUNT(*) AS views FROM views v WHERE ${where.sql} AND v.referrer_host IS NOT NULL
       GROUP BY v.referrer_host ORDER BY views DESC, host LIMIT 5`,
      where.values
    ),
    store.query<{ family: string; views: number }>(
      `SELECT v.ua_family AS family, COUNT(*) AS views FROM views v WHERE ${where.sql} AND v.ua_family IS NOT NULL
       GROUP BY v.ua_family ORDER BY views DESC, family LIMIT 5`,
      where.values
    )
  ]);
  const signedIn = Number(totals?.signed_in ?? 0);
  const anonymous = Number(totals?.anonymous ?? 0);
  return {
    since: range.since,
    until: range.until,
    views: Number(totals?.views ?? 0),
    unique_viewers: signedIn + anonymous,
    signed_in_viewers: signedIn,
    anonymous_visitors: anonymous,
    median_duration_ms: middle?.median === null || middle?.median === undefined ? null : Number(middle.median),
    clicks: Number(totals?.clicks ?? 0),
    link_clicks: links.reduce((sum, row) => sum + Number(row.clicks), 0),
    by_day: days.map((row) => ({ date: row.date, views: Number(row.views) })),
    top_links: links.slice(0, 10).map((row) => ({ href: row.href, text: row.text ?? "", clicks: Number(row.clicks) })),
    referrers: referrers.map((row) => ({ host: row.host, views: Number(row.views) })),
    browsers: browsers.map((row) => ({ family: row.family, views: Number(row.views) }))
  };
}

/** A person in the artifact's organization who opened it, whom its analytics name. */
export type NamedViewer = { name: string; email: string | null; views: number; last_viewed_at: string };

export type ArtifactAnalytics = ViewFigures & {
  artifact_id: string;
  title: string;
  /** How many days views are kept for the artifact's organization. */
  retention_days: number;
  versions: { version: number; views: number; unique_viewers: number }[];
  /** People in the artifact's organization who opened it, most views first; everyone else is only counted. */
  viewers: NamedViewer[];
  /** Signed-in viewers outside the organization, counted and never named. */
  other_signed_in_viewers: number;
};

const MAX_NAMED = 100;

/** In the organization the artifact belongs to, as the person acts in it now; someone removed from it is no longer named. */
function inOrganization(config: Config, principal: Principal, organizationID: string | null): boolean {
  return organizationID !== null && principal.kind === "user" && viewerOf(config, principal, principal.organization_id).organizationID === organizationID;
}

/** The analytics of one artifact, for its owner and whoever they share them with. */
export async function artifactAnalytics(config: Config, caller: Caller, artifactID: string, range: Range): Promise<ArtifactAnalytics> {
  await assertAnalyticsEnabled(config);
  const { artifact } = await authorizeArtifact(config, caller, "analytics", artifactID);
  return analyticsOfArtifact(config, artifact, range);
}

/** artifactAnalytics for an artifact its caller was already authorized on, as the viewer page has. */
export async function analyticsOfArtifact(config: Config, artifact: Pick<ArtifactRow, "id" | "title" | "organization_id">, range: Range): Promise<ArtifactAnalytics> {
  const scope = within({ sql: "v.artifact_id = ?", values: [artifact.id] }, range);
  const [shared, versions, people, retention] = await Promise.all([
    figures(config, scope, range),
    config.store.query<{ version: number; views: number; unique_viewers: number }>(
      `SELECT v.version, COUNT(*) AS views, ${UNIQUE_VIEWERS} AS unique_viewers FROM views v WHERE ${scope.sql} GROUP BY v.version ORDER BY v.version DESC`,
      scope.values
    ),
    config.store.query<Principal & { views: number; last_viewed_at: string }>(
      `SELECT p.*, s.views, s.last_viewed_at FROM (
         SELECT v.viewer_id, COUNT(*) AS views, MAX(v.at) AS last_viewed_at FROM views v WHERE ${scope.sql} AND v.viewer_id IS NOT NULL GROUP BY v.viewer_id
       ) s JOIN principals p ON p.id = s.viewer_id ORDER BY s.views DESC, s.last_viewed_at DESC, p.id`,
      scope.values
    ),
    retentionDays(config, artifact.organization_id)
  ]);
  const named = people.filter((person) => inOrganization(config, person, artifact.organization_id));
  return {
    artifact_id: artifact.id,
    title: artifact.title,
    retention_days: retention,
    ...shared,
    versions: versions.map((row) => ({ version: Number(row.version), views: Number(row.views), unique_viewers: Number(row.unique_viewers) })),
    viewers: named.slice(0, MAX_NAMED).map((person) => ({
      name: displayName(person.name, person.email, person.id),
      email: person.email,
      views: Number(person.views),
      last_viewed_at: person.last_viewed_at
    })),
    other_signed_in_viewers: people.length - named.length
  };
}

/** A listed page's views and unique viewers over the last LISTED_DAYS days, for a caller who may read its analytics. */
export type ListedViews = { days: number; views: number; unique_viewers: number };

type Listed = { artifact: Pick<ArtifactSummary, "id" | "taken_down" | "deleted_at">; access: Access | null };

/**
 * The figures of each listed page whose analytics the caller may read, counted as its Analytics menu counts them,
 * from one query for up to IN_LIST pages; none before migration 0018, nor for a page in the trash or taken down.
 */
export async function listedViews(config: Config, caller: Caller, items: Listed[]): Promise<Map<string, ListedViews>> {
  const grants = await heldGrants(config, caller);
  const readable = items
    .filter(({ artifact, access }) => !artifact.deleted_at && !artifact.taken_down && readsAnalytics(access, grants, "artifact", artifact.id))
    .map(({ artifact }) => artifact.id);
  if (readable.length === 0 || !(await recordsViews(config.store))) return new Map();
  const since = daysSince(LISTED_DAYS);
  const rows = await queryIn<{ artifact_id: string; views: number; unique_viewers: number }>(config.store, readable, (ids) =>
    statement(`SELECT v.artifact_id, COUNT(*) AS views, ${UNIQUE_VIEWERS} AS unique_viewers FROM views v WHERE v.artifact_id IN (${marks(ids)}) AND v.at >= ? GROUP BY v.artifact_id`, [
      ...ids,
      since
    ])
  );
  const counted = new Map(rows.map((row) => [row.artifact_id, row]));
  return new Map(
    readable.map((id) => {
      const row = counted.get(id);
      return [id, { days: LISTED_DAYS, views: Number(row?.views ?? 0), unique_viewers: Number(row?.unique_viewers ?? 0) }];
    })
  );
}

/** A page of a project or an organization, with its own figures, most viewed first. */
export type ViewedArtifact = { artifact_id: string; title: string; visibility: string; owner_id: string; views: number; unique_viewers: number };

async function topArtifacts(config: Config, where: Scope): Promise<ViewedArtifact[]> {
  const rows = await config.store.query<ViewedArtifact>(
    `SELECT v.artifact_id, a.title, a.visibility, a.owner_id, COUNT(*) AS views, ${UNIQUE_VIEWERS} AS unique_viewers
     FROM views v JOIN artifacts a ON a.id = v.artifact_id WHERE ${where.sql}
     GROUP BY v.artifact_id, a.title, a.visibility, a.owner_id ORDER BY views DESC, v.artifact_id LIMIT 10`,
    where.values
  );
  return rows.map((row) => ({ ...row, views: Number(row.views), unique_viewers: Number(row.unique_viewers) }));
}

export type ProjectAnalytics = ViewFigures & { project_id: string; name: string; include_children: boolean; artifacts: ViewedArtifact[] };

/** A project's analytics, for its owner and whoever they share them with: every live artifact filed in it and, unless includeChildren is false, in the projects inside it. */
export async function projectAnalytics(config: Config, caller: Caller, projectID: string, range: Range, includeChildren = true): Promise<ProjectAnalytics> {
  await assertAnalyticsEnabled(config);
  const { project } = await authorizeProject(config, caller, "analytics", projectID);
  return analyticsOfProject(config, project, range, includeChildren);
}

/** projectAnalytics for a project its caller was already authorized on, as a folder's page has. */
export async function analyticsOfProject(config: Config, project: Pick<Project, "id" | "name">, range: Range, includeChildren = true): Promise<ProjectAnalytics> {
  const filed = includeChildren ? `a.project_id IN (${SUBTREE_IDS})` : "a.project_id = ?";
  const scope = within({ sql: `v.artifact_id IN (SELECT a.id FROM artifacts a WHERE a.deleted_at IS NULL AND ${filed})`, values: [project.id] }, range);
  const [shared, artifacts] = await Promise.all([figures(config, scope, range), topArtifacts(config, scope)]);
  return { project_id: project.id, name: project.name, include_children: includeChildren, ...shared, artifacts };
}

export type OrganizationAnalytics = ViewFigures & { organization_id: string; retention_days: number; artifacts: ViewedArtifact[] };

/** Every live artifact of an organization its caller was authorized on, as /org shows it. */
export async function organizationAnalytics(config: Config, organization: OrganizationSummary, range: Range): Promise<OrganizationAnalytics> {
  const scope = within({ sql: "v.artifact_id IN (SELECT a.id FROM artifacts a WHERE a.organization_id = ? AND a.deleted_at IS NULL)", values: [organization.id] }, range);
  const [shared, artifacts, retention] = await Promise.all([figures(config, scope, range), topArtifacts(config, scope), retentionDays(config, organization.id)]);
  return { organization_id: organization.id, retention_days: retention, ...shared, artifacts };
}

export const MAX_ANALYTICS_DAYS = 3650;

/** How many days views of an organization's artifacts are kept: its analytics_days from migration 0011's settings, or ANALYTICS_DAYS. */
async function retentionDays(config: Config, organizationID: string | null): Promise<number> {
  if (organizationID === null || !(await config.store.hasTable("organizations"))) return config.analyticsDays;
  const row = await config.store.first<{ days: number | null }>(
    `SELECT ${config.store.jsonValue("settings", "analytics_days", "integer")} AS days FROM organizations WHERE id = ?`,
    [organizationID]
  );
  return row?.days == null ? config.analyticsDays : Number(row.days);
}

export function parseAnalyticsDays(value: string): number | null {
  const text = value.trim();
  if (text === "") return null;
  const days = Number(text);
  if (!/^\d+$/.test(text) || days < 1 || days > MAX_ANALYTICS_DAYS) throw badRequest(`Keep views for 1 to ${MAX_ANALYTICS_DAYS} days, or leave it empty for the default`);
  return days;
}

/**
 * Sets how many days the caller's organization keeps views, or with null the instance's default, for its
 * admins. Other settings in the same JSON stay as they are.
 */
export async function setAnalyticsDays(config: Config, caller: Caller, days: number | null): Promise<void> {
  const organization = await authorizeOrganization(config, caller, "manage", undefined, "Changing how long this team keeps views");
  const now = new Date().toISOString();
  const row = organizationRowStatement(organization, now);
  await config.store.run(row.sql, row.params);
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = (await config.store.first<{ settings: string }>("SELECT settings FROM organizations WHERE id = ?", [organization.id]))?.settings ?? "{}";
    const { analytics_days: previous = null, ...rest } = JSON.parse(current) as Record<string, unknown>;
    if (previous === days) return;
    const settings = JSON.stringify(days === null ? rest : { ...rest, analytics_days: days });
    const [updated] = await config.store.batch([
      statement("UPDATE organizations SET settings = ? WHERE id = ? AND settings = ?", [settings, organization.id, current]),
      eventStatement(caller, "organization.settings", null, { organization_id: organization.id, analytics_days: days, previous_analytics_days: previous }, now, {
        sql: "EXISTS (SELECT 1 FROM organizations WHERE id = ? AND settings = ?)",
        values: [organization.id, settings]
      })
    ]);
    if (updated.changes > 0) return;
  }
  throw conflict("The team's settings changed at the same time; try again");
}

/** The statement that removes a purged artifact's views, after migration 0018. */
export async function viewPurgeWrites(store: Store, artifactID: string): Promise<Statement[]> {
  return (await recordsViews(store)) ? [statement("DELETE FROM views WHERE artifact_id = ?", [artifactID])] : [];
}

const PURGE_BATCH = 500;
const PURGE_BUDGET_MS = 10_000;

/**
 * Deletes the views older than their organization keeps them, 500 at a time until the budget runs out. Each
 * organization's own analytics_days applies to its artifacts, ANALYTICS_DAYS to everything else. The artifacts
 * pick the views, so each artifact's index reads only the views that are due.
 */
export async function purgeOldViews(config: Config, now: Date, deadline: number): Promise<Record<string, unknown>> {
  const { store } = config;
  if (!(await recordsViews(store))) return { skipped: "migration 0018_views.sql is not applied" };
  const settings = await store.hasTable("organizations");
  const days = store.jsonValue("o.settings", "analytics_days", "integer");
  const custom = settings
    ? (await store.query<{ days: number }>(`SELECT DISTINCT ${days} AS days FROM organizations o WHERE ${days} IS NOT NULL`)).map((row) => Number(row.days))
    : [];
  let deleted = 0;
  // WHY: shortest first, so an organization that asked for little to be kept is never left behind a long backlog.
  for (const keep of [...new Set([config.analyticsDays, ...custom])].sort((a, b) => a - b)) {
    const kept = settings
      ? { sql: `SELECT a.id FROM artifacts a LEFT JOIN organizations o ON o.id = a.organization_id WHERE COALESCE(${days}, ?) = ?`, values: [config.analyticsDays, keep] }
      : { sql: "SELECT a.id FROM artifacts a", values: [] };
    const before = new Date(now.getTime() - keep * DAY_MS).toISOString();
    while (Date.now() < deadline) {
      const { changes } = await store.run(`DELETE FROM views WHERE id IN (SELECT v.id FROM views v WHERE v.artifact_id IN (${kept.sql}) AND v.at < ? LIMIT ?)`, [
        ...kept.values,
        before,
        PURGE_BATCH
      ]);
      deleted += changes;
      if (changes < PURGE_BATCH) break;
    }
  }
  return { deleted };
}

export const PURGE_VIEWS: Job = { name: "purge-views", budgetMs: PURGE_BUDGET_MS, run: purgeOldViews };
