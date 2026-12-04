import {
  createReport,
  dismissReport,
  listOpenReports,
  listTakenDown,
  reinstate,
  takeDown
} from "./abuse";
import {
  artifactResource,
  artifactURL,
  artifactVersion,
  authorizeArtifact,
  deleteArtifact,
  defaultTarget,
  diffVersions,
  ENTRY_FILE,
  favoriteArtifact,
  forkArtifact,
  isEntryPage,
  LIST_SORTS,
  listArtifactsWithAccess,
  listVersionEntries,
  moveArtifact,
  parseVisibility,
  purgeArtifact,
  readFileBytes,
  recordedOrganization,
  recordsTrash,
  restoreArtifact,
  restoreVersion,
  searchArtifactsWithAccess,
  sourceFile,
  stateRulesOf,
  updateSettings,
  versionEntries,
  VISIBILITIES,
  type ArtifactDetail,
  type ArtifactRow,
  type ArtifactSummary,
  type FileChange,
  type FileStatus,
  type ForkedFrom,
  type ListedArtifact,
  type ListOptions,
  type ListSort,
  type VersionDiff,
  type VersionEntry,
  type Visibility,
  type VersionSummary
} from "./artifacts";
import {
  analyticsOfArtifact,
  analyticsOfProject,
  lastDays,
  listedViews,
  MAX_ANALYTICS_DAYS,
  organizationAnalytics,
  parseAnalyticsDays,
  recordView,
  setAnalyticsDays,
  type ArtifactAnalytics,
  type ListedViews,
  type OrganizationAnalytics,
  type ViewedArtifact,
  type ViewFigures
} from "./analytics";
import { analyticsReaders, analyticsReadersEnabled, shareAnalytics, type AnalyticsReader } from "./analytics_readers";
import {
  accessTo,
  allows,
  atLeast,
  COMMENTS_MODES,
  grantKey,
  grantsEnabled,
  heldGrants,
  refuse,
  ROLES,
  STATE_RULES,
  type Access,
  type Action,
  type Authorized,
  type CommentsMode,
  type GrantRole,
  type HeldGrants,
  type Resource,
  type ResourceType,
  type StateRule
} from "./access";
import { AUDIT_FILTERS, auditCSV, listAuditEvents, MAX_ACTION, MAX_CSV_EVENTS, parseAuditFilters, RESULTS, type AuditEvent, type AuditFilters } from "./audit";
import { buildCaller, isOwner, OWNER_OVERRIDE, viewerOf, type Caller } from "./auth";
import {
  commentsEnabled,
  commentsModeOf,
  commentAction,
  commentsView,
  createComment,
  deleteComment,
  parseCommentsMode,
  readAnchor,
  replyToComment,
  resolveComment,
  threadsOf,
  openComments,
  type CommentAuthor,
  type CommentsView,
  type Reply,
  type Thread
} from "./comments";
import { LONGEST_CONNECTION_DAYS, TEAM, type Config } from "./config";
import { contentURL, mintReviewToken, mintViewToken, reviewContentURL, stateBridgeKey } from "./content";
import { hunkHeader, lineCounts, pairedSpans, type DiffLine, type Hunk, type Span } from "./diff";
import { ANY_SITE, embedByID, embedByLink, embedsEnabled, parseEmbedSites, type Embed } from "./embeds";
import { badRequest, forbidden, HTTPError, notFound, oneOf } from "./errors";
import { eventStatement, recordsAudit } from "./events";
import { favoritesEnabled } from "./favorites";
import { EVENT_TYPES, FEED_SCOPES, recentEvents, setSubscription, type EventType, type FeedEvent, type FeedScope } from "./feed";
import { forkProject, listTemplates, type Template } from "./forks";
import { escapeHTML, formatBytes, layout, relativeTime, utcStamp, visibilityBadge } from "./html";
import { keyLimitsFor, keyName, MAX_KEY_PROJECTS, mintKeyForAgent, mintRecordedKey, revokeKey } from "./keys";
import { entriesOf, FORMAT_NAMES, knowledgeEnabled, releaseEntry, verifyEntry, type EntryClaim, type EntryInfo } from "./knowledge";
import {
  claimUse,
  createShareLink,
  hasPassed,
  holdsUse,
  limitsEnabled,
  linkByToken,
  linksEnabled,
  linksOf,
  linkState,
  MAX_LABEL,
  MAX_USES,
  opensForHolder,
  optionalLabel,
  parseMaxUses,
  parsePassword,
  passCookie,
  recordDeniedVisit,
  revokeShareLink,
  tryPassword,
  updateShareLink,
  useCookie,
  type ChangedLink,
  type LinkRow,
  type LinkState,
  type ShareLinks,
  type ShareLinkSummary
} from "./links";
import { describeAdminRule } from "./login/admin_rule";
import { safeReturnPath } from "./login/provider";
import { mcpResource, oauthEnabled } from "./oauth/tokens";
import { handlePointEdit } from "./point_edit";
import {
  assertVisibleProject,
  createProject,
  favoriteProject,
  generalProjectResource,
  getLiveProject,
  getLiveProjects,
  listProjectOutline,
  MAX_DEPTH,
  pathOfProject,
  projectResource,
  projectsEnabled,
  templatesEnabled,
  updateProject,
  type Project
} from "./projects";
import {
  channelsOf,
  getNotificationSettings,
  NOTIFICATION_KINDS,
  notificationsEnabled,
  parseNotificationSettings,
  updateNotificationSettings,
  type NotificationKind,
  type NotificationSetting
} from "./notifications";
import { addressTarget, fetchesPreviews, linkTarget, openGraphTags, previewOf, PRIVATE_TITLE, privatePreview, type Target } from "./previews";
import { madeLine, SURFACE_LABELS } from "./provenance";
import { abuseControlsMigrated, listOrganizationUsage, setKeyQuota, setOrganizationQuota } from "./quotas";
import { keyRestrictions, restrictionsEnabled, type KeyLimits } from "./restrictions";
import { MAX_QUERY, parseQuery, searchWords, textIndexed } from "./search";
import { parseStateSetting, stateUsage, type StateUsage } from "./state";
import { handleStateBridge } from "./state_bridge";
import { subscriptionOf, subscriptionsEnabled } from "./subscriptions";
import { recordsViews } from "./views";
import { REVIEW_KINDS, type ReviewKind } from "./restrictions";
import { approveReviewRequest, getReviewRequest, listReviewRequests, MAX_NOTE, pendingFor, rejectReviewRequest, type ReviewRequestSummary } from "./review_requests";
import { folderReviewKinds, parseReviewKinds, reviewsEnabled, storedReviewKinds, type ReviewStatus } from "./reviews";
import {
  AGENT_LIVE_KEYS,
  AGENT_TYPES,
  createService,
  deleteSessionsOf,
  getPrincipal,
  isLiveKey,
  listKeys,
  listPrincipals,
  listSponsoredAgents,
  ORGANIZATION_ID,
  recordsMembers,
  setDisabled,
  SYSTEM_PRINCIPAL_ID,
  type ApiKeyListing,
  type KeyScope,
  type Principal
} from "./identity";
import {
  artifactsOf,
  authorizeOrganization,
  inviteMember,
  keysOf,
  MEMBER_ROLES,
  membersOf,
  parseMemberRole,
  projectsOf,
  removeMember,
  revokeOrganizationKey,
  servicesOf,
  setMemberRole,
  transferArtifact,
  type Member,
  type MemberRole,
  type OrganizationArtifact,
  type OrganizationProject,
  type OrganizationSummary
} from "./organizations";
import {
  addPasswordSignIn,
  changePassword,
  listPasswords,
  MIN_PASSWORD,
  PASSWORD_HINT,
  passwordsEnabled,
  PASSWORDS_MIGRATION,
  removePasswordSignIn,
  resetPassword,
  SET_PASSWORD_LINK_DAYS,
  type IssuedLink,
  type PasswordListing
} from "./passwords";
import {
  createAgent,
  disableAgent,
  disableAgents,
  findAgent,
  grantOptions,
  grantsHeldBy,
  listAgents,
  listGrants,
  parseAgentType,
  parseExpiry,
  parsePrincipalRef,
  parseResourceType,
  parseRole,
  setAgentGrants,
  shareCeiling,
  shareResource,
  sharersOf,
  unshareResource,
  whoamiGrants,
  type AgentPick,
  type AgentSummary,
  type GrantOption,
  type GrantSummary,
  type PrincipalRef
} from "./sharing";
import { artifactThumbnail, linkThumbnail, signedThumbnail, thumbnailPath, thumbnailVersions, THUMBNAIL_SIZE } from "./thumbnails";
import { DAY_MS } from "./time";
import { KEY_TOOLS, NAMED_ONLY, TOOLS, TOOLS_BY_NAME, toolsFor, type Tool } from "./tools";
import { claimUnclaimed, dismissUnclaimedReport, openUnclaimed, removeUnclaimed, reportUnclaimed, unclaimedOverview, unclaimedTitle, type OpenUnclaimed } from "./unclaimed";
import { importURL, MAX_IMPORT_URL } from "./url_import";
import {
  createWebhook,
  deleteWebhook,
  DELIVERY_STATUSES,
  listDeliveries,
  listWebhooks,
  readWebhook,
  replayDelivery,
  updateWebhook,
  webhooksEnabled,
  type Delivery,
  type DeliveryStatus,
  type ScopeRequest,
  type Webhook
} from "./webhooks/webhooks";

export function htmlResponse(html: string, status = 200): Response {
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store" } });
}

export function seeOther(location: string, ...cookies: string[]): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

export async function readForm(request: Request): Promise<FormData> {
  return request.formData().catch(() => {
    throw badRequest("Expected a form post");
  });
}

const reportOf = (form: FormData) => ({ reason: String(form.get("reason") ?? ""), email: String(form.get("email") ?? "") });

/** `state` is where viewer.js carries the page's saved-state calls, for a page whose saved state is on. */
function artifactFrame(src: string, title: string, state?: string, key?: string): string {
  const bridge = state ? ` data-state="${escapeHTML(state)}" data-state-key="${escapeHTML(key ?? "")}"` : "";
  return `<iframe class="frame" src="${escapeHTML(src)}" title="${escapeHTML(title)}"${bridge} sandbox="allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads" allow="fullscreen; clipboard-write"></iframe>`;
}

const fullPageLink = (href: string) =>
  `<a class="button icon" href="${escapeHTML(href)}" target="_blank" rel="noopener noreferrer" aria-label="Open full page" data-tip="Open full page">${icon("popOut")}</a>`;

const ERROR_HEADINGS: Record<number, string> = { 404: "Not found", 410: "Deleted", 429: "Slow down", 451: "This page was taken down" };

export function errorPage(caller: Caller | null, status: number, message: string, heading = ERROR_HEADINGS[status] ?? "Something went wrong"): Response {
  const body = `<main class="centered"><h1>${escapeHTML(heading)}</h1><p class="muted">${escapeHTML(message)}</p><p><a href="/">Back to the gallery</a></p></main>`;
  return htmlResponse(layout({ title: "Error", caller, body }), status);
}

function signInURL(returnPath: string): string {
  return `/auth/login?return=${encodeURIComponent(returnPath)}`;
}

/** 302 for a page, 303 after a form post, so the browser follows with a GET either way. */
export function signInRedirect(returnPath: string, status: 302 | 303): Response {
  return new Response(null, { status, headers: { location: signInURL(returnPath), "cache-control": "no-store" } });
}

/** A sign-in that failed gets a page, not a redirect: sending the browser back to Clerk could loop, or hide why. */
export function signInRefusedPage(reason: string, returnPath: string): Response {
  const body = `<main class="centered">
<img class="mark" src="/brand/string-mark.svg" alt="" width="64" height="64">
<h1>We couldn't sign you in</h1>
<p class="notice">${escapeHTML(reason)}</p>
<a class="button primary" href="${escapeHTML(signInURL(returnPath))}">Try again</a>
</main>`;
  return htmlResponse(layout({ title: "Sign-in failed", caller: null, body, showSignIn: false }), 403);
}

/** Where sign-out lands. Like a refusal it never redirects on its own, or sign-out would undo itself through Clerk. */
function signedOutPage(): Response {
  const body = `<main class="centered">
<img class="mark" src="/brand/string-mark.svg" alt="" width="64" height="64">
<h1>You're signed out of String Artifacts</h1>
<p><a class="button primary" href="${escapeHTML(signInURL("/"))}">Sign in</a></p>
</main>`;
  return htmlResponse(layout({ title: "Signed out", caller: null, body, showSignIn: false }));
}

/** The page a form posts from, so signing in after a session ran out returns there and not to a POST-only path. */
function formPage(path: string): string {
  if (/^\/a\/[\w-]+\/(?:restore|purge)$/.test(path)) return "/?tab=trash";
  if (/^\/projects\/[\w-]+\/fork$/.test(path)) return "/?tab=templates";
  const folder = path.match(/^\/projects\/([\w-]+)\/(?:share|unshare|favorite|watch|comments|review)$/);
  if (folder) return projectHref(folder[1]);
  const webhooks = path.match(/^\/(?:webhooks\/[\w-]+|projects\/[\w-]+\/webhooks|org\/webhooks)/);
  if (webhooks) return webhooks[0];
  return path.match(/^\/(?:a\/[\w-]+|reviews\/[\w-]+|agents(?:\/(?!keys)[\w-]+)?|keys|admin|org|settings)/)?.[0] ?? "/";
}

type Tab = "recent" | "mine" | "shared" | "org" | "public" | "favorites" | "watching" | "knowledge" | "templates" | "trash" | "activity" | "reviews";

/**
 * Each tab of the gallery and what it lists: Favorites is all the viewer starred, wherever it is from; Watching what it
 * subscribes to, directly or through a project; Knowledge the
 * entries of the knowledge base it can see; Templates adds template folders. Activity lists no pages but the events
 * feed of what the viewer watches or can see.
 */
const TABS: { tab: Tab; label: string; listed: Pick<ListOptions, "scope" | "favorite" | "subscribed" | "templates" | "kind"> | null }[] = [
  { tab: "recent", label: "Recent", listed: { scope: "all" } },
  { tab: "mine", label: "Mine", listed: { scope: "mine" } },
  { tab: "shared", label: "Shared with you", listed: { scope: "shared" } },
  { tab: "org", label: "Team", listed: { scope: "org" } },
  { tab: "public", label: "Public", listed: { scope: "public" } },
  { tab: "favorites", label: "Favorites", listed: { scope: "all", favorite: true } },
  { tab: "watching", label: "Watching", listed: { scope: "all", subscribed: true } },
  { tab: "knowledge", label: "Knowledge", listed: { scope: "all", kind: "entry" } },
  { tab: "templates", label: "Templates", listed: { scope: "all", templates: true } },
  { tab: "trash", label: "Trash", listed: { scope: "trash" } },
  { tab: "activity", label: "Activity", listed: null },
  { tab: "reviews", label: "Reviews", listed: null }
];

const SORT_LABELS: Record<ListSort, string> = { recent: "Updated or shared with you", updated: "Last updated", created: "Newest", title: "Title", views: "Most viewed" };

/**
 * A tab's page of cards, each with the open threads its viewer may see, its views where they may read its analytics,
 * its picture's version and, for a knowledge entry its cards show, what it is.
 */
async function withOpenComments<Page extends { items: GalleryItem[] }>(config: Config, caller: Caller, page: Page, showsEntries: boolean): Promise<Page> {
  const ids = page.items.map((item) => item.artifact.id);
  const [counts, views, entries, pictures] = await Promise.all([
    openComments(config, caller, ids),
    listedViews(config, caller, page.items),
    showsEntries ? entriesOf(config, caller, ids) : new Map<string, EntryInfo>(),
    thumbnailVersions(config, ids)
  ]);
  const facts = (id: string) => ({ open_comments: counts.get(id) ?? 0, views: views.get(id) ?? null, entry: entries.get(id) ?? null, thumbnail: pictures.get(id) });
  return { ...page, items: page.items.map((item) => ({ ...item, artifact: { ...item.artifact, ...facts(item.artifact.id) } })) };
}

/** The folders a tab shows above its pages, at most. */
const MAX_FOLDERS = 100;

const countOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const dayCount = (count: number) => countOf(count, "day");

/** "128 views · 41 people", over the days `views` covers. */
const viewsLine = ({ views, unique_viewers }: ListedViews) =>
  views === 0 ? "No views" : `${count(views)} view${views === 1 ? "" : "s"} · ${count(unique_viewers)} ${unique_viewers === 1 ? "person" : "people"}`;

const VISIBILITY_CHOICES: Record<Visibility, string> = { private: "Only me", org: "My team", public: "Anyone with the link" };

const projectHref = (id: string, tab?: Tab) => `/?${new URLSearchParams({ ...(tab ? { tab } : {}), project: id })}`;

/** `tab` is the tab the folder opens on, the one that lists the artifact. */
function pathLink(artifact: ArtifactSummary, tab: Tab): string {
  return artifact.project ? `<a class="path" href="${escapeHTML(projectHref(artifact.project.id, tab))}">${escapeHTML(artifact.project.path)}</a>` : "";
}

const templateBadge = (label = "Template") => `<span class="badge badge-template">${label}</span>`;

/** A folder in a select, named by its path from the top level. */
const folderOption = (project: Project, selected = false) =>
  `<option value="${escapeHTML(project.id)}"${selected ? " selected" : ""}>${escapeHTML(project.chain.map((link) => link.name).join(" / "))}</option>`;

const ICONS = {
  star: '<path d="M12 3.6l2.6 5.3 5.8.85-4.2 4.1 1 5.8L12 16.9l-5.2 2.75 1-5.8-4.2-4.1 5.8-.85z"/>',
  eye: '<path d="M2.6 12S6 5.6 12 5.6 21.4 12 21.4 12 18 18.4 12 18.4 2.6 12 2.6 12z"/><circle cx="12" cy="12" r="2.8"/>',
  popOut: '<path d="M14 4h6v6M20 4l-8.5 8.5M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  chart: '<path d="M4 20h16M7 16.5v-5M12 16.5V6.5M17 16.5v-8"/>',
  pencil: '<path d="M4 20l1-4.2L15.6 5.2A2.3 2.3 0 0 1 18.8 8.4L8.2 19z"/><path d="M14 6.8l3.2 3.2"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3"/>',
  more: '<circle cx="5.5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="18.5" cy="12" r="1.6" fill="currentColor" stroke="none"/>'
};
const icon = (name: keyof typeof ICONS) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

/** A star that stars or unstars what `action` names for the viewer, then goes back to `back`; `boxed` draws it as a bordered button. */
function starForm(action: string, starred: boolean, name: string, back: string, boxed = false): string {
  return `<form class="star" method="post" action="${escapeHTML(action)}"><input type="hidden" name="favorite" value="${!starred}"><input type="hidden" name="return" value="${escapeHTML(back)}">
<button${boxed ? ' class="icon"' : ""} type="submit" aria-pressed="${starred}" aria-label="Star “${escapeHTML(name)}”" data-tip="${starred ? "Remove from favorites" : "Add to favorites"}">${icon("star")}</button></form>`;
}

/** Subscribes the viewer to what `action` names, or unsubscribes them, then goes back to `back`. */
function watchForm(action: string, watching: boolean, name: string, back: string): string {
  return `<form class="watch" method="post" action="${escapeHTML(action)}"><input type="hidden" name="watch" value="${!watching}"><input type="hidden" name="return" value="${escapeHTML(back)}">
<button class="icon" type="submit" aria-pressed="${watching}" aria-label="Watch “${escapeHTML(name)}”" data-tip="${watching ? "Stop watching" : "Watch for changes"}">${icon("eye")}</button></form>`;
}

/** Where a card's star posts back to, and who shared what with the viewer when its tab says so. */
type CardContext = { tab: Tab; back: string; stars: boolean; sharers: Map<string, string> | null };

/** "Editor · shared by Maya": the viewer's role, and who gave the grant it comes from, or else `fallback`. */
function sharedLine(access: Access, sharers: Map<string, string>, fallback: string): string {
  const by = (access.grant && sharers.get(access.grant)) || fallback;
  return `<p class="shared">${ROLE_LABELS[access.role]} · shared by ${escapeHTML(by)}</p>`;
}

/**
 * A page a tab lists, with a snippet when it is a search result, its picture's version when it has one, what it is
 * when it is a knowledge entry, and the viewer's access to it.
 */
type GalleryItem = {
  artifact: ListedArtifact & { snippet?: string | null; open_comments?: number; views?: ListedViews | null; entry?: EntryInfo | null; thumbnail?: number };
  access: Access | null;
};

/** A search result's snippet, which search_artifacts returns as HTML already escaped. */
const snippetLine = (artifact: GalleryItem["artifact"]) => (artifact.snippet ? `<p class="snippet">${artifact.snippet}</p>` : "");

/** A time as HH:MM UTC, with its date when that is not today's. */
const clockText = (iso: string) => `${iso.slice(0, 10) === new Date().toISOString().slice(0, 10) ? "" : `${iso.slice(0, 10)} `}${iso.slice(11, 16)} UTC`;
const clock = (iso: string) => `<time datetime="${escapeHTML(iso)}">${escapeHTML(clockText(iso))}</time>`;

/** An entry's format, and whether it is stale, superseded or claimed and by whom. */
function entryBadges(entry: EntryInfo): string {
  return [
    `<span class="badge badge-entry">${FORMAT_NAMES[entry.format]}</span>`,
    entry.stale ? '<span class="badge badge-stale">Stale</span>' : "",
    entry.superseded_by ? '<span class="badge badge-stale">Superseded</span>' : "",
    entry.claim ? claimBadge(entry.claim) : ""
  ].join("");
}

const claimBadge = (claim: EntryClaim) =>
  `<span class="badge badge-claimed" title="${escapeHTML(`Until ${clockText(claim.expires_at)}${claim.note ? `: ${claim.note}` : ""}`)}">Claimed by ${escapeHTML(claim.holder.name)}</span>`;

/** `actions` are controls for the card, such as Use template. */
function artifactCard({ artifact, access }: GalleryItem, context: CardContext, actions = ""): string {
  const own = access?.via === "owner";
  const owner = own ? "" : `<span>created by ${escapeHTML(artifact.owner.name)}</span><span>·</span>`;
  // Owning a folder someone filed a page in shares it with no grant: its owner put it there.
  const shared = context.sharers && access && (context.tab === "shared" || access.grant) ? sharedLine(access, context.sharers, artifact.owner.name) : "";
  const comments = artifact.open_comments ? `<span>·</span><a href="/a/${escapeHTML(artifact.id)}#comments">${countOf(artifact.open_comments, "comment")}</a>` : "";
  const views = artifact.views ? `<span>·</span><span title="Last ${artifact.views.days} days">${viewsLine(artifact.views)}</span>` : "";
  const down = artifact.taken_down;
  const picture =
    artifact.thumbnail && !down
      ? `<a class="thumb" href="/a/${escapeHTML(artifact.id)}" tabindex="-1" aria-hidden="true"><img src="${escapeHTML(thumbnailPath(artifact.id, artifact.thumbnail))}" alt="" loading="lazy" width="${THUMBNAIL_SIZE.width}" height="${THUMBNAIL_SIZE.height}"></a>\n`
      : "";
  return `<li class="card${picture ? " pictured" : ""}">
${picture}<div class="card-head"><h3><a href="/a/${escapeHTML(artifact.id)}">${escapeHTML(artifact.title)}</a></h3>${context.stars && (!down || artifact.favorite) ? starForm(`/a/${artifact.id}/favorite`, artifact.favorite, artifact.title, context.back) : ""}</div>
${artifact.description ? `<p>${escapeHTML(artifact.description)}</p>` : ""}
${snippetLine(artifact)}
${shared}${down?.reason ? `<p class="notice small">Taken down by an admin: ${escapeHTML(down.reason)}</p>` : ""}
<div class="meta">${down ? '<span class="badge badge-down">Taken down</span>' : ""}${artifact.is_template ? templateBadge() : ""}${artifact.entry ? entryBadges(artifact.entry) : ""}${visibilityBadge(artifact.visibility, own)}${pathLink(artifact, context.tab)}<span>v${artifact.version}</span><span>·</span>${owner}${relativeTime(artifact.updated_at)}${comments}${views}</div>
${actions ? `<div class="card-actions">${actions}</div>` : ""}
</li>`;
}

/**
 * Where the caller may fork to, as the select a form offers: `into`, the folders of its organization
 * a page may be copied into; `under`, where a copied folder may go. "" is somewhere with nothing to
 * pick, such as its own space, and null nowhere at all.
 */
type ForkChoices = { into: string | null; under: string | null };

function forkChoices(caller: Caller, grants: HeldGrants, outline: Project[], projectsOn: boolean): ForkChoices {
  const home = caller.viewer.organizationID;
  const may = (resource: Resource) => allows(caller, accessTo(caller, resource, grants), "fork");
  const atTop = may({ type: "org", id: home });
  if (!projectsOn || home === null) return { into: atTop ? "" : null, under: null };
  const options = outline.filter((project) => project.organization_id === home && may(projectResource(project))).map((project) => folderOption(project));
  // General is made the first time something lands in it, so before that the outline has no row for it.
  const general = generalProjectResource(home);
  const generalOption = !outline.some((project) => project.id === general.id) && may(general) ? ['<option value="">General</option>'] : [];
  const select = (name: string, label: string, items: string[]) =>
    items.length ? `<select name="${name}" aria-label="${label}">${items.join("")}</select>` : null;
  return { into: select("project_id", "Folder", [...generalOption, ...options]), under: select("parent_id", "Inside", [...(atTop ? ['<option value="">Top level</option>'] : []), ...options]) };
}

/** A menu whose form copies something: Clone on a page, Use template on a template. */
function forkMenu(action: string, label: string, fields: string): string {
  return `<details class="menu"><summary class="button">${label}</summary><div><form class="stacked" method="post" action="${escapeHTML(action)}">
${fields}<button class="primary" type="submit">${label}</button></form></div></details>`;
}

/** Copies a public page into a new private one of the caller's, in the folder in view when there is one. */
function importMenu(folderID: string | null): string {
  return `<details class="menu"><summary class="button">Import from URL</summary><div><form class="stacked import-url" method="post" action="/import">
<p class="small muted">Copies a public page, with its styles, images and fonts, into a new private page${folderID ? " in this folder" : ""}.</p>
${folderID ? `<input type="hidden" name="project_id" value="${escapeHTML(folderID)}">` : ""}<label>Address<input type="url" name="url" required maxlength="${MAX_IMPORT_URL}" pattern="https://.+" placeholder="https://example.com/page"></label>
<label>Title<input name="title" maxlength="200" placeholder="The page's own title"></label>
<button class="primary" type="submit">Import</button></form></div></details>`;
}

/** Copies a page into a new one of the caller's: `version`, when given, is the one copied. */
function forkArtifactMenu(artifact: Pick<ArtifactSummary, "id" | "title">, into: string, label: string, version?: number): string {
  return forkMenu(
    `/a/${artifact.id}/fork`,
    label,
    `<p class="small muted">Copies ${version ? `v${version}` : "it"} into a new private page of yours.</p>
${version ? `<input type="hidden" name="version" value="${version}">` : ""}<label>Title<input name="title" maxlength="200" value="${escapeHTML(artifact.title)}"></label>
${into ? `<label>Folder${into}</label>` : ""}`
  );
}

/** `pagesTab` is the tab that lists a template folder's own pages. */
function templateCard(template: Template, choices: ForkChoices | null, context: CardContext, pagesTab: (projectID: string) => Tab): string {
  if (template.resource_type === "artifact") {
    return artifactCard({ artifact: template, access: null }, context, choices?.into != null ? forkArtifactMenu(template, choices.into, "Use template") : "");
  }
  const use =
    choices?.under != null
      ? forkMenu(
          `/projects/${template.id}/fork`,
          "Use template",
          `<p class="small muted">Copies the pages you can open into a new private folder.</p>
<label>Name<input name="name" required maxlength="100" placeholder="New folder name"></label><label>Inside${choices.under}</label>`
        )
      : "";
  return `<li class="card">
<h3><a href="${escapeHTML(projectHref(template.id, pagesTab(template.id)))}">${escapeHTML(template.name)}</a></h3>
${template.description ? `<p>${escapeHTML(template.description)}</p>` : ""}
<div class="meta">${templateBadge("Template folder")}<span>${escapeHTML(template.path)}</span><span>·</span>${relativeTime(template.updated_at)}</div>
${use ? `<div class="card-actions">${use}</div>` : ""}
</li>`;
}

/** A folder above a tab's pages, with the viewer's access to it. */
type FolderItem = { project: Project; access: Access | null };

/** The tab's search and sort, which apply to its folders as they do to its pages. */
function arrangeFolders(items: FolderItem[], query: string, sort: ListSort): FolderItem[] {
  const needle = query.toLowerCase();
  const matching = needle ? items.filter(({ project }) => project.name.toLowerCase().includes(needle)) : items;
  const key = ({ project }: FolderItem) => (sort === "title" ? project.name.toLowerCase() : sort === "created" ? project.created_at : project.updated_at);
  const ascending = sort === "title" ? 1 : -1;
  return [...matching].sort((a, b) => (key(a) < key(b) ? -ascending : key(a) > key(b) ? ascending : a.project.id < b.project.id ? -1 : 1));
}

function folderStrip(items: FolderItem[], context: CardContext): string {
  if (items.length === 0) return "";
  const cards = items
    .slice(0, MAX_FOLDERS)
    .map(({ project, access }) => {
      const star = context.stars ? starForm(`/projects/${project.id}/favorite`, Boolean(project.favorite), project.name, context.back) : "";
      const shared = context.sharers && access ? sharedLine(access, context.sharers, context.sharers.get(grantKey("project", project.id)) ?? "") : "";
      return `<li class="folder-card"><div class="card-head"><a href="${escapeHTML(projectHref(project.id, context.tab))}">${escapeHTML(pathOfProject(project))}</a>${star}</div>${shared}</li>`;
    })
    .join("");
  const more = items.length > MAX_FOLDERS ? `<p class="small muted">Showing the first ${MAX_FOLDERS} folders.</p>` : "";
  return `<section class="strip" aria-label="Folders"><p class="label">Folders</p><ul class="folder-cards">${cards}</ul>${more}</section>`;
}

/** The tree opens along the path to the folder in view; every other folder shows only itself. */
function folderTree(outline: Project[], current: Project | null, scope: Tab): string {
  const ids = new Set(outline.map((project) => project.id));
  const children = new Map<string | null, Project[]>();
  for (const project of outline) {
    const parent = project.parent_id && ids.has(project.parent_id) ? project.parent_id : null;
    children.set(parent, [...(children.get(parent) ?? []), project]);
  }
  const open = new Set(current?.chain.map((link) => link.id));
  const level = (parent: string | null): string =>
    (children.get(parent) ?? [])
      .map((project) => {
        const here = project.id === current?.id ? ' class="on" aria-current="page"' : "";
        const more = children.has(project.id) && !open.has(project.id) ? '<span class="more" aria-hidden="true">›</span>' : "";
        const link = `<a href="${escapeHTML(projectHref(project.id, scope))}"${here}>${escapeHTML(project.name)}${more}</a>`;
        return `<li>${link}${open.has(project.id) && children.has(project.id) ? `<ul>${level(project.id)}</ul>` : ""}</li>`;
      })
      .join("");
  return `<ul class="tree"><li><a href="/?tab=${scope}"${current ? "" : ' class="on"'}>All artifacts</a></li>${level(null)}</ul>`;
}

/** `creates` is whether the caller may make a folder where it is: inside the one in view, or at its organization's top level. */
function folders(outline: { projects: Project[]; truncated: boolean }, current: Project | null, scope: Tab, creates: boolean): string {
  const form =
    current && current.chain.length >= MAX_DEPTH
      ? `<p class="small muted">Folders nest at most ${MAX_DEPTH} deep.</p>`
      : creates
        ? `<form class="new-folder" method="post" action="/projects"><input type="hidden" name="parent_id" value="${escapeHTML(current?.id ?? "")}"><input type="hidden" name="tab" value="${scope}">
<input name="name" required maxlength="100" placeholder="${current ? `New folder in ${escapeHTML(current.name)}` : "New folder"}" aria-label="New folder name"><button class="sm" type="submit">Add</button></form>`
        : "";
  return `<aside class="folders" aria-label="Folders"><p class="label">Folders</p>${folderTree(outline.projects, current, scope)}
${outline.truncated ? `<p class="small muted">Showing the first ${outline.projects.length} folders.</p>` : ""}${form}</aside>`;
}

function breadcrumb(current: Project, scope: Tab): string {
  const links = current.chain.map((link) =>
    link.id === current.id
      ? `<span aria-current="page">${escapeHTML(link.name)}</span>`
      : `<a href="${escapeHTML(projectHref(link.id, scope))}">${escapeHTML(link.name)}</a>`
  );
  return `<nav class="crumbs" aria-label="Folder"><a href="/?tab=${scope}">All artifacts</a>${links.map((link) => `<span>/</span>${link}`).join("")}</nav>`;
}

/** Everything in the trash is the viewer's own and still restorable: the list leaves out what the purge job is due to take. */
function trashCard(artifact: GalleryItem["artifact"]): string {
  const id = escapeHTML(artifact.id);
  const title = escapeHTML(artifact.title);
  return `<li class="card">
<h3>${title}</h3>
${artifact.description ? `<p>${escapeHTML(artifact.description)}</p>` : ""}
${snippetLine(artifact)}
<div class="meta">${visibilityBadge(artifact.visibility)}<span>v${artifact.version}</span><span>·</span><span>deleted ${relativeTime(artifact.deleted_at ?? artifact.updated_at)}</span><span>·</span><span>restorable until ${escapeHTML(artifact.purge_after?.slice(0, 10))}</span></div>
<div class="card-actions"><form method="post" action="/a/${id}/restore"><button class="sm" type="submit">Restore</button></form>
<details class="menu"><summary class="button danger">Delete now</summary><div class="confirm"><p class="small">Deletes every version for good. It cannot be restored after this.</p>
<form method="post" action="/a/${id}/purge"><button class="solid-danger" type="submit">Delete “${title}” now</button></form></div></details></div>
</li>`;
}

const ROLE_LABELS: Record<GrantRole, string> = { viewer: "Viewer", commenter: "Commenter", editor: "Editor", admin: "Admin" };

/** The roles up to `max`, as select options. */
function roleOptions(max: GrantRole, selected?: GrantRole): string {
  return ROLES.slice(0, ROLES.indexOf(max) + 1)
    .map((role) => `<option value="${role}"${role === selected ? " selected" : ""}>${ROLE_LABELS[role]}</option>`)
    .join("");
}

function principalLabel(principal: GrantSummary["principal"]): string {
  const detail = principal.kind === "agent" ? "agent" : principal.kind === "service" ? "service" : principal.email && principal.email !== principal.name ? principal.email : "";
  return `${escapeHTML(principal.name)}${detail ? ` <span class="muted small">${escapeHTML(detail)}</span>` : ""}`;
}

/**
 * Who a page or folder is shared with, with Remove, and a form to share it with a person by email or
 * an agent of the caller's, for its admins. Someone who cannot publish shares as viewer only.
 */
function sharePanel(caller: Caller, base: string, grants: GrantSummary[], agents: Principal[], type: "artifact" | "project", general = ""): string {
  const items = grants
    .map(
      (grant) => `<li><span>${principalLabel(grant.principal)} · ${ROLE_LABELS[grant.role]}${grant.expires_at ? ` <span class="muted small">until ${escapeHTML(grant.expires_at.slice(0, 10))}</span>` : ""}</span>
<form method="post" action="${escapeHTML(base)}/unshare"><input type="hidden" name="principal_id" value="${escapeHTML(grant.principal.id)}"><button class="quiet danger" type="submit">Remove</button></form></li>`
    )
    .join("");
  const live = agents.filter((agent) => !agent.disabled_at);
  const agentChoice = live.length
    ? `<select name="principal_id" aria-label="Or one of your agents"><option value="">or one of your agents</option>${live.map((agent) => `<option value="${escapeHTML(agent.id)}">${escapeHTML(agent.name)}</option>`).join("")}</select>`
    : "";
  const note = type === "project" ? "A role on a folder reaches everything filed inside it, and the folders inside it." : "Each person or agent gets the role you pick.";
  const count = grants.length;
  return `<details class="menu"><summary class="button primary">Share${count ? ` (${count})` : ""}</summary><div class="share">
${general}<h3>People and agents</h3>
<form class="add" method="post" action="${escapeHTML(base)}/share"><input type="email" name="email" placeholder="Email address" aria-label="Email address">${agentChoice}
<select name="role" aria-label="Role">${roleOptions(shareCeiling(caller, type, "admin") ?? "viewer")}</select><button class="primary" type="submit">Share</button></form>
${items ? `<ul>${items}</ul>` : `<p class="small muted">Not shared with anyone yet.</p>`}<p class="small muted">${note}</p></div></details>`;
}

/** The person or agent a share form names: an email, or one of the caller's agents. */
function sharedWith(form: FormData): PrincipalRef {
  const email = String(form.get("email") ?? "").trim();
  const id = String(form.get("principal_id") ?? "");
  if (email && id) throw badRequest("Give an email address or pick one of your agents, not both");
  return parsePrincipalRef(email ? { email } : id ? { principal_id: id } : {});
}

/** Whom a share or unshare form of a page or folder names: sharedWith's, or the grant a Remove button names. */
function sharee(form: FormData, removing: boolean): PrincipalRef {
  return removing ? { principal_id: String(form.get("principal_id") ?? "") } : sharedWith(form);
}

/** What a tab whose migration is not applied says instead of its pages; the trash says its own. */
const OFF_TABS: Partial<Record<Tab, string>> = {
  favorites: "Favorites are not enabled yet.",
  watching: "Subscriptions are not enabled yet.",
  knowledge: "The knowledge base is not enabled yet.",
  templates: "Templates are not enabled yet."
};

const EMPTY_TABS: Record<Exclude<Tab, "mine">, string> = {
  recent: "No artifacts to show yet.",
  shared: "Nothing is shared with you yet.",
  org: "Nothing is shared in your team yet.",
  public: "Nothing in your team is public yet.",
  favorites: "Nothing starred yet.",
  watching: "You are not watching anything yet.",
  knowledge: "No knowledge entries yet.",
  templates: "No templates yet.",
  trash: "Nothing in the trash.",
  activity: "Nothing yet.",
  reviews: "Nothing waits for review."
};

/**
 * Pages whose text or title matches, best first, then on the first page the titles holding the query
 * that search missed, as the box found before search: a match inside a word, or a page the index has
 * not reached yet.
 */
async function searchGallery(config: Config, caller: Caller, listed: Omit<ListOptions, "query">, query: string): Promise<{ items: GalleryItem[]; next_cursor: string | null }> {
  const [found, titled] = await Promise.all([
    searchArtifactsWithAccess(config, caller, { ...listed, query: parseQuery(query, "all") }),
    listed.cursor ? null : listArtifactsWithAccess(config, caller, { ...listed, query })
  ]);
  const ids = new Set(found.items.map((item) => item.artifact.id));
  return { items: [...found.items, ...(titled?.items.filter((item) => !ids.has(item.artifact.id)) ?? [])], next_cursor: found.next_cursor };
}

function eventItem(event: FeedEvent): string {
  const href = event.artifact_id ? `/a/${event.artifact_id}${event.comment_id ? `#c-${event.comment_id}` : ""}` : event.project_id ? projectHref(event.project_id) : null;
  const summary = escapeHTML(event.summary);
  return `<li><p>${href ? `<a href="${escapeHTML(href)}">${summary}</a>` : summary}</p><p class="small muted">${relativeTime(event.at)}${event.actor.external ? ' · <span class="badge badge-external">External</span>' : ""}</p></li>`;
}

/** The Activity tab: what happened, newest first, to what the viewer watches, or with Everything to what it can see, in the folder in view. */
async function activityView(config: Config, caller: Caller, url: URL, current: Project | null, tabs: string, here: (params: Record<string, string>) => string): Promise<string> {
  const [audited, subscribing] = await Promise.all([recordsAudit(config.store), subscriptionsEnabled(config)]);
  const scope: FeedScope = subscribing && url.searchParams.get("scope") !== "visible" ? "subscribed" : "visible";
  const before = Number(url.searchParams.get("before"));
  const recent = audited
    ? await recentEvents(config, caller, {
        scope,
        before: Number.isSafeInteger(before) && before > 0 ? before : undefined,
        resource: current ? { type: "project", id: current.id } : undefined,
        limit: 50
      })
    : null;
  const choices = FEED_SCOPES.map((option) => `<option value="${option}"${option === scope ? " selected" : ""}>${option === "subscribed" ? "Watching" : "Everything"}</option>`).join("");
  const scopes = subscribing
    ? `<form class="inline" method="get" action="/"><input type="hidden" name="tab" value="activity">${current ? `<input type="hidden" name="project" value="${escapeHTML(current.id)}">` : ""}
<select name="scope" aria-label="Show">${choices}</select><button class="sm" type="submit">Apply</button></form>`
    : "";
  const empty = !recent
    ? "Activity is not enabled yet."
    : url.searchParams.has("before")
      ? "Nothing older here."
      : scope === "subscribed"
        ? "Nothing yet. Watch a page or folder to follow it here."
        : EMPTY_TABS.activity;
  const list = recent?.events.length ? `<ol class="events">${recent.events.map(eventItem).join("")}</ol>` : `<div class="empty">${empty}</div>`;
  const kept: Record<string, string> = scope === "visible" && subscribing ? { scope } : {};
  const older = recent?.older ? `<a class="next" href="${escapeHTML(here({ tab: "activity", ...kept, before: String(recent.older) }))}">Older →</a>` : "";
  return `${scopes ? `<div class="toolbar">${scopes}</div>` : ""}\n${list}\n${older}`;
}

const REVIEW_STATES: Record<ReviewStatus, string> = { pending: "Waiting", approved: "Approved", rejected: "Rejected", superseded: "Replaced" };
const REVIEW_BADGES: Record<ReviewStatus, string> = { pending: "org", approved: "template", rejected: "down", superseded: "private" };

function reviewBadge(review: ReviewRequestSummary): string {
  const [label, kind] = review.outdated ? ["Outdated", "private"] : [REVIEW_STATES[review.status], REVIEW_BADGES[review.status]];
  return `<span class="badge badge-${kind}">${label}</span>`;
}

/** What a request changes, in a line: "Publish v3, public", "Make public", "Share with Ben as editor". */
function reviewChange(review: ReviewRequestSummary): string {
  const reach = (visibility: Visibility | null) => (visibility === "org" ? "visible to its team" : visibility === "public" ? "public" : "private");
  if (review.change === "publish") return `Publish v${review.version}, ${reach(review.visibility)}`;
  if (review.change === "visibility") return `Make v${review.version} ${reach(review.visibility)}`;
  return review.share ? `Share with ${escapeHTML(review.share.principal.name)} as ${ROLE_LABELS[review.share.role].toLowerCase()}` : "Share";
}

function reviewCard(review: ReviewRequestSummary): string {
  return `<li class="card">
<h3><a href="/reviews/${escapeHTML(review.id)}">${escapeHTML(review.title)}</a></h3>
<p>${reviewChange(review)}</p>
<div class="meta">${reviewBadge(review)}<span>asked by ${escapeHTML(review.requested_by.name)}</span><span>·</span>${relativeTime(review.created_at)}</div>
</li>`;
}

/** The Reviews tab: the changes waiting for the viewer, or asked by them or their agents, in the folder in view. */
async function reviewsView(config: Config, caller: Caller, url: URL, current: Project | null, tabs: string, here: (params: Record<string, string>) => string): Promise<string> {
  if (!(await reviewsEnabled(config))) return `<div class="empty">Reviews are not enabled yet.</div>`;
  const status = url.searchParams.get("status") === "all" ? "all" : "pending";
  const artifactID = url.searchParams.get("artifact") || undefined;
  const { requests, next_cursor } = await listReviewRequests(config, caller, {
    status,
    scope: "all",
    projectID: current?.id,
    artifactID,
    limit: 48,
    cursor: url.searchParams.get("cursor") ?? undefined
  });
  const kept = { tab: "reviews", ...(status === "all" ? { status } : {}), ...(artifactID ? { artifact: artifactID } : {}) };
  const filter = `<form class="inline" method="get" action="/"><input type="hidden" name="tab" value="reviews">${current ? `<input type="hidden" name="project" value="${escapeHTML(current.id)}">` : ""}${artifactID ? `<input type="hidden" name="artifact" value="${escapeHTML(artifactID)}">` : ""}
<select name="status" aria-label="Show"><option value="pending">Waiting</option><option value="all"${status === "all" ? " selected" : ""}>All</option></select><button type="submit">Apply</button></form>`;
  const list = requests.length ? `<ul class="grid">${requests.map(reviewCard).join("")}</ul>` : `<div class="empty">${status === "pending" ? EMPTY_TABS.reviews : "No review requests yet."}</div>`;
  const older = next_cursor ? `<a class="next" href="${escapeHTML(here({ ...kept, cursor: next_cursor }))}">Older →</a>` : "";
  return `<div class="toolbar">${filter}</div>\n${list}\n${older}`;
}

/** Who and what asked for review: "its key: Public pages · Reports: Every publish". */
async function reviewReasonsLine(config: Config, review: ReviewRequestSummary): Promise<string> {
  const projects = new Map((await getLiveProjects(config, [...new Set(review.reasons.flatMap((reason) => (reason.project_id ? [reason.project_id] : [])))])).map((project) => [project.id, pathOfProject(project)]));
  return review.reasons
    .map((reason) => `${reason.by === "key" ? "its key" : escapeHTML(projects.get(reason.project_id ?? "") ?? "a folder")}: ${REVIEW_LABELS[reason.kind]}`)
    .join(" · ");
}

/** A review request: what it changes and why it waits, its files to look at when it holds any, and Approve and Reject for whoever may. */
async function reviewPage(config: Config, caller: Caller, id: string): Promise<Response> {
  const review = await getReviewRequest(config, caller, id);
  const base = `/reviews/${escapeHTML(review.id)}`;
  const preview = review.preview && review.status === "pending" ? reviewContentURL(config, await mintReviewToken(config, review.id, caller.principal.id)) : null;
  const page = review.resource_type === "artifact" && !(review.change === "publish" && review.version === 1) ? `/a/${escapeHTML(review.resource_id)}` : null;
  const links = [
    preview ? `<a class="button" href="${escapeHTML(preview)}" target="_blank" rel="noopener noreferrer">Open full page</a>` : "",
    page ? `<a class="button" href="${page}${review.change === "visibility" ? `?v=${review.version}` : ""}">${review.change === "visibility" ? `Open v${review.version}` : "Current page"}</a>` : ""
  ].join("");
  const form = review.can_decide
    ? `<form class="stacked" method="post" action="${base}"><label>Note <textarea name="note" rows="2" maxlength="${MAX_NOTE}" placeholder="Optional, for whoever asked"></textarea></label>
<p class="inline">${review.outdated ? "" : '<button class="primary" name="decision" value="approve" type="submit">Approve</button>'}<button class="danger" name="decision" value="reject" type="submit">Reject</button></p></form>`
    : "";
  const decided = review.decided_by
    ? `<p class="small muted">${REVIEW_STATES[review.status]} by ${escapeHTML(review.decided_by.name)} ${relativeTime(review.decided_at ?? review.created_at)}</p>${review.note ? `<p>${escapeHTML(review.note)}</p>` : ""}`
    : review.status === "superseded"
      ? '<p class="small muted">A newer request replaced it.</p>'
      : review.outdated
        ? '<p class="small muted">The page changed since it was asked, so it can only be rejected.</p>'
        : "";
  const asked = `${review.requested_by.kind === "user" ? "" : `${review.requested_by.kind} `}${escapeHTML(review.requested_by.name)}${review.key ? ` · key ${escapeHTML(review.key.name ?? review.key.id)}` : ""} · ${relativeTime(review.created_at)}`;
  const facts = `<span class="muted small">${reviewChange(review)} · asked by ${asked} · ${await reviewReasonsLine(config, review)}</span>`;
  if (preview) {
    const decide = form ? `<details class="menu"><summary class="button primary">Decide</summary><div>${form}</div></details>` : "";
    const body = `<section class="bar">
<div class="title"><h1 title="${escapeHTML(review.title)}">${escapeHTML(review.title)}</h1>${reviewBadge(review)}
${facts}</div>
<div class="actions">${decide}${links}</div></section>
<div class="stage">${artifactFrame(preview, review.title)}</div>`;
    return htmlResponse(layout({ title: review.title, caller, body, bodyClass: "viewer", returnPath: base }));
  }
  const body = `<main>
<p class="kicker"><a href="/?tab=reviews">Reviews</a></p>
<h1>${escapeHTML(review.title)}</h1>
<p>${reviewBadge(review)} ${facts}</p>
${links ? `<p class="inline">${links}</p>` : ""}
${decided}${form}
</main>`;
  return htmlResponse(layout({ title: review.title, caller, body, returnPath: base }));
}

type GalleryPage = { items: GalleryItem[]; templates: Template[]; next_cursor: string | null };

/** One page of a tab: Templates' templates by title, or a tab's pages, found by what they say when `searching`. */
async function galleryPage(config: Config, caller: Caller, tab: Tab, listed: Omit<ListOptions, "query">, query: string, searching: boolean): Promise<GalleryPage> {
  const { projectID, cursor, limit } = listed;
  if (tab === "templates") return { items: [], ...(await listTemplates(config, caller, { query: query || undefined, projectID, cursor, limit })) };
  const found = searching ? await searchGallery(config, caller, listed, query) : await listArtifactsWithAccess(config, caller, { ...listed, query: query || undefined });
  return { templates: [], ...found };
}

async function gallery(config: Config, caller: Caller, url: URL): Promise<Response> {
  const tab = TABS.find((entry) => entry.tab === url.searchParams.get("tab")) ?? TABS[0];
  const query = url.searchParams.get("q")?.trim() ?? "";
  const projectID = url.searchParams.get("project") || undefined;
  const cursor = url.searchParams.get("cursor") ?? undefined;
  const [projectsOn, trashOn, favoritesOn, templatesOn, indexed, knowledgeOn, webhooksOn, viewsOn, watchingOn] = await Promise.all([
    projectsEnabled(config),
    recordsTrash(config.store),
    favoritesEnabled(config),
    tab.tab === "templates" ? templatesEnabled(config) : false,
    textIndexed(config.store),
    tab.tab === "knowledge" ? knowledgeEnabled(config.store) : false,
    projectID ? webhooksEnabled(config) : false,
    recordsViews(config.store),
    tab.tab === "watching" ? subscriptionsEnabled(config) : false
  ]);
  // list_templates lists newest first only, so the Templates tab has no order to pick. Most viewed waits for migration 0018,
  // and nothing in the trash has views to rank.
  const offered = LIST_SORTS.filter((option) => option !== "views" || (viewsOn && tab.tab !== "trash"));
  const sort = (tab.tab === "templates" ? undefined : offered.find((entry) => entry === url.searchParams.get("sort"))) ?? (tab.tab === "recent" || tab.tab === "shared" ? "recent" : "updated");
  const off =
    tab.tab === "trash" ? !trashOn : tab.tab === "favorites" ? !favoritesOn : tab.tab === "watching" ? !watchingOn : tab.tab === "knowledge" ? !knowledgeOn : tab.tab === "templates" && !templatesOn;
  const strip = projectsOn && !projectID && !cursor && !off && (tab.tab === "shared" || tab.tab === "favorites") ? tab.tab : null;
  // A starred folder opens on everything in it, not only what was starred there.
  const scoped = tab.tab === "favorites" && projectID ? { scope: "all" as const } : tab.listed;
  const listed = scoped && { ...scoped, sort, projectID, limit: 48, cursor };
  // Until migration 0017 is applied the box searches titles, as list_artifacts' query does, and so does a query search refuses.
  const searching = tab.tab !== "templates" && indexed && query.length <= MAX_QUERY && searchWords(query).length > 0;
  // listArtifacts and searchArtifacts refuse a folder the caller cannot see; the tree almost always holds the one in view.
  const [page, outline, grants, sharers] = await Promise.all([
    off || !listed ? { items: [], templates: [], next_cursor: null } : galleryPage(config, caller, tab.tab, listed, query, searching).then((page) => withOpenComments(config, caller, page, tab.tab !== "trash")),
    listProjectOutline(config, caller, { starred: favoritesOn }),
    heldGrants(config, caller),
    tab.tab === "shared" || tab.tab === "recent" ? sharersOf(config, caller) : null
  ]);
  const current = projectID ? (outline.projects.find((project) => project.id === projectID) ?? (await assertVisibleProject(config, caller, projectID, true))) : null;
  const access = current ? accessTo(caller, projectResource(current), grants) : null;
  const home = caller.viewer.organizationID;
  // A folder of another organization takes nothing new from the caller, as publishing does not.
  const creates = current
    ? current.organization_id === home && allows(caller, access, "file")
    : home !== null && allows(caller, accessTo(caller, { type: "org", id: home }, grants), "file");
  const sharing = current !== null && grants.enabled && allows(caller, access, "share");
  const reviews = current && current.review !== undefined && !projectResource(current).general && caller.principal.kind === "user" && allows(caller, access, "manage");
  const [shares, agents, watching, analytics, reviewMenu] = await Promise.all([
    current && sharing ? listGrants(config, caller, "project", current.id) : null,
    sharing ? listSponsoredAgents(config.store, caller.principal.id) : null,
    current ? subscriptionOf(config, caller.principal.id, "project", current.id) : null,
    current && allows(caller, access, "analytics", projectResource(current), grants) && (await recordsViews(config.store)) ? analyticsOfProject(config, current, lastDays(PANEL_DAYS)) : null,
    current && reviews ? folderReviewMenu(config, current) : ""
  ]);
  const share = current && shares && agents ? sharePanel(caller, `/projects/${current.id}`, shares.grants, agents, "project") : "";
  // Before roles a folder's creator opens only the pages that are not private, and their own.
  const ownOrShared = (artifact: ViewedArtifact) => artifact.visibility !== "private" || artifact.owner_id === caller.principal.id;
  const folderOwner = access?.via === "owner";
  const folderReaders = current && analytics && folderOwner && (await analyticsReadersEnabled(config)) ? await analyticsReaders(config, "project", current.id) : null;
  const projectPanel = analytics
    ? `<details class="menu"><summary class="button icon" aria-label="Analytics" data-tip="Analytics">${icon("chart")}</summary><div class="analytics"><p class="small muted">Last ${PANEL_DAYS} days, folders inside included</p>
${analyticsAudience(`/projects/${current?.id ?? ""}`, folderOwner, folderReaders)}${panelBody(analytics, bars("Most viewed", pageRows(grants.enabled ? analytics.artifacts : analytics.artifacts.filter(ownOrShared), () => true)), bars("Top links", linkRows(analytics)))}</div></details>`
    : "";
  const back = `${url.pathname}${url.search}`;
  const context: CardContext = { tab: tab.tab, back, stars: favoritesOn, sharers };
  // The tree's folders are the ones the viewer sees; the strip shows those it starred, or holds a grant on that someone else made.
  const stripped = outline.projects.filter((project) =>
    strip === "favorites" ? Boolean(project.favorite) : strip === "shared" && project.created_by !== caller.principal.id && grants.roles.has(grantKey("project", project.id))
  );
  const arranged = arrangeFolders(
    stripped.map((project) => ({ project, access: accessTo(caller, projectResource(project), grants) })),
    query,
    sort
  );
  const commentsMode =
    current && current.comments_mode !== undefined && !projectResource(current).general && allows(caller, access, "manage")
      ? `<details class="menu"><summary class="button">Comments</summary><div><h3>Who can comment</h3><form class="inline comments-mode" method="post" action="/projects/${escapeHTML(current.id)}/comments">
<select name="comments_mode" aria-label="Who can comment on what this folder holds">${modeOptions(current.comments_mode ?? null, "As its parent folder or team")}</select>
<button type="submit">Save</button></form><p class="small muted">Applies to pages in this folder that don't set their own.</p></div></details>`
      : "";
  const here = (params: Record<string, string>) => `/?${new URLSearchParams({ ...params, ...(current ? { project: current.id } : {}) })}`;
  // Switching tabs keeps the search and the order.
  const kept = { ...(query ? { q: query } : {}), ...(sort === "updated" ? {} : { sort }) };
  const tabs = TABS.map((entry) => `<a href="${escapeHTML(here({ tab: entry.tab, ...(entry.listed ? kept : {}) }))}"${entry === tab ? ' class="on"' : ""}>${entry.label}</a>`).join("");
  const nextURL = page.next_cursor ? here({ tab: tab.tab, ...kept, cursor: page.next_cursor }) : null;
  const empty = off
    ? tab.tab === "trash"
      ? `<div class="empty"><p>The trash is not enabled yet.</p><p>What you delete until then is kept, and shows here once it is.</p></div>`
      : `<div class="empty">${OFF_TABS[tab.tab]}</div>`
    : query
      ? `<div class="empty">No artifacts match “${escapeHTML(query)}”.</div>`
      : current
        ? `<div class="empty">Nothing in ${escapeHTML(current.name)} here yet.</div>`
        : tab.tab !== "mine"
          ? `<div class="empty">${EMPTY_TABS[tab.tab]}</div>`
          : caller.canPublish
            ? `<div class="empty"><p>Nothing published yet.</p><p>Connect an agent with a key from <a href="/agents">Agents</a>, then ask it to publish a page; it lands here, private to you until you share it.</p></div>`
            : `<div class="empty"><p>Nothing here yet.</p><p>Pages published for you land here, private to you until you share them.</p></div>`;
  const choices = tab.tab === "templates" && caller.canPublish ? forkChoices(caller, grants, outline.projects, projectsOn) : null;
  // A template folder opens on the tab that lists its pages, as a page's folder does on the viewer.
  const pagesTab = (projectID: string): Tab => {
    const folder = outline.projects.find((project) => project.id === projectID);
    const via = folder ? accessTo(caller, projectResource(folder), grants)?.via : undefined;
    return via === "owner" ? "mine" : via === "direct" || via === "project" ? "shared" : "org";
  };
  const card = (item: GalleryItem) => (tab.tab === "trash" ? trashCard(item.artifact) : artifactCard(item, context));
  const cards = tab.tab === "templates" ? page.templates.map((template) => templateCard(template, choices, context, pagesTab)) : page.items.map(card);
  const searchLabel = indexed && tab.tab !== "templates" ? "Search pages and titles" : "Search titles";
  const sorts = offered.map((option) => `<option value="${option}"${option === sort ? " selected" : ""}>${SORT_LABELS[option]}</option>`).join("");
  const toolbar =
    tab.tab === "reviews"
      ? await reviewsView(config, caller, url, current, tabs, here)
      : !tab.listed
    ? await activityView(config, caller, url, current, tabs, here)
    : `<div class="toolbar">
<form class="inline" method="get" action="/" role="search"><input type="hidden" name="tab" value="${tab.tab}">${current ? `<input type="hidden" name="project" value="${escapeHTML(current.id)}">` : ""}<input type="search" name="q" maxlength="${MAX_QUERY}" placeholder="${searchLabel}" value="${escapeHTML(query)}" aria-label="${searchLabel}">
${tab.tab === "templates" ? "" : `<select name="sort" aria-label="Sort by">${sorts}</select>`}<button type="submit">Apply</button></form>${cards.length ? `<span class="small muted">${countOf(cards.length, "item")}${nextURL ? "+" : ""}</span>` : ""}</div>
${folderStrip(arranged, context)}
${cards.length ? `<ul class="grid">${cards.join("")}</ul>` : arranged.length ? "" : empty}
${nextURL ? `<a class="next" href="${escapeHTML(nextURL)}">${searching ? "More results" : sort === "title" || sort === "views" ? "Next" : "Older"} →</a>` : ""}`;
  const star = current && favoritesOn ? starForm(`/projects/${current.id}/favorite`, Boolean(current.favorite), current.name, back, true) : "";
  const watch = current && watching !== null ? watchForm(`/projects/${current.id}/watch`, watching, current.name, back) : "";
  const hooks = current && webhooksOn && allows(caller, access, "webhooks") ? `<a class="button" href="/projects/${escapeHTML(current.id)}/webhooks">Webhooks</a>` : "";
  // An import lands where a publish would: in the folder in view, for whoever may publish there, else in General.
  const imports = caller.canPublish && tab.tab !== "trash" && (!current || allows(caller, access, "publish")) ? importMenu(current?.id ?? null) : "";
  const actions = `${imports}${current ? `${commentsMode}${reviewMenu}${star}${watch}${hooks}${projectPanel}${share}` : ""}`;
  const heading = `<div class="page-head"><div>${current ? breadcrumb(current, tab.tab) : ""}<h1>${escapeHTML(current ? current.name : tab.label)}</h1></div>
${actions ? `<div class="actions">${actions}</div>` : ""}</div>`;
  const body = `<main>
<div class="gallery"><div class="side"><nav class="views" aria-label="Views">${tabs}</nav>${projectsOn ? folders(outline, current, tab.tab, creates) : ""}</div>
<section>${heading}
${toolbar}</section></div>
</main>`;
  return htmlResponse(layout({ title: "Gallery", caller, body, active: "gallery" }));
}

/** What a folder asks a person to approve first, for its admins to change; what folders above it ask stays. */
async function folderReviewMenu(config: Config, folder: Project): Promise<string> {
  const above = await folderReviewKinds(config, folder.chain.slice(0, -1));
  const inherited = above.length ? `<p class="small muted">Folders above also ask: ${above.map((kind) => REVIEW_LABELS[kind]).join(", ")}.</p>` : "";
  return `<details class="menu"><summary class="button">Review</summary><div><form method="post" action="/projects/${escapeHTML(folder.id)}/review">
${reviewChoices("review", storedReviewKinds(folder.review))}${inherited}<button type="submit">Save</button></form></div></details>`;
}
/**
 * Staff see each version's whole record, which apart from the surface, and for an import where and when the page was
 * fetched, is only what the publisher reported.
 */
function howItWasMade(versions: VersionSummary[], viewing: number): string {
  const items = versions
    .map((entry) => {
      const provenance = entry.provenance ?? {};
      const link = (href: string | undefined, label: string) =>
        href ? `<a href="${escapeHTML(href)}" target="_blank" rel="noopener noreferrer">${label}</a>` : null;
      const fetched = link(provenance.fetched_url, "fetched");
      const facts = [
        entry.surface ? SURFACE_LABELS[entry.surface] : null,
        provenance.agent ? `agent ${escapeHTML(provenance.agent)}` : null,
        provenance.channel ? `channel ${escapeHTML(provenance.channel)}` : null,
        provenance.model ? `model ${escapeHTML(provenance.model)}` : null,
        provenance.session_id ? `session ${escapeHTML(provenance.session_id)}` : null,
        link(provenance.conversation_url, "conversation"),
        link(provenance.source_url, "source"),
        fetched && provenance.fetched_at ? `${fetched} ${escapeHTML(utcStamp(provenance.fetched_at))}` : fetched
      ].filter(Boolean);
      const heading = `v${entry.version} · ${relativeTime(entry.created_at)}`;
      return `<li><div class="made"><span${entry.version === viewing ? ' class="current"' : ""}>${heading}</span><br><span class="small">${facts.length ? facts.join(" · ") : '<span class="muted">nothing recorded</span>'}</span></div></li>`;
    })
    .join("");
  return `<details class="menu"><summary class="button">How it was made</summary><div><p class="small muted">The surface, and for an import where and when the page was fetched, are recorded by String Artifacts; the rest is as reported by the publisher.</p><ol>${items}</ol></div></details>`;
}

/** Where a fork came from, for whoever can open it; `linked` is off inside the versions menu, whose entries are links already. */
function forkedFrom(forked: ForkedFrom, linked: boolean): string {
  if (!forked.url) return "forked from a page you cannot open";
  const source = `${escapeHTML(forked.title)} v${forked.version}`;
  return `forked from ${linked ? `<a href="${escapeHTML(forked.url)}">${source}</a>` : source}`;
}

/** Publishes `version` again as the next one, unless the artifact moved past `current` meanwhile. */
function restoreForm(id: string, version: number, current: number, label: string): string {
  return `<form method="post" action="/a/${escapeHTML(id)}/versions/${version}/restore"><input type="hidden" name="expected_version" value="${current}"><button type="submit">${label}</button></form>`;
}

/** Where a version's files are, which a version restoring it shares. */
const prefixOf = (versions: VersionEntry[], version: number) => versions.find((entry) => entry.version === version)?.blobPrefix;

const versionOptions = (versions: VersionEntry[], selected: number) =>
  versions.map((entry) => `<option value="${entry.version}"${entry.version === selected ? " selected" : ""}>v${entry.version}</option>`).join("");

/**
 * Restore sits beside every version whose files the current version does not already serve, for
 * whoever may publish the artifact's next version.
 */
function versionsMenu(caller: Caller | null, access: Access, artifact: ArtifactRow, versions: VersionEntry[], viewing: number | null, compare: [number, number], steps = ""): string {
  const id = artifact.id;
  const current = artifact.current_version;
  const canRestore = caller !== null && allows(caller, access, "restore");
  const currentPrefix = prefixOf(versions, current);
  const items = versions
    .map((entry) => {
      const forked = entry.forked_from ? `<br><span class="muted small">${forkedFrom(entry.forked_from, false)}</span>` : "";
      // WHY: someone signed out gets a publisher's name alone, and a person mint-key made has none, so the label leaves it out rather than a blank.
      const who = entry.on_behalf_of ?? entry.published_by;
      const label = `v${entry.version}${who ? ` · ${escapeHTML(who)}` : ""}${entry.on_behalf_of ? ` <span class="muted">via ${escapeHTML(entry.published_by)}</span>` : ""} · ${relativeTime(entry.created_at)}${entry.message ? `<br><span class="muted small">${escapeHTML(entry.message)}</span>` : ""}${forked}`;
      const link =
        entry.version === viewing ? `<span class="current">${label}</span>` : `<a href="/a/${escapeHTML(id)}?v=${entry.version}">${label}</a>`;
      if (!canRestore || entry.blobPrefix === currentPrefix) return `<li>${link}</li>`;
      return `<li class="restorable">${link}${restoreForm(id, entry.version, current, "Restore")}</li>`;
    })
    .join("");
  const compareForm =
    versions.length > 1
      ? `<form class="compare" method="get" action="/a/${escapeHTML(id)}"><select name="diff" aria-label="Compare from">${versionOptions(versions, compare[0])}</select><span class="muted small">with</span><select name="diff" aria-label="Compare to">${versionOptions(versions, compare[1])}</select><button type="submit">Compare</button></form>`
      : "";
  return `<details class="menu"><summary class="button">Versions (${versions.length})</summary><div>${steps}${compareForm}<ol>${items}</ol></div></details>`;
}

/** The versions either side of the one in view, what it changed, and Restore for an older one whose files are not the current version's. */
function versionSteps(id: string, versions: VersionEntry[], viewing: number, current: number, canRestore: boolean): string {
  if (versions.length < 2) return "";
  const at = (version: number) => `/a/${escapeHTML(id)}${version === current ? "" : `?v=${version}`}`;
  const steps = [
    viewing > 1 ? `<a class="button" href="${at(viewing - 1)}" title="Previous version">‹ v${viewing - 1}</a>` : "",
    viewing < current ? `<a class="button" href="${at(viewing + 1)}" title="Next version">v${viewing + 1} ›</a>` : "",
    viewing > 1 ? `<a class="button" href="/a/${escapeHTML(id)}?diff=${viewing - 1}..${viewing}" title="What v${viewing} changed">Changes</a>` : "",
    canRestore && prefixOf(versions, viewing) !== prefixOf(versions, current) ? restoreForm(id, viewing, current, `Restore v${viewing}`) : ""
  ];
  return `<div class="steps">${steps.join("")}</div>`;
}

/** Edit mode's controls, which edit.js drives. */
function editBar(id: string, version: number): string {
  return `<div class="actions edit-bar" data-edit data-endpoint="/a/${escapeHTML(id)}/edit" data-version="${version}">
<span class="small muted" data-edit-status aria-live="polite">Editing needs JavaScript</span>
<span class="edit-part" data-edit-part hidden><button type="button" data-edit-pick="column" hidden>Column</button><button type="button" data-edit-pick="row" hidden>Row</button><button type="button" data-edit-pick="wider" hidden>Wider</button><button type="button" class="danger" data-edit-delete title="Delete (Delete or Backspace)">Delete</button></span>
<button type="button" data-edit-select aria-pressed="false" disabled>Select</button><button type="button" data-edit-step="undo" disabled>Undo</button><button type="button" data-edit-step="redo" disabled>Redo</button>
<a class="button primary" href="/a/${escapeHTML(id)}" data-edit-done>Done</a></div>`;
}

/** `?diff=1..3` from a link, or `?diff=1&diff=3` from the Compare form, which has no script to join its two fields. */
function parseDiffRange(values: string[]): [number, number] {
  const parts = values.length === 1 ? values[0].split("..") : values;
  const [from, to] = parts.map(Number);
  if (parts.length !== 2 || ![from, to].every((version) => Number.isInteger(version) && version > 0)) {
    throw badRequest("diff must be two version numbers, like 1..3");
  }
  return [from, to];
}

const STATUS_LABELS: Record<FileStatus, string> = { added: "Added", removed: "Removed", changed: "Changed", same: "Unchanged" };

const statusBadge = (status: FileStatus) => `<span class="status status-${status}">${STATUS_LABELS[status]}</span>`;

/** A line's text with its changed `span` marked, and the marker a last line without a newline gets. */
function lineHTML(line: DiffLine, span?: Span): string {
  const text = line.text.replace(/\r?\n$/, "");
  const marked =
    span && span[0] < span[1]
      ? `${escapeHTML(text.slice(0, span[0]))}<mark>${escapeHTML(text.slice(span[0], span[1]))}</mark>${escapeHTML(text.slice(span[1]))}`
      : escapeHTML(text);
  return `${marked}${line.text.endsWith("\n") ? "" : '<span class="eof">No newline at end of file</span>'}`;
}

const removedCell = (line: DiffLine, spans: Map<DiffLine, Span>) => `<td class="del"><del>${lineHTML(line, spans.get(line))}</del></td>`;
const addedCell = (line: DiffLine, spans: Map<DiffLine, Span>) => `<td class="ins"><ins>${lineHTML(line, spans.get(line))}</ins></td>`;

/** Every line in one column, after both its numbers. */
function unifiedTable(hunks: Hunk[], spans: Map<DiffLine, Span>): string {
  const rows: string[] = [];
  for (const hunk of hunks) {
    rows.push(`<tr class="hunk"><td class="num"></td><td class="num"></td><td>${escapeHTML(hunkHeader(hunk))}</td></tr>`);
    for (const line of hunk.lines) {
      if (line.kind === "removed") rows.push(`<tr><td class="num num-del">${line.from}</td><td class="num num-del"></td>${removedCell(line, spans)}</tr>`);
      else if (line.kind === "added") rows.push(`<tr><td class="num num-ins"></td><td class="num num-ins">${line.to}</td>${addedCell(line, spans)}</tr>`);
      else rows.push(`<tr><td class="num">${line.from}</td><td class="num">${line.to}</td><td class="ctx">${lineHTML(line)}</td></tr>`);
    }
  }
  return `<table class="diff unified"><tbody>${rows.join("")}</tbody></table>`;
}

/**
 * Removed lines on the left, added on the right, paired row by row within each run of changes. Each side is its own
 * table that scrolls on its own, so a long line on one never pushes the other out of view; rows never wrap, so they line up.
 */
function splitPanes(hunks: Hunk[], spans: Map<DiffLine, Span>, labels: [string, string]): string {
  const left: string[] = [];
  const right: string[] = [];
  const side = (line: DiffLine | undefined) =>
    !line
      ? `<tr><td class="num none"></td><td class="none"></td></tr>`
      : line.kind === "removed"
        ? `<tr><td class="num num-del">${line.from}</td>${removedCell(line, spans)}</tr>`
        : `<tr><td class="num num-ins">${line.to}</td>${addedCell(line, spans)}</tr>`;
  for (const hunk of hunks) {
    left.push(`<tr class="hunk"><td class="num"></td><td>${escapeHTML(hunkHeader(hunk))}</td></tr>`);
    right.push(`<tr class="hunk"><td class="num"></td><td></td></tr>`);
    let removed: DiffLine[] = [];
    let added: DiffLine[] = [];
    const pairUp = () => {
      for (let index = 0; index < Math.max(removed.length, added.length); index++) {
        left.push(side(removed[index]));
        right.push(side(added[index]));
      }
      removed = [];
      added = [];
    };
    for (const line of hunk.lines) {
      if (line.kind === "removed") removed.push(line);
      else if (line.kind === "added") added.push(line);
      else {
        pairUp();
        left.push(`<tr><td class="num">${line.from}</td><td class="ctx">${lineHTML(line)}</td></tr>`);
        right.push(`<tr><td class="num">${line.to}</td><td class="ctx">${lineHTML(line)}</td></tr>`);
      }
    }
    pairUp();
  }
  const pane = (rows: string[], label: string) => `<div class="pane"><table class="diff split" aria-label="${label}"><tbody>${rows.join("")}</tbody></table></div>`;
  return `<div class="panes">${pane(left, labels[0])}${pane(right, labels[1])}</div>`;
}

function diffBody(diff: VersionDiff, split: boolean, labels: [string, string]): string {
  if (diff.note) return `<p class="note">${escapeHTML(diff.note)}</p>`;
  if (!diff.hunks?.length) return `<p class="note">No changes in this file.</p>`;
  const spans = pairedSpans(diff.hunks);
  return split ? splitPanes(diff.hunks, spans, labels) : `<div class="file-body">${unifiedTable(diff.hunks, spans)}</div>`;
}

/** A file's added and removed line counts, and five blocks green and red in their proportion, grey for a small change. */
function diffstat(added: number, removed: number): string {
  const total = added + removed;
  const filled = Math.min(5, total);
  let green = total ? Math.round((filled * added) / total) : 0;
  if (added && !green) green = 1;
  if (removed && green === filled) green = filled - 1;
  const blocks = (kind: string, count: number) => `<span class="${kind}"></span>`.repeat(count);
  return `<span class="added">+${added}</span><span class="removed">−${removed}</span><span class="blocks" aria-hidden="true">${blocks("b-add", green)}${blocks("b-del", filled - green)}${blocks("b-none", 5 - filled)}</span>`;
}

async function comparePage(config: Config, caller: Caller | null, id: string, url: URL): Promise<Response> {
  const [from, to] = parseDiffRange(url.searchParams.getAll("diff"));
  const split = url.searchParams.get("view") === "split";
  const [diff, versions] = await Promise.all([
    diffVersions(config, caller, id, from, to, url.searchParams.get("path") || ENTRY_FILE),
    listVersionEntries(config, caller, id)
  ]);
  const { artifact, change } = diff;
  const href = (path: string, inSplit = split) =>
    `/a/${escapeHTML(id)}?${escapeHTML(new URLSearchParams({ diff: `${from}..${to}`, path, ...(inSplit ? { view: "split" } : {}) }).toString())}`;
  const changed = diff.files.filter((file) => file.status !== "same");
  const unchanged = diff.files.filter((file) => file.status === "same");
  // Only the file in view is read line by line, so the totals are its counts only when it is the one file that changed.
  const counts = diff.hunks ? lineCounts(diff.hunks) : null;
  const totals = counts && changed.length === 1 && changed[0].path === change.path ? ` · <span class="added">+${counts.added}</span> <span class="removed">−${counts.removed}</span>` : "";
  const item = (file: FileChange) =>
    `<li><a href="${href(file.path)}"${file.path === change.path ? ' aria-current="page"' : ""}><span class="path">${escapeHTML(file.path)}</span>${statusBadge(file.status)}</a></li>`;
  const list =
    diff.files.length > 1
      ? `<nav class="file-list" aria-label="Files"><ul>${changed.map(item).join("")}</ul>${unchanged.length ? `<details${change.status === "same" ? " open" : ""}><summary>${countOf(unchanged.length, "unchanged file")}</summary><ul>${unchanged.map(item).join("")}</ul></details>` : ""}</nav>`
      : "";
  const size = (bytes: number | null) => (bytes === null ? "none" : formatBytes(bytes));
  const stat = counts && change.status !== "same" ? diffstat(counts.added, counts.removed) : diff.note ? `${size(change.bytes_from)} → ${size(change.bytes_to)}` : "";
  const view = (label: string, inSplit: boolean) => `<a href="${href(change.path, inSplit)}"${inSplit === split ? ' aria-current="page"' : ""}>${label}</a>`;
  const body = `<section class="bar">
<div class="title"><div class="title-line"><h1 title="${escapeHTML(artifact.title)}">${escapeHTML(artifact.title)}</h1>${visibilityBadge(artifact.visibility, caller?.principal.id === artifact.owner_id)}</div></div>
<div class="actions">${versionsMenu(caller, diff.access, artifact, versions, null, [from, to])}<a class="button primary" href="/a/${escapeHTML(id)}">Back to the page</a></div></section>
<main class="diff">
<form class="range" method="get" action="/a/${escapeHTML(id)}"><h2>Comparing</h2>
<select name="diff" aria-label="From version">${versionOptions(versions, from)}</select><span class="arrow" aria-hidden="true">→</span><select name="diff" aria-label="To version">${versionOptions(versions, to)}</select>${split ? '<input type="hidden" name="view" value="split">' : ""}
<button type="submit">Compare</button></form>
<div class="changes-head"><p class="summary">${changed.length ? `${countOf(changed.length, "file")} changed` : "No files changed"}${totals}</p>
<nav class="switch" aria-label="Diff view">${view("Unified", false)}${view("Split", true)}</nav></div>
<div class="changes${list ? " with-list" : ""}">${list}
<details class="file" open><summary><span class="path">${escapeHTML(change.path)}</span>${statusBadge(change.status)}<span class="diffstat">${stat}</span></summary>
${diffBody(diff, split, [`v${from}`, `v${to}`])}</details></div>
</main>`;
  return htmlResponse(layout({ title: `${artifact.title}: v${from} → v${to}`, caller, body, returnPath: `/a/${id}${url.search}` }));
}

const MODE_LABELS: Record<CommentsMode, string> = {
  off: "Nobody",
  org: "Members of its team",
  shared: "Members, and everyone it is shared with",
  link: "Everyone signed in who can open it"
};

/** The inherit option, with what it means now; with no organization, org lets in only the commenter role. */
function inheritedLabel(view: CommentsView): string {
  const name = view.artifact.organization_id === null ? "Default" : "As its folder";
  if (view.artifact.comments_mode) return name;
  const now = view.mode === "org" && view.artifact.organization_id === null ? "only people with the commenter role" : MODE_LABELS[view.mode].toLowerCase();
  return `${name} (${now})`;
}

/** The comments_mode options, `inherit` first; without an organization there are no members to let in. */
function modeOptions(selected: CommentsMode | null, inherit: string, organization = true): string {
  const modes = COMMENTS_MODES.filter((mode) => mode !== "org" || organization);
  return [`<option value="inherit"${selected ? "" : " selected"}>${escapeHTML(inherit)}</option>`, ...modes.map((mode) => `<option value="${mode}"${selected === mode ? " selected" : ""}>${MODE_LABELS[mode]}</option>`)].join("");
}

type CommentsOnPage = { view: CommentsView | null; open: Thread[]; more: boolean; resolved: Thread[]; moreResolved: boolean };

/** The threads a signed-in viewer sees beside the page; none, and no view, before migration 0014. */
async function commentsOn(config: Config, caller: Caller, artifact: ArtifactRow, access: Authorized): Promise<CommentsOnPage> {
  if (!(await commentsEnabled(config))) return { view: null, open: [], more: false, resolved: [], moreResolved: false };
  const view = commentsView(caller, artifact, access, await commentsModeOf(config, artifact));
  const [open, resolved] = await Promise.all([
    threadsOf(config, artifact.id, view.member, { status: "open", limit: 100 }),
    threadsOf(config, artifact.id, view.member, { status: "resolved", limit: 50 })
  ]);
  return { view, open: open.threads, more: open.next_cursor !== null, resolved: resolved.threads, moreResolved: resolved.next_cursor !== null };
}

function authorLine(author: CommentAuthor, at: string, version: number, viewing: number): string {
  const kind = author.kind === "user" ? "" : ` <span class="muted small">${author.kind}</span>`;
  const external = author.external ? ' <span class="badge badge-external">External</span>' : "";
  const other = version === viewing ? "" : ` · <span class="muted">on v${version}</span>`;
  return `<p class="who"><strong>${escapeHTML(author.name)}</strong>${kind}${external} · ${relativeTime(at)}${other}</p>`;
}

/** A thread with its replies and the controls its viewer may use: reply, resolve or reopen, delete. */
function threadItem(caller: Caller, view: CommentsView, thread: Thread, viewing: number, back: string): string {
  const base = `/a/${escapeHTML(view.artifact.id)}/comments/${escapeHTML(thread.id)}`;
  const resource = { ...artifactResource(view.artifact), comments: view.mode };
  const may = (author: CommentAuthor, change: "resolve" | "delete", othersReplied = false) =>
    allows(caller, view.access, commentAction(caller, author.id, change, othersReplied), resource, view.access.grants);
  const deletes = (author: CommentAuthor, othersReplied = false) => may(author, "delete", othersReplied);
  const remove = (commentID: string, label: string) =>
    `<form method="post" action="/a/${escapeHTML(view.artifact.id)}/comments/${escapeHTML(commentID)}/delete">${back}<button class="link danger" type="submit">${label}</button></form>`;
  const replies = thread.replies
    .map(
      (reply: Reply) => `<li class="reply" id="c-${escapeHTML(reply.id)}">${authorLine(reply.author, reply.created_at, reply.version, viewing)}<p class="body">${escapeHTML(reply.body)}</p>
${deletes(reply.author) ? remove(reply.id, "Delete") : ""}</li>`
    )
    .join("");
  const resolves = may(thread.author, "resolve");
  const actions = [
    resolves ? `<form method="post" action="${base}/${thread.resolved ? "reopen" : "resolve"}">${back}<button type="submit">${thread.resolved ? "Reopen" : "Resolve"}</button></form>` : "",
    deletes(thread.author, thread.replies.some((reply) => reply.author.id !== thread.author.id)) ? remove(thread.id, "Delete thread") : ""
  ].join("");
  const reply =
    view.canComment && !thread.resolved
      ? `<form class="reply-form" method="post" action="${base}/replies">${back}<textarea name="body" required rows="1" placeholder="Reply" aria-label="Reply"></textarea><button type="submit">Reply</button></form>`
      : "";
  // Internal threads never reach the page itself: its scripts are someone else's.
  const anchor = thread.anchor && !thread.internal ? ` data-anchor="${escapeHTML(JSON.stringify(thread.anchor))}"` : "";
  const quote = thread.quote ? `<blockquote>${escapeHTML(thread.quote.length > 280 ? `${thread.quote.slice(0, 280)}…` : thread.quote)}</blockquote>` : "";
  const pinned = thread.anchor && !thread.quote ? '<p class="muted small">Pinned on the page</p>' : "";
  const resolved = thread.resolved_by ? `<p class="muted small">Resolved by ${escapeHTML(thread.resolved_by.name)} ${relativeTime(thread.resolved_at ?? thread.updated_at)}</p>` : "";
  return `<li class="thread${thread.internal ? " internal" : ""}" id="c-${escapeHTML(thread.id)}" data-comment-id="${escapeHTML(thread.id)}"${anchor}>
${thread.internal ? '<span class="badge badge-internal">Internal</span>' : ""}${quote}${pinned}${authorLine(thread.author, thread.created_at, thread.version, viewing)}<p class="body">${escapeHTML(thread.body)}</p>
${replies ? `<ol class="replies">${replies}</ol>` : ""}${resolved}${reply}<div class="thread-actions">${actions}</div></li>`;
}

const openCount = (comments: CommentsOnPage) =>
  comments.open.length ? ` <span class="count">${comments.open.length}${comments.more ? "+" : ""}</span>` : "";

/** On a phone the panel sits under the page, so the bar links down to it. */
const commentsJump = (comments: CommentsOnPage) => `<a class="button comments-jump" href="#comments">Comments${openCount(comments)}</a>`;

/** The comments side panel: plain forms, which viewer.js only helps anchor. */
function commentsPanel(caller: Caller | null, comments: CommentsOnPage, viewing: number): string {
  const { view } = comments;
  if (!caller || !view) {
    return `<details class="comments" id="comments"><summary>Comments</summary><div class="comments-body"><p class="muted small">Comments are not enabled yet.</p></div></details>`;
  }
  const id = escapeHTML(view.artifact.id);
  const current = view.artifact.current_version;
  const back = viewing === current ? "" : `<input type="hidden" name="v" value="${viewing}">`;
  const settings = allows(caller, view.access, "moderate")
    ? `<form class="inline comments-mode" method="post" action="/a/${id}/comments/settings"><select id="comments-mode" name="comments_mode" aria-label="Who can comment">${modeOptions(view.artifact.comments_mode ?? null, inheritedLabel(view), view.artifact.organization_id !== null)}</select><button type="submit">Save</button></form>`
    : "";
  const internal =
    view.member && view.artifact.organization_id !== null
      ? '<label class="choice small" title="Only your team sees it"><input type="checkbox" name="internal" value="1"> Internal (team only)</label>'
      : "";
  const form = view.canComment
    ? `<form class="comment-new" method="post" action="/a/${id}/comments">${back}<input type="hidden" name="version" value="${viewing}"><input type="hidden" name="anchor" value="" data-anchor-field>
<p class="anchor-preview small" hidden><span data-anchor-text></span> <button class="link" type="button" data-anchor-clear>Clear</button></p>
<textarea name="body" required rows="3" placeholder="Comment on the page, or select text in it first" aria-label="New comment"></textarea>
<div class="comment-buttons">${internal}<button class="quiet sm" type="button" data-pin hidden>Pin to a spot</button><button class="primary" type="submit">Comment</button></div></form>`
    : `<p class="muted small">${view.mode === "off" ? "Comments are off on this page." : "Commenting here needs the commenter role; ask an admin of the page."}</p>`;
  const item = (thread: Thread) => threadItem(caller, view, thread, viewing, back);
  const open = comments.open.length
    ? `<ol class="threads">${comments.open.map(item).join("")}</ol>${comments.more ? `<p class="small muted">Showing the first ${comments.open.length} open threads.</p>` : ""}`
    : '<p class="muted small">No open comments.</p>';
  const resolved = comments.resolved.length
    ? `<details class="resolved"><summary>Resolved (${comments.resolved.length}${comments.moreResolved ? "+" : ""})</summary><ol class="threads">${comments.resolved.map(item).join("")}</ol>${comments.moreResolved ? `<p class="small muted">Showing the oldest ${comments.resolved.length}.</p>` : ""}</details>`
    : "";
  return `<details class="comments" id="comments" open><summary>Comments${openCount(comments)}</summary><div class="comments-body">
${settings}${form}${open}${resolved}</div></details>`;
}

/** When an entry was last verified, who holds a claim on it and what replaced it, with Mark verified and End claim for those who may. */
function entryMenu(caller: Caller | null, id: string, entry: EntryInfo, viewing: number, current: number, can: (action: Action) => boolean): string {
  const { verified, claim, superseded_by: replaced } = entry;
  const verifiedLine = verified
    ? `${relativeTime(verified.at)}${verified.by ? ` by ${escapeHTML(verified.by.name)}` : ""}${verified.version ? ` (v${verified.version})` : ""}`
    : "Never";
  const claimLine = claim ? `${escapeHTML(claim.holder.name)} until ${clock(claim.expires_at)}${claim.note ? `<br><span class="muted">${escapeHTML(claim.note)}</span>` : ""}` : "None";
  const replacement = replaced && (replaced.url ? `<a href="${escapeHTML(replaced.url)}">${escapeHTML(replaced.title)}</a>` : "something you cannot open");
  const verify =
    viewing === current && can("verify")
      ? `<form method="post" action="/a/${escapeHTML(id)}/entry/verify"><input type="hidden" name="version" value="${current}"><button type="submit">Mark verified</button></form>`
      : "";
  const end =
    claim && caller && (claim.holder.id === caller.principal.id || can("manage"))
      ? `<form method="post" action="/a/${escapeHTML(id)}/entry/release"><button type="submit">End claim</button></form>`
      : "";
  return `<details class="menu"><summary class="button">Entry</summary><div class="entry-facts"><dl class="terms">
<dt>Verified</dt><dd>${verifiedLine}${entry.stale ? ' <span class="badge badge-stale">Stale</span>' : ""}</dd>
<dt>Claim</dt><dd>${claimLine}</dd>${replacement ? `\n<dt>Superseded by</dt><dd>${replacement}</dd>` : ""}
</dl>${verify || end ? `<div class="entry-actions">${verify}${end}</div>` : ""}</div></details>`;
}

/** The bar's title: the page's name, badges and folder, and who published the version in view and how; `status` follows the badges. */
function pageTitle(summary: ArtifactSummary, artifact: ArtifactRow, version: VersionSummary, access: Access, isOwner: boolean, entry: EntryInfo | null = null, status = ""): string {
  const id = artifact.id;
  // WHY: as in the Versions menu, a publisher with no name is left out for someone signed out, with its "by", rather than a blank.
  const published = version.on_behalf_of ? `${escapeHTML(version.on_behalf_of)} via ${escapeHTML(version.published_by)}` : escapeHTML(version.published_by);
  const older = version.version === artifact.current_version ? "" : ` · <a href="/a/${escapeHTML(id)}">latest is v${artifact.current_version}</a>`;
  const made = [escapeHTML(madeLine(version)), summary.forked_from ? forkedFrom(summary.forked_from, true) : ""].filter(Boolean).join(" · ");
  return `<div class="title"><div class="title-line"><h1 title="${escapeHTML(summary.title)}">${escapeHTML(summary.title)}</h1>${summary.is_template ? templateBadge() : ""}${entry ? entryBadges(entry) : ""}${visibilityBadge(artifact.visibility, isOwner)}${status}</div>
<div class="byline">${pathLink(summary, isOwner ? "mine" : access.via === "direct" || access.via === "project" ? "shared" : "org")} <span class="muted small" data-version-line>v${version.version}${published ? ` by ${published}` : ""}${made ? ` · ${made}` : ""} · ${relativeTime(version.created_at)} · ${formatBytes(version.bytes)}${older}</span></div></div>`;
}

/** /a/<id>?edit: the page and the edit bar alone, its frame's view token carrying the edit flag. */
async function editPage(config: Config, caller: Caller, detail: ArtifactDetail & { access: Authorized }, isOwner: boolean): Promise<Response> {
  const { summary, artifact, access } = detail;
  const token = await mintViewToken(config, { artifactID: artifact.id, version: detail.version.version, viewerID: caller.principal.id, edit: true });
  const body = `<section class="bar">
${pageTitle(summary, artifact, detail.version, access, isOwner)}
${editBar(artifact.id, detail.version.version)}</section>
<div class="stage">
${artifactFrame(contentURL(config, token), summary.title)}
</div>
<script defer src="/ui/edit.js"></script>`;
  return htmlResponse(layout({ title: summary.title, caller, body, bodyClass: "viewer", returnPath: `/a/${artifact.id}` }));
}

const STATE_LABELS: Record<StateRule, string> = { editors: "Its editors", org: "Members of its team", viewers: "Everyone signed in who can open it" };

/** Who reads and saves the page's data, for its admins: plain selects, on or off, and how much it holds. */
function statePanel(config: Config, artifact: ArtifactRow, usage: StateUsage): string {
  const rules = stateRulesOf(artifact);
  const choices = STATE_RULES.filter((rule) => rule !== "org" || artifact.organization_id !== null);
  const select = (name: "read" | "write", label: string) =>
    `<label class="small">${label} <select name="${name}">${choices.map((rule) => `<option value="${rule}"${(rules?.[name] ?? "editors") === rule ? " selected" : ""}>${STATE_LABELS[rule]}</option>`).join("")}</select></label>`;
  const held = `${usage.documents} ${usage.documents === 1 ? "document" : "documents"}, ${formatBytes(usage.bytes)} of ${formatBytes(config.state.bytes)}`;
  return `<details class="menu"><summary class="button">Saved data</summary><div class="state-rules">
<form method="post" action="/a/${escapeHTML(artifact.id)}/state/settings">${select("read", "Who reads")}${select("write", "Who saves")}
<button class="primary" type="submit">${rules ? "Save" : "Turn on"}</button>${rules ? '<button name="enabled" value="false" type="submit">Turn off</button>' : ""}</form>
<p class="small muted">${rules ? held : "Off: the page saves nothing."}</p></div></details>`;
}

/** The version `?v=` names, or undefined for the current one. */
function requestedVersion(url: URL): number | undefined {
  const requested = url.searchParams.get("v");
  const version = requested === null ? undefined : Number(requested);
  if (version !== undefined && !Number.isInteger(version)) throw badRequest("v must be a version number");
  return version;
}

/** /a/<id>/source: what Copy contents copies, as plain text, so the app host never renders a page's bytes. */
async function sourceText(config: Config, caller: Caller | null, id: string, url: URL): Promise<Response> {
  const detail = await artifactVersion(config, caller, id, requestedVersion(url));
  const file = sourceFile(detail.files);
  if (!file) return errorPage(caller, 404, "This version has no text to copy");
  return new Response(await readFileBytes(config, detail, file.path), {
    headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "private, no-store" }
  });
}

function viewModeLink(url: URL, details = url.searchParams.has("details")): string {
  const target = new URL(url);
  if (details) target.searchParams.delete("details");
  else target.searchParams.set("details", "");
  return `<a class="button view-mode" href="${escapeHTML(target.pathname + target.search)}">${details ? "Full view" : "Artifact details"}</a>`;
}

/** `revealed` is a password a links form just made, which this page shows once. */
async function viewer(config: Config, caller: Caller | null, request: Request, id: string, url: URL, revealed: Revealed | null = null): Promise<Response> {
  if (url.searchParams.has("diff")) return comparePage(config, caller, id, url);
  const version = requestedVersion(url);
  const detail = await artifactVersion(config, caller, id, version, { starred: true });
  const { summary, artifact, access, reader } = detail;
  const isOwner = caller?.principal.id === artifact.owner_id;
  // What the controls offer is what the same check every action makes would allow.
  const can = (action: Action) => caller !== null && allows(caller, access, action);
  const viewing = detail.version.version;
  // Point edits change the current version's index.html, so only that version of a page offers them, and never an
  // entry's, whose index.html shows its source.
  const editable = viewing === artifact.current_version && can("edit") && !artifact.entry_format && detail.files.some(isEntryPage);
  if (caller && editable && url.searchParams.has("edit")) return editPage(config, caller, detail, isOwner);
  const sharing = can("share") && access.grants.enabled;
  const linking = can("links") && (await linksEnabled(config));
  const embedding = can("embed") && (await embedsEnabled(config));
  const viewerID = caller?.principal.id ?? null;
  // Before migration 0025 the row has no state columns, so nothing is on; after it, the admins set it.
  const stateColumns = artifact.state_read !== undefined;
  const saving = caller !== null && stateRulesOf(artifact) !== null;
  const [versions, comments, grant, outline, shares, agents, links, limits, stars, analytics, cloneInto, usage, watching, pending, entries, head] = await Promise.all([
    versionEntries(config, reader, artifact),
    caller ? commentsOn(config, caller, artifact, access) : null,
    recordView(config, request, caller, artifact, detail.version.version).then((viewID) => ({ artifactID: id, version: detail.version.version, viewerID, viewID })),
    caller && can("move") && artifact.organization_id !== null ? listProjectOutline(config, caller, { organizationID: artifact.organization_id }) : null,
    caller && sharing ? listGrants(config, caller, "artifact", id) : null,
    caller && sharing ? listSponsoredAgents(config.store, caller.principal.id) : null,
    linking ? linksOf(config, artifact) : null,
    linking ? limitsEnabled(config) : false,
    caller ? favoritesEnabled(config) : false,
    caller !== null && allows(caller, access, "analytics", artifactResource(artifact), access.grants) && (await recordsViews(config.store))
      ? analyticsOfArtifact(config, artifact, lastDays(PANEL_DAYS))
      : null,
    // Clone lands where a publish naming no project would, and the copy's own page moves it from there.
    caller?.canPublish ? defaultTarget(config, caller) : null,
    stateColumns && can("state_rules") ? stateUsage(config, id) : null,
    caller ? subscriptionOf(config, caller.principal.id, "artifact", id) : null,
    caller ? pendingFor(config, caller, id) : [],
    artifact.entry_format ? entriesOf(config, caller, [id]) : new Map<string, EntryInfo>(),
    // Sites that fetch a link's card hold no session, so only a signed-out visit to a public page needs one.
    caller === null && artifact.visibility === "public" ? cardOf(config, artifactURL(config, id, version), addressTarget(artifact, version ?? null)) : ""
  ]);
  const entry = entries.get(id) ?? null;
  const waiting = pending.length
    ? `<a class="badge badge-review" href="${escapeHTML(pending.length === 1 ? `/reviews/${pending[0].id}` : `/?tab=reviews&artifact=${id}`)}">Waiting for review${pending.length > 1 ? ` (${pending.length})` : ""}</a>`
    : "";
  const destinations = caller && outline ? outline.projects.filter((project) => allows(caller, accessTo(caller, projectResource(project), access.grants), "file")) : [];
  // Both tokens carry the view's id, so the frame and Open full page report to the one view.
  const fullToken = await mintViewToken(config, grant);
  // A viewer who may comment gets the page with the script that anchors comments, and a signed-in viewer of a page
  // whose saved state is on the one that reaches it; Open full page serves it as published.
  const annotate = comments?.view?.canComment === true;
  const frameToken = annotate || saving ? await mintViewToken(config, { ...grant, annotate, state: saving }) : fullToken;
  const frameURL = contentURL(config, frameToken);
  const bridgeKey = saving ? await stateBridgeKey(config, frameToken) : undefined;
  const fullPageURL = contentURL(config, fullToken);
  const steps = versionSteps(id, versions, viewing, artifact.current_version, can("restore"));
  const menu = versionsMenu(caller, access, artifact, versions, viewing, viewing > 1 ? [viewing - 1, viewing] : [1, 2], steps);
  // With no organization to record there is nobody to share org with, so it is not offered.
  const organization = caller ? recordedOrganization(caller, artifact) : artifact.organization_id;
  const choices = VISIBILITIES.filter((option) => option !== "org" || organization);
  const settings = can("visibility")
    ? `<h3>General access</h3><form class="inline" method="post" action="/a/${escapeHTML(id)}/settings">
<select name="visibility" aria-label="Visibility">${choices.map((option) => `<option value="${option}"${option === artifact.visibility ? " selected" : ""}>${VISIBILITY_CHOICES[option]}</option>`).join("")}</select>
<button type="submit">Save</button></form>`
    : "";
  const move = destinations.length
    ? `<details class="menu"><summary class="button">Move to…</summary><div><form class="inline" method="post" action="/a/${escapeHTML(id)}/move">
<select name="project_id" aria-label="Folder">${destinations.map((project) => folderOption(project, project.id === summary.project?.id)).join("")}</select>
<button class="primary" type="submit">Move</button></form></div></details>`
    : "";
  const share =
    caller && shares && agents
      ? sharePanel(caller, `/a/${id}`, shares.grants, agents, "artifact", settings)
      : settings
        ? `<details class="menu"><summary class="button primary">Share</summary><div class="share">${settings}</div></details>`
        : "";
  const linkMenu = links ? linksPanel(id, links, limits, revealed) : null;
  const embedMenu = embedding ? embedPanel(id, artifact.visibility === "public", summary.embed) : "";
  const stateMenu = usage ? statePanel(config, artifact, usage) : "";
  const clone = caller && cloneInto && allows(caller, accessTo(caller, cloneInto, access.grants), "fork") ? forkArtifactMenu(summary, "", "Clone", viewing) : "";
  const remove = can("delete")
    ? `<details class="menu"><summary class="button danger">Delete</summary><div class="confirm"><p class="small">Breaks the link at once. Its owner can restore it from the trash for ${dayCount(config.trashDays)}.</p>
<form method="post" action="/a/${escapeHTML(id)}/delete"><button class="solid-danger" type="submit">Delete “${escapeHTML(summary.title)}”</button></form></div></details>`
    : "";
  const report =
    artifact.visibility === "public" && (await abuseControlsMigrated(config))
      ? `<a class="report" href="/report/${escapeHTML(id)}">Report abuse</a>`
      : "";
  const more = [
    caller?.role === "staff" ? howItWasMade(versions, detail.version.version) : "",
    entry ? entryMenu(caller, id, entry, viewing, artifact.current_version, can) : "",
    linkMenu?.html ?? "",
    embedMenu,
    stateMenu,
    move,
    clone,
    report,
    remove ? `<hr>${remove}` : ""
  ]
    .filter(Boolean)
    .join("\n");
  const copy = sourceFile(detail.files)
    ? `<a class="button icon" href="/a/${escapeHTML(id)}/source?v=${viewing}" target="_blank" rel="noopener" aria-label="Copy contents" data-tip="Copy contents" data-copy-source>${icon("copy")}</a>`
    : "";
  const readers = analytics && access.via === "owner" && (await analyticsReadersEnabled(config)) ? await analyticsReaders(config, "artifact", id) : null;
  const showDetails = url.searchParams.has("details") || revealed !== null;
  const body = `${viewModeLink(url, showDetails)}<section class="bar">
${pageTitle(summary, artifact, detail.version, access, isOwner, entry, waiting)}
<div class="actions">
${comments ? commentsJump(comments) : ""}
${stars ? starForm(`/a/${id}/favorite`, summary.favorite, summary.title, `/a/${id}${url.search}`, true) : ""}
${watching !== null ? watchForm(`/a/${id}/watch`, watching, summary.title, `/a/${id}${url.search}`) : ""}
<span class="sep" aria-hidden="true"></span>
${menu}
${editable ? `<a class="button icon" href="/a/${escapeHTML(id)}?edit" aria-label="Edit text" data-tip="Edit text">${icon("pencil")}</a>` : ""}
${fullPageLink(fullPageURL)}
${analytics ? artifactAnalyticsPanel(analytics, analyticsAudience(`/a/${id}`, access.via === "owner", readers)) : ""}
${more ? `<details class="menu"${revealed ? " open" : ""}><summary class="button icon" aria-label="More actions" data-tip="More actions">${icon("more")}</summary><div class="menu-list">${more}</div></details>` : ""}
${share}
${copy}
</div></section>
<div class="stage">
${artifactFrame(frameURL, summary.title, saving ? `/a/${id}/state` : undefined, bridgeKey)}
${comments ? commentsPanel(caller, comments, viewing) : ""}
</div>${comments?.view || saving || linkMenu?.copies || copy ? `\n<script defer src="/ui/viewer.js"></script>` : ""}`;
  return htmlResponse(layout({ title: summary.title, caller, body, bodyClass: showDetails ? "viewer" : "viewer full-view", returnPath: `/a/${id}`, head }));
}

/** The Open Graph card of a link that opens for anyone; nothing for one that opens only for whoever is looking. */
async function cardOf(config: Config, link: string, target: Target): Promise<string> {
  const preview = await previewOf(config, { kind: "anyone" }, link, target);
  return preview.private ? "" : openGraphTags(config, preview);
}

/**
 * What a site fetching a link's card gets for a page that does not open for anyone, in place of a sign-in redirect:
 * the same "Private artifact" for a private page, an org one and a link that names nothing.
 */
function privateCard(config: Config, url: URL): Response {
  const link = `${config.appOrigin}${url.pathname}`;
  const body = `<main class="centered">
<img class="mark" src="/brand/string-mark.svg" alt="" width="64" height="64">
<h1>${PRIVATE_TITLE}</h1>
<p><a class="button primary" href="${escapeHTML(signInURL(`${url.pathname}${url.search}`))}">Sign in</a></p>
</main>`;
  const head = openGraphTags(config, privatePreview(link));
  return htmlResponse(layout({ title: PRIVATE_TITLE, caller: null, body, showSignIn: false, head }));
}

/** The days the analytics panels cover. */
const PANEL_DAYS = 30;

const count = (value: number) => (value >= 10_000 ? `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)}K` : value.toLocaleString("en-US"));

function duration(ms: number | null): string {
  if (ms === null) return "–";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

const stat = (label: string, value: string) => `<div class="stat"><span>${label}</span><b>${value}</b></div>`;

function stats(figures: ViewFigures): string {
  return `<div class="stats">${stat("Views", count(figures.views))}${stat("Unique viewers", count(figures.unique_viewers))}${stat("Median time on page", duration(figures.median_duration_ms))}${stat("Link clicks", count(figures.link_clicks))}</div>`;
}

/** One column a day across the range, as wide as the panel allows; each says its day and count on hover and to a screen reader. */
function dailyColumns(figures: ViewFigures): string {
  const until = Date.parse(figures.until);
  const since = figures.since ? Date.parse(figures.since) : Date.parse(figures.by_day[0]?.date ?? figures.until);
  const counts = new Map(figures.by_day.map((day) => [day.date, day.views]));
  const days: { date: string; views: number }[] = [];
  for (let at = since; at <= until; at += DAY_MS) {
    const date = new Date(at).toISOString().slice(0, 10);
    days.push({ date, views: counts.get(date) ?? 0 });
  }
  const top = Math.max(1, ...days.map((day) => day.views));
  const columns = days
    .map((day) => {
      const label = `${day.date}: ${day.views} view${day.views === 1 ? "" : "s"}`;
      return `<li title="${label}"><span class="fill" style="height: ${((day.views / top) * 100).toFixed(1)}%"></span><span class="sr">${label}</span></li>`;
    })
    .join("");
  return `<h3>Views a day</h3><ul class="columns">${columns}</ul><p class="axis small muted"><span>${days[0]?.date ?? ""}</span><span>most ${count(top)}</span><span>${days.at(-1)?.date ?? ""}</span></p>`;
}

type BarRow = { label: string; value: number; note?: string };

/** Horizontal bars with the value at each tip; `label` is HTML, already escaped. */
function bars(heading: string, rows: BarRow[]): string {
  if (rows.length === 0) return "";
  const top = Math.max(1, ...rows.map((row) => row.value));
  const items = rows
    .map((row) => `<li><span class="label">${row.label}</span><span class="track"><span class="fill" style="width: ${((row.value / top) * 100).toFixed(1)}%"></span></span><span class="value">${count(row.value)}${row.note ? ` <span class="muted">· ${row.note}</span>` : ""}</span></li>`)
    .join("");
  return `<h3>${heading}</h3><ul class="bars">${items}</ul>`;
}

const linkRows = (figures: ViewFigures): BarRow[] =>
  figures.top_links.map((link) => ({
    label: `<a href="${escapeHTML(link.href)}" target="_blank" rel="noopener noreferrer" title="${escapeHTML(link.href)}">${escapeHTML(link.text || link.href)}</a>`,
    value: link.clicks
  }));

const referrerRows = (figures: ViewFigures): BarRow[] => figures.referrers.map((referrer) => ({ label: escapeHTML(referrer.host), value: referrer.views }));

/** What every panel shows, then its own `sections`; one line when nothing was viewed. */
function panelBody(figures: ViewFigures, ...sections: string[]): string {
  if (figures.views === 0) return `<p class="muted">No views in the last ${PANEL_DAYS} days.</p>`;
  return `${stats(figures)}${dailyColumns(figures)}${sections.join("")}`;
}

/**
 * Who sees an Analytics panel. Its owner is told only they do, with the people they let in, each with Remove, and a
 * form to add one once migration 0033 makes `readers` more than null; anyone else, that its owner shared it.
 */
function analyticsAudience(base: string, owner: boolean, readers: AnalyticsReader[] | null): string {
  if (!owner) return '<p class="small muted">Its owner shares these analytics with you.</p>';
  const form = (fields: string, button: string, classes: string) =>
    `<form class="${classes}" method="post" action="${escapeHTML(base)}/analytics/readers">${fields}<button class="${button === "Remove" ? "quiet danger" : ""}" type="submit">${button}</button></form>`;
  const items = (readers ?? [])
    .map(
      (reader) =>
        `<li><span>${principalLabel(reader.principal)}</span>${form(`<input type="hidden" name="principal_id" value="${escapeHTML(reader.principal.id)}"><input type="hidden" name="allowed" value="false">`, "Remove", "inline")}</li>`
    )
    .join("");
  const who = readers?.length ? "You and the people below see these analytics." : "Only you see these analytics.";
  const add = readers ? form('<input type="email" name="email" required placeholder="Email address" aria-label="Email address">', "Let them see", "add") : "";
  return `<div class="audience"><p class="small"><strong>${who}</strong></p>${items ? `<ul class="people">${items}</ul>` : ""}${add}</div>`;
}

/** The viewer page's panel for the artifact's owner and whoever they share it with. */
function artifactAnalyticsPanel(analytics: ArtifactAnalytics, audience: string): string {
  const versions = analytics.versions.map((entry) => ({ label: `v${entry.version}`, value: entry.views, note: `${count(entry.unique_viewers)} unique` }));
  const named = analytics.viewers
    .map((viewer) => `<li><span>${escapeHTML(viewer.name)}</span><span class="muted small">${viewer.views} view${viewer.views === 1 ? "" : "s"} · ${relativeTime(viewer.last_viewed_at)}</span></li>`)
    .join("");
  const others = [
    analytics.other_signed_in_viewers ? `${count(analytics.other_signed_in_viewers)} signed in from elsewhere` : "",
    analytics.anonymous_visitors ? `${count(analytics.anonymous_visitors)} anonymous` : ""
  ].filter(Boolean);
  const viewers = named || others.length ? `<h3>Viewers</h3>${named ? `<ul class="people">${named}</ul>` : ""}${others.length ? `<p class="small muted">Also ${others.join(", ")}</p>` : ""}` : "";
  return `<details class="menu"><summary class="button icon" aria-label="Analytics" data-tip="Analytics">${icon("chart")}</summary><div class="analytics">
<p class="small muted">Last ${PANEL_DAYS} days · views kept ${dayCount(analytics.retention_days)}</p>${audience}${panelBody(analytics, bars("By version", versions), bars("Top links", linkRows(analytics)), viewers, bars("From", referrerRows(analytics)))}</div></details>`;
}

/** Most viewed pages; `opens` says which of them the reader may follow into. */
function pageRows(artifacts: ViewedArtifact[], opens: (artifact: ViewedArtifact) => boolean): BarRow[] {
  return artifacts.map((artifact) => ({
    label: opens(artifact) ? `<a href="/a/${escapeHTML(artifact.artifact_id)}">${escapeHTML(artifact.title)}</a>` : escapeHTML(artifact.title),
    value: artifact.views,
    note: `${count(artifact.unique_viewers)} unique`
  }));
}

/** A UTC time to the minute, as the expiry field shows and takes it. */
const utcMinute = (iso: string) => iso.slice(0, 16);

function linkFacts(link: ShareLinkSummary): string {
  const expiry = link.expires_at ? `${link.state === "expired" ? "expired" : "expires"} ${escapeHTML(utcMinute(link.expires_at).replace("T", " "))} UTC` : "never expires";
  const last = link.last_used_at ? `, last ${relativeTime(link.last_used_at)}` : "";
  const used = link.max_uses !== null ? `used ${link.uses} of ${link.max_uses}${last}` : link.uses ? `used ${link.uses} time${link.uses === 1 ? "" : "s"}${last}` : "never used";
  return [link.revoked_at ? `revoked ${relativeTime(link.revoked_at)}` : expiry, link.password ? "password" : "no password", used].join(" · ");
}

const linkName = (link: Pick<ShareLinkSummary, "label">) => (link.label === null ? "Public link" : escapeHTML(link.label));

const STATE_BADGES: Record<Exclude<LinkState, "live">, string> = { expired: "Expired", used_up: "Used up", revoked: "Revoked" };

const expiryField = (value: string | null) =>
  `<label class="small">Expires (UTC), empty for never <input type="datetime-local" name="expires_at" step="60" value="${value ? escapeHTML(utcMinute(value)) : ""}"></label>`;
const passwordField = (placeholder: string) =>
  `<input type="password" name="password" minlength="6" maxlength="200" autocomplete="new-password" placeholder="${placeholder}" aria-label="${placeholder}">`;
const usesField = (value: number | null) =>
  `<label class="small">Uses, empty for no limit <input type="number" name="max_uses" min="1" max="${MAX_USES}" value="${value ?? ""}"></label>`;

/** A value to copy, with the button the viewer script shows; with scripts off the field is there to copy by hand. */
const copyField = (id: string, value: string, label: string) =>
  `<div class="copy"><input class="secret" id="${id}" readonly value="${escapeHTML(value)}" aria-label="${label}"><button type="button" data-copy="${id}" hidden>Copy</button></div>`;

/** A password a form just made: shown this once, apart from the link, to send another way. */
type Revealed = { label: string | null; password: string };

/** One link that is not revoked: its address to copy and what limits it, with its controls folded under Change. */
function linkBlock(base: string, link: ShareLinkSummary, isPublic: boolean, limits: boolean): string {
  const action = `${base}/${escapeHTML(link.id)}`;
  const badge = link.state === "live" ? "" : ` <span class="badge badge-down">${STATE_BADGES[link.state]}</span>`;
  const address = link.url
    ? copyField(`link-${escapeHTML(link.id)}`, link.url, "Link address")
    : '<p class="small muted">Its address can no longer be shown; revoke and reissue the link.</p>';
  const password = `<form class="inline" method="post" action="${action}/password">${passwordField(link.password ? "New password" : "Password")}<button type="submit">${link.password ? "Change password" : "Add password"}</button><button name="generate" value="1" type="submit">Generate one</button>${link.password ? '<button name="remove" value="1" type="submit">Remove password</button>' : ""}</form>`;
  const uses = limits ? `<form class="inline" method="post" action="${action}/uses">${usesField(link.max_uses)}<button type="submit">Set uses</button></form>` : "";
  return `<div class="link"><p><strong>${linkName(link)}</strong>${badge} <span class="small muted">${linkFacts(link)}</span></p>
${address}
<details class="edit"><summary class="small">Change</summary>
<form class="inline" method="post" action="${action}/expiry">${expiryField(link.expires_at)}<button type="submit">Set expiry</button></form>
${password}${uses}
<form class="inline" method="post" action="${action}/revoke">${isPublic ? '<button class="danger" name="reissue" value="1" type="submit">Revoke and reissue</button>' : ""}<button class="danger" name="reissue" value="0" type="submit">Revoke</button></form></details></div>`;
}

/** A link of its own for one recipient: a single use with a password to send apart, unless the admin picks otherwise. A typed password wins. */
function recipientForm(base: string): string {
  return `<form class="link" method="post" action="${base}"><p><strong>New recipient link</strong></p>
<label class="small">Label <input name="label" required maxlength="${MAX_LABEL}" placeholder="Who it's for"></label>
${expiryField(null)}${usesField(1)}
<fieldset><legend class="small">Password</legend>
<label class="choice"><input type="radio" name="password_mode" value="generate" checked> Generate</label>
<label class="choice"><input type="radio" name="password_mode" value="none"> None</label>
${passwordField("Or type one")}</fieldset>
<button class="primary" type="submit">Make the link</button></form>`;
}

/**
 * The page's share links for its admins: each one not revoked, the public link first, with its address to copy and
 * its controls; a form for a public link when a public page has no live one, and one for a recipient's link; then
 * the links it had before. A password a form just made shows once, at the top. `copies` says whether it has a Copy
 * button, which needs the viewer script.
 */
function linksPanel(id: string, links: ShareLinks, limits: boolean, revealed: Revealed | null): { html: string; copies: boolean } {
  const base = `/a/${escapeHTML(id)}/links`;
  const isPublic = links.visibility === "public";
  const open = links.links.filter((link) => link.revoked_at === null).sort((a, b) => Number(a.label !== null) - Number(b.label !== null));
  const earlier = links.links.filter((link) => link.revoked_at !== null);
  const mode = links.public_mode === "id" ? "Its own address also opens it for anyone until a link is revoked or protected." : "Only its links open it for people it isn't shared with.";
  const reveal = revealed
    ? `<div class="link reveal"><p><strong>Password for ${revealed.label === null ? "the public link" : `“${escapeHTML(revealed.label)}”`}</strong> <span class="small muted">Shown once. Send it apart from the link.</span></p>
${copyField("link-password", revealed.password, "Password")}</div>`
    : "";
  const publicLive = open.some((link) => link.label === null && link.state === "live");
  const fresh = !isPublic
    ? `<p class="small muted">A link opens this page only while it is public, as Anyone with the link.</p>`
    : `${publicLive ? "" : `<form class="link" method="post" action="${base}"><p><strong>No public link</strong></p>${expiryField(null)}${passwordField("Password, optional")}<button class="primary" type="submit">Make a link</button></form>`}${limits ? recipientForm(base) : ""}`;
  const before = earlier.length ? `<ol>${earlier.map((link) => `<li class="small muted">${linkName(link)} · ${linkFacts(link)}</li>`).join("")}</ol>` : "";
  return {
    html: `<details class="menu"${revealed ? " open" : ""}><summary class="button">Links</summary><div class="links">
<p class="small muted">${mode}</p>${reveal}${open.map((link) => linkBlock(base, link, isPublic, limits)).join("")}${fresh}${before}</div></details>`,
    copies: revealed !== null || open.some((link) => link.url !== null)
  };
}

/** Where the page may be embedded, for its admins: the sites, Any site, the iframe to copy, and Turn off. */
function embedPanel(id: string, isPublic: boolean, embed: Embed | null): string {
  const base = `/a/${escapeHTML(id)}/embed`;
  const any = embed?.sites[0] === ANY_SITE;
  const shown = !embed
    ? ""
    : embed.snippet
      ? `<textarea class="secret" readonly rows="4" aria-label="Embed code">${escapeHTML(embed.snippet)}</textarea>`
      : `<p class="small muted">${isPublic ? "Not showing: the page has no live link without a password or a use limit." : "Not showing while the page isn't public."}</p>`;
  const form = isPublic
    ? `<form class="stacked" method="post" action="${base}"><label>Sites, one per line<textarea name="sites" rows="3" placeholder="https://docs.example.com">${any ? "" : escapeHTML(embed?.sites.join("\n") ?? "")}</textarea></label>
<label class="check"><input type="checkbox" name="any" value="1"${any ? " checked" : ""}> Any site</label><button class="primary" type="submit">${embed ? "Save" : "Turn on"}</button></form>`
    : embed
      ? ""
      : `<p class="small muted">Only a public page can be embedded.</p>`;
  const off = embed ? `<form method="post" action="${base}"><button class="danger" name="off" value="1" type="submit">Turn off</button></form>` : "";
  return `<details class="menu"><summary class="button">Embed${embed ? " (on)" : ""}</summary><div class="embed">${shown}${form}${off}</div></details>`;
}

/** The sites the Embed panel's form names: Any site, or the list, one per line; none is a mistake, since Turn off is its own button. */
function formSites(form: FormData): string[] | null {
  if (form.get("off") === "1") return null;
  const sites = parseEmbedSites(String(form.get("sites") ?? "").split(/[\s,]+/));
  if (form.get("any") === "1") {
    if (sites) throw badRequest("Pick Any site or list sites, not both");
    return [ANY_SITE];
  }
  if (!sites) throw badRequest("List a site, such as https://docs.example.com, or pick Any site");
  return sites;
}

/** The datetime-local field's value, a minute in UTC; empty is never. */
function formExpiry(value: FormDataEntryValue | null): string | null {
  const text = String(value ?? "").trim();
  if (text === "") return null;
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(text)) throw badRequest("Pick when the link expires, in UTC");
  return parseExpiry(`${text}:00Z`);
}

/** A revoked, expired or used-up link, and a link to a page deleted since, look the same: nothing says what it opened. */
const linkGone = (caller: Caller | null) => errorPage(caller, 410, "Ask whoever shared it for a new one.", "This link no longer works");

/** Someone holding only a live link learns neither that its page was deleted nor that it is no longer public. */
async function behindLink(caller: Caller | null, show: () => Promise<Response>): Promise<Response> {
  try {
    return await show();
  } catch (error) {
    if (error instanceof HTTPError && error.status === 410) return linkGone(caller);
    if (error instanceof HTTPError && error.status === 404) throw notFound("link");
    throw error;
  }
}

/** What a link with a use limit has left, for a browser about to spend one. */
function usesLeft(link: LinkRow): string {
  const left = Math.max(0, (link.max_uses ?? 0) - link.uses);
  return `This link opens ${left === 1 ? "one more time" : `${left} more times`}; this browser then keeps the page for a day.`;
}

/**
 * `held`: this browser holds one of the link's uses, from within the day. `needs`: what it must do before the page
 * shows: type the link's password, or, on a link with a use limit, press Open to spend a use.
 */
type OpenLink = { link: LinkRow; held: boolean; needs: "password" | "open" | null };

/**
 * The page in front of a link: its password form, or the Open button of a link with a use limit, which a link
 * preview or a mail scanner fetching the address never presses, so neither spends a use. It names nothing behind it.
 */
function gatePage(caller: Caller | null, token: string, opened: OpenLink, notice: string | null = null, status = 200): Response {
  const { link, held, needs } = opened;
  const password = needs === "password";
  const body = `<main class="centered">
<img class="mark" src="/brand/string-mark.svg" alt="" width="64" height="64">
<h1>${password ? "This page needs a password" : "Open the shared page"}</h1>
<p class="lead">${link.max_uses != null && !held ? usesLeft(link) : "Whoever shared this link protected it with a password."}</p>
${notice ? `<p class="notice">${escapeHTML(notice)}</p>` : ""}
<form class="stacked" method="post" action="/s/${escapeHTML(token)}">${password ? '<label>Password <input type="password" name="password" required autocomplete="current-password" autofocus></label>\n' : ""}<button class="primary" type="submit">Open the page</button></form></main>`;
  const response = htmlResponse(layout({ title: password ? "Password needed" : "Open the shared page", caller, body, showSignIn: false }), status);
  if (status === 429) response.headers.set("retry-after", "60");
  return response;
}

/**
 * The link a token names while it opens, or the 410 page for a revoked, expired or used-up one, whose visit is logged.
 * A used-up link still opens, until it is revoked or expires, for a browser holding one of its uses.
 */
async function liveLink(config: Config, caller: Caller | null, request: Request, token: string): Promise<OpenLink | Response> {
  const link = await linkByToken(config, token);
  if (!link) throw notFound("link");
  const now = new Date().toISOString();
  const state = linkState(link, now);
  const held = opensForHolder(link, now) && (await holdsUse(config, link, request));
  if (state !== "live" && !held) {
    await recordDeniedVisit(config, caller, link, state);
    return linkGone(caller);
  }
  const needs = link.password_hash !== null && !(await hasPassed(config, link, request)) ? "password" : link.max_uses != null && !held ? "open" : null;
  return { link, held, needs };
}

/** Spends a use for a browser holding none and returns the cookie that keeps it a day; null, the visit logged, once the link stopped opening. */
async function spendUse(config: Config, caller: Caller | null, link: LinkRow, token: string): Promise<string | null> {
  if (await claimUse(config, caller, link)) return useCookie(config, link, token);
  const after = (await linkByToken(config, token)) ?? link;
  const state = linkState(after, new Date().toISOString());
  await recordDeniedVisit(config, caller, after, state === "live" ? "used_up" : state);
  return null;
}

/**
 * A share link's page: the artifact, for anyone, once its password is given when it has one. Access is the link's,
 * whoever is signed in, so the page mints a view token for the link, which the content origin serves while the link
 * is neither revoked nor expired. Showing it spends a use for a browser holding none, which on a link with a use
 * limit takes a post.
 */
async function linkPage(config: Config, caller: Caller | null, request: Request, token: string): Promise<Response> {
  const opened = await liveLink(config, caller, request, token);
  if (opened instanceof Response) return opened;
  if (opened.needs) return gatePage(caller, token, opened);
  const { link, held } = opened;
  return behindLink(caller, async () => {
    const detail = await artifactVersion(config, null, link.artifact_id, undefined, { through: "link" });
    // WHY: a site fetching the link's card is not a visitor, so it spends no use; only a link with no limit opens to it.
    const spends = !held && !fetchesPreviews(request);
    const [cookie, viewID, reportable, head] = await Promise.all([
      spends ? spendUse(config, caller, link, token) : null,
      recordView(config, request, caller, detail.artifact, detail.version.version),
      abuseControlsMigrated(config),
      caller === null ? cardOf(config, `${config.appOrigin}/s/${token}`, linkTarget(detail.artifact, token, link)) : ""
    ]);
    if (spends && !cookie) return linkGone(caller);
    const viewToken = await mintViewToken(config, { artifactID: link.artifact_id, version: detail.version.version, viewerID: null, linkID: link.id, viewID });
    const frameURL = contentURL(config, viewToken);
    const { summary } = detail;
    const report = reportable ? `<a class="report" href="/s/${escapeHTML(token)}/report">Report abuse</a>` : "";
    const url = new URL(request.url);
    const body = `${viewModeLink(url)}<section class="bar">
<div class="title"><div class="title-line"><h1 title="${escapeHTML(summary.title)}">${escapeHTML(summary.title)}</h1>${visibilityBadge("public")}</div>
<p class="byline">v${detail.version.version} · ${relativeTime(detail.version.created_at)} · ${formatBytes(detail.version.bytes)}</p></div>
<div class="actions">${fullPageLink(frameURL)}${report}</div></section>
${artifactFrame(frameURL, summary.title)}`;
    const response = htmlResponse(layout({ title: summary.title, caller, body, bodyClass: url.searchParams.has("details") ? "viewer" : "viewer full-view", returnPath: `/s/${token}`, head }));
    if (cookie) response.headers.append("set-cookie", cookie);
    return response;
  });
}

/**
 * The post of a link's password form or its Open button. A right password sets the hour's pass, and five wrong ones in
 * a minute lock the form for a minute; then a browser holding none of the link's uses spends one, and goes back to
 * the page.
 */
async function linkPost(config: Config, caller: Caller | null, request: Request, token: string): Promise<Response> {
  const opened = await liveLink(config, caller, request, token);
  if (opened instanceof Response) return opened;
  const { link, held, needs } = opened;
  const cookies: string[] = [];
  if (needs === "password") {
    const form = await readForm(request);
    try {
      if (!(await tryPassword(config, caller, link, String(form.get("password") ?? "")))) return gatePage(caller, token, opened, "That password is not right.", 403);
    } catch (error) {
      if (error instanceof HTTPError && error.status === 429) return gatePage(caller, token, opened, error.message, 429);
      throw error;
    }
    cookies.push(await passCookie(config, link, token));
  }
  if (held) return seeOther(`/s/${token}`, ...cookies);
  return behindLink(caller, async () => {
    // A use goes only on a page the link still opens.
    await authorizeArtifact(config, null, "read", link.artifact_id, { through: "link" });
    const cookie = await spendUse(config, caller, link, token);
    return cookie ? seeOther(`/s/${token}`, ...cookies, cookie) : linkGone(caller);
  });
}

/** The report form for the page titled `title`, which posts to `action`, or the thanks once `sent`. */
function reportResponse(caller: Caller | null, title: string, action: string, sent: boolean): Response {
  const body = sent
    ? `<main class="centered"><h1>Thanks, we have your report</h1></main>`
    : `<main class="centered">
<h1>Report this page</h1>
<p class="lead">Tell us if “${escapeHTML(title)}” is phishing, malware, a leaked secret or other abuse.</p>
<form class="stacked" method="post" action="${escapeHTML(action)}">
<label>What is wrong with it<textarea name="reason" required maxlength="2000" rows="5"></textarea></label>
<label>Your email, if you want a reply <input type="email" name="email" maxlength="254" autocomplete="email"></label>
<button class="primary" type="submit">Send report</button></form></main>`;
  return htmlResponse(layout({ title: "Report a page", caller, body, showSignIn: false }));
}

/** `link`, the token of the share link the page opened through, for someone who may hold nothing else. */
async function reportPage(config: Config, caller: Caller | null, id: string, sent: boolean, link?: string): Promise<Response> {
  if (!(await abuseControlsMigrated(config))) throw notFound();
  const { artifact } = await authorizeArtifact(config, link ? null : caller, "read", id, link ? { through: "link" } : {});
  return reportResponse(caller, artifact.title, link ? `/s/${link}/report` : `/report/${id}`, sent);
}

/** An unclaimed page's title, that nobody owns it yet, when it goes, and `actions`, above its frame. */
function unclaimedBody(opened: OpenUnclaimed, actions: string): string {
  return `<section class="bar">
<div class="title"><h1 title="${escapeHTML(opened.title)}">${escapeHTML(opened.title)}</h1><span class="badge badge-private">Unclaimed</span>
<span class="muted small">Expires ${clock(opened.expires_at)} · ${formatBytes(opened.bytes)}</span></div>
<div class="actions">${actions}</div></section>
${artifactFrame(opened.frame_url, opened.title)}`;
}

/** A page published with no key, for whoever holds its preview link, until someone claims it or it expires. */
function previewPage(config: Config, caller: Caller | null, token: string): Promise<Response> {
  return behindLink(caller, async () => {
    const opened = await openUnclaimed(config, "preview", token);
    const report = `<a class="report" href="/preview/${escapeHTML(token)}/report">Report abuse</a>`;
    return htmlResponse(layout({ title: opened.title, caller, body: unclaimedBody(opened, report), bodyClass: "viewer", returnPath: `/preview/${token}` }));
  });
}

/** A page published with no key, for whoever holds its claim link: Claim for someone signed in who may publish. */
function claimPage(config: Config, caller: Caller | null, token: string): Promise<Response> {
  return behindLink(caller, async () => {
    const opened = await openUnclaimed(config, "claim", token);
    const action = !caller
      ? `<a class="button primary" href="${escapeHTML(signInURL(`/claim/${token}`))}">Sign in to claim</a>`
      : caller.canPublish
        ? `<form class="inline" method="post" action="/claim/${escapeHTML(token)}"><button class="primary" type="submit">Claim</button></form>`
        : `<span class="muted small">Your account cannot publish, so it cannot claim pages.</span>`;
    return htmlResponse(layout({ title: `Claim ${opened.title}`, caller, body: unclaimedBody(opened, action), bodyClass: "viewer", showSignIn: false }));
  });
}

const SCOPE_LABELS: Record<KeyScope, string> = { write: "Read + write", read: "Read only" };

/** The scope a new key or connection starts at, read only, with write offered when `writes`; `name` is the field's. */
export const scopeSelect = (writes: boolean, name = "scope") =>
  `<select name="${name}" aria-label="Scope"><option value="read" selected>${SCOPE_LABELS.read}</option>${writes ? `<option value="write">${SCOPE_LABELS.write}</option>` : ""}</select>`;
const SCOPE_SELECT = scopeSelect(true);
const CAP_LABELS: Record<Visibility, string> = { private: "Private pages only", org: "Up to team pages", public: "Up to public pages" };
const capOptions = (selected: Visibility) =>
  VISIBILITIES.map((visibility) => `<option value="${visibility}"${visibility === selected ? " selected" : ""}>${CAP_LABELS[visibility]}</option>`).join("");

/** Tools a new key leaves out unless someone ticks them: every one that deletes, those that can take someone's role away, and NAMED_ONLY. */
const TAKES_ROLES = new Set(["share_resource", "set_member_role"]);
const leftOut = (tool: Tool) => tool.annotations.destructiveHint === true || TAKES_ROLES.has(tool.name) || NAMED_ONLY.has(tool.name);

/** Whether a key may publish without naming a project, for the new key's example call. */
const publishes = (scope: KeyScope, limits: KeyLimits | undefined) => scope === "write" && !limits?.projects && (!limits?.tools || limits.tools.includes("publish_artifact"));

/** A key's restrictions in a line, for the key tables; nothing for a key its scope alone limits. */
function restrictionsLine(key: ApiKeyListing): string {
  if (!key.restrictions) return "";
  let line: string;
  try {
    const restrictions = keyRestrictions(key.scope, key.restrictions);
    const callable = toolsFor(restrictions);
    const folders = restrictions.projects?.length ?? 0;
    line = [
      restrictions.tools === null || callable.length === TOOLS.length ? "every tool" : `${callable.length} of ${TOOLS.length} tools`,
      callable.some((tool) => NAMED_ONLY.has(tool.name)) ? "makes keys" : "",
      restrictions.max_visibility ? `pages up to ${restrictions.max_visibility}` : "",
      folders ? `${folders} folder${folders === 1 ? "" : "s"}` : "",
      restrictions.review ? `review of ${restrictions.review.join(", ")}` : ""
    ]
      .filter(Boolean)
      .join(" · ");
  } catch {
    line = "restrictions unreadable";
  }
  return `<br><span class="small muted">${escapeHTML(line)}</span>`;
}

function keyRows(keys: ApiKeyListing[], revokePath: (key: ApiKeyListing) => string, showHolder: boolean): string {
  if (keys.length === 0) return `<tr><td colspan="${showHolder ? 7 : 6}" class="muted">No keys yet.</td></tr>`;
  return keys
    .map((key) => {
      const status = key.revoked_at
        ? "Revoked"
        : `<form class="inline" method="post" action="${revokePath(key)}"><button class="danger" type="submit">Revoke</button></form>`;
      const kind = key.principal_kind === "user" ? "" : ` <span class="muted small">${escapeHTML(key.principal_kind)}</span>`;
      const holder = showHolder ? `<td data-label="Holder">${escapeHTML(key.principal_email ?? key.principal_name)}${kind}</td>` : "";
      const kindLine = key.kind === "oauth" ? '<span class="small muted">OAuth connection</span>' : `<code class="small">${escapeHTML(key.prefix)}…</code>`;
      return `<tr${key.revoked_at ? ' class="revoked"' : ""}>${holder}<td>${escapeHTML(key.name)}<br>${kindLine}</td>
<td data-label="Scope">${SCOPE_LABELS[key.scope]}${restrictionsLine(key)}${key.can_act_as ? '<br><span class="small muted">can act for people</span>' : ""}${typeof key.quota_publishes_per_day === "number" ? `<br><span class="small muted">${key.quota_publishes_per_day} publishes a day</span>` : ""}</td>
<td data-label="Created">${relativeTime(key.created_at)}</td><td data-label="Last used">${key.last_used_at ? relativeTime(key.last_used_at) : '<span class="muted">never</span>'}</td>
<td data-label="Expires">${key.expires_at ? key.expires_at.slice(0, 10) : '<span class="muted">never</span>'}</td><td class="end">${status}</td></tr>`;
    })
    .join("");
}

const KEY_TABLE_HEAD = (showHolder: boolean) =>
  `<tr>${showHolder ? "<th>Holder</th>" : ""}<th>Name</th><th>Scope</th><th>Created</th><th>Last used</th><th>Expires</th><th class="end"></th></tr>`;

/** How each kind of client connects with `key`: a key just made, or a stand-in for one. */
function clientSetup(config: Config, key: string, publishing: boolean): string {
  const endpoint = mcpResource(config);
  const mcp = `claude mcp add --transport http artifacts ${endpoint} \\\n  --header "Authorization: Bearer ${key}"`;
  const codex = `export ARTIFACTS_KEY=${key}\ncodex mcp add artifacts --url ${endpoint} --bearer-token-env-var ARTIFACTS_KEY`;
  const cursor = JSON.stringify({ mcpServers: { artifacts: { url: endpoint, headers: { Authorization: `Bearer ${key}` } } } }, null, 2);
  const curl =
    publishing
      ? `curl -X POST ${config.appOrigin}/api/v1/artifacts \\\n  -H "Authorization: Bearer ${key}" -H "content-type: application/json" \\\n  -d '{"title":"Hello","html":"<h1>Hello</h1>"}'`
      : `curl ${config.appOrigin}/api/v1/artifacts \\\n  -H "Authorization: Bearer ${key}"`;
  const urlOnly = `${config.appOrigin}/${key}/mcp`;
  return `<p>Claude Code:</p><pre>${escapeHTML(mcp)}</pre>
<p>Codex:</p><pre>${escapeHTML(codex)}</pre>
<p>Cursor, in <code>~/.cursor/mcp.json</code>:</p><pre>${escapeHTML(cursor)}</pre>
<p>Any HTTP client:</p><pre>${escapeHTML(curl)}</pre>
<p>Last resort, a URL-only client (the URL holds the key):</p><pre>${escapeHTML(urlOnly)}</pre>`;
}

function newKeyPanel(config: Config, secret: string, name: string, publishing: boolean, agent = false): string {
  return `<div class="panel fresh"><h2>Copy “${escapeHTML(name)}” now</h2>
<p class="muted">This key is shown only once. Anyone holding it can ${publishing ? "publish" : "read"} as ${agent ? "this agent" : "its owner"}.</p>
<input class="secret" readonly value="${escapeHTML(secret)}" aria-label="New API key">
${clientSetup(config, secret, publishing)}</div>`;
}

/** Stands in for a key on the MCP URL's page; unlike `<key>`, it pastes into a shell or JSON without breaking either. */
const KEY_STAND_IN = "YOUR_KEY";

/** The MCP URL opened in a browser. It holds no key, so it opens for anyone. */
export function mcpSetupPage(config: Config, caller: Caller | null, oauth: boolean): Response {
  const body = `<main class="about narrow">
<div class="page-head"><div><h1>Connect an MCP client</h1>
<p class="lead">This is an MCP server. Add <code>${escapeHTML(mcpResource(config))}</code> to an agent's MCP client and it publishes and reads pages here.</p></div></div>
${
  oauth
    ? `<h2>With OAuth</h2>
<p>claude.ai, Claude Desktop, ChatGPT and other clients that connect with OAuth take the URL alone, as a custom connector. They send you here to sign in and approve them, and need no key.</p>
`
    : ""
}<h2>With a key</h2>
<p>Make a key under <a href="/agents">Agents</a>, then put it in place of <code>${KEY_STAND_IN}</code>.</p>
${clientSetup(config, KEY_STAND_IN, false)}
<p>An agent finds this instance's limits and links in <a href="/llms.txt">/llms.txt</a>.</p>
</main>`;
  return htmlResponse(layout({ title: "Connect an MCP client", caller, body }));
}

type CreatedKey = { secret: string; name: string; publishing: boolean; agent?: boolean };

export const EXPIRY_OPTIONS = `<option value="90">Expires in 90 days</option><option value="30">30 days</option><option value="365">1 year</option><option value="">Never expires</option>`;
const TYPE_LABELS: Record<ResourceType, string> = { org: "Team", project: "Folder", artifact: "Page" };
const AGENT_TYPE_OPTIONS = AGENT_TYPES.map((type) => `<option value="${type}">${type === "chatgpt" ? "ChatGPT" : type[0].toUpperCase() + type.slice(1)}</option>`).join("");

/**
 * A role to pick for each resource the caller can pass on. A resource the agent already holds more on
 * than the caller can give shows its role with no control, so saving never lowers what someone else gave.
 */
export function picker(options: GrantOption[], held: Map<string, GrantRole> = new Map()): string {
  if (options.length === 0) return `<p class="small muted">You hold no role you can pass on yet. Create a folder or publish a page and it shows here.</p>`;
  const rows = options
    .map((option) => {
      const key = grantKey(option.resource_type, option.resource_id);
      const current = held.get(key);
      const control =
        current && !atLeast(option.max, current)
          ? `${ROLE_LABELS[current]} <span class="muted small">given by someone else</span>`
          : `<select name="grant:${key}" aria-label="Role on ${escapeHTML(option.label)}"><option value="">No access</option>${roleOptions(option.max, current)}</select>`;
      return `<tr><td>${escapeHTML(option.label)}<span class="kind">${TYPE_LABELS[option.resource_type]}</span></td><td>${control}</td></tr>`;
    })
    .join("");
  return `<div class="table-wrap"><table class="picker"><thead><tr><th>Name</th><th>Role</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function readPicks(form: FormData): AgentPick[] {
  const picks: AgentPick[] = [];
  for (const [name, value] of form.entries()) {
    const match = name.match(/^grant:(artifact|project|org):([\w-]+)$/);
    if (match && typeof value === "string") picks.push({ resourceType: parseResourceType(match[1]), resourceID: match[2], role: value === "" ? null : parseRole(value) });
  }
  return picks;
}

/** The roles an agent can use now, by grant key: each at most what its sponsor holds on the same resource. */
async function usableRoles(config: Config, agent: Principal, sponsor: Principal | null): Promise<Map<string, GrantRole>> {
  if (!sponsor) return new Map();
  const asAgent = buildCaller(config, agent, agent, "read", "rest", agent.organization_id, null, false, sponsor);
  return new Map((await whoamiGrants(config, asAgent)).map((grant) => [grantKey(grant.resource_type, grant.resource_id), grant.role]));
}

/** A granted role, and what of it the agent can use while its sponsor holds less. */
function roleNow(granted: GrantRole, now: GrantRole | undefined): string {
  if (now === granted) return ROLE_LABELS[granted];
  return `${now ? ROLE_LABELS[now] : "Nothing"} <span class="muted small">given ${ROLE_LABELS[granted]}, held to what its maker holds now</span>`;
}

/**
 * What a new key may do besides its scope, after `leading` on the first line: the most visible page it may
 * publish or change, and the tools it may call, grouped read and write. A tool that deletes starts
 * unticked, so deleting is a choice someone made. Before migration 0010 it says when these start instead.
 */
export function keyLimits(restricts: boolean, leading: string, unlimited = false, reviews = false): string {
  if (!restricts) {
    return `<p class="inline">${leading}</p><p class="small muted">Tool, visibility and folder limits start with migration 0010.</p>`;
  }
  const group = (label: string, writes: boolean) =>
    `<div><p class="label">${label}</p>${KEY_TOOLS.filter((tool) => tool.annotations.readOnlyHint !== writes)
      .map((tool) => `<label class="check"><input type="checkbox" name="tool" value="${tool.name}"${(unlimited ? !NAMED_ONLY.has(tool.name) : !leftOut(tool)) ? " checked" : ""}> ${escapeHTML(tool.title)} <span class="muted small">${tool.name}</span></label>`)
      .join("")}</div>`;
  return `<p class="inline">${leading} <select name="max_visibility" aria-label="Most visible page it may publish">${capOptions(unlimited ? "public" : "org")}</select></p>
<input type="hidden" name="tools_offered" value="1"><details class="limits"><summary>Tools it may call</summary><div class="tools">${group("Read", false)}${group("Write", true)}</div>
<p class="small muted">The key sees only the tools ticked here; whoami is always on.</p></details>
${reviews ? reviewChoices("review", unlimited ? [] : ["public"]) : ""}`;
}

const REVIEW_LABELS: Record<ReviewKind, string> = {
  public: "Public pages",
  org: "Pages its team sees",
  outside: "Sharing outside the team",
  publish: "Every publish"
};

/** Checkboxes for what a person must approve first, `checked` ticked. */
function reviewChoices(name: string, checked: ReviewKind[]): string {
  const boxes = REVIEW_KINDS.map((kind) => `<label class="check"><input type="checkbox" name="${name}" value="${kind}"${checked.includes(kind) ? " checked" : ""}> ${REVIEW_LABELS[kind]}</label>`).join("");
  return `<div><p class="label">A person approves first</p><input type="hidden" name="${name}_offered" value="1">${boxes}</div>`;
}

/** The folders a key that acts as its maker may be limited to; with none ticked it reaches wherever they do. */
export function keyProjects(outline: Project[]): string {
  if (outline.length === 0) return "";
  const boxes = outline.map((project) => `<label class="check"><input type="checkbox" name="projects" value="${escapeHTML(project.id)}"> ${escapeHTML(pathOfProject(project))}</label>`).join("");
  return `<details class="limits"><summary>Limit a key that acts as you to folders</summary>
<p class="small muted">Only for a key that acts as you. Folders inside them count too.</p>${boxes}</details>`;
}

function agentRows(agents: AgentSummary[], usable: Map<string, GrantRole>[]): string {
  if (agents.length === 0) return `<tr><td colspan="5" class="none">No agents yet.</td></tr>`;
  const now = new Date().toISOString();
  return agents
    .map((agent, index) => {
      const live = agent.keys.filter((key) => isLiveKey(key, now));
      const used = agent.keys.map((key) => key.last_used_at).filter((at): at is string => at !== null).sort().at(-1);
      const reach = agent.grants.length
        ? agent.grants.map((grant) => `${escapeHTML(grant.name)} <span class="muted small">${roleNow(grant.role, usable[index].get(grantKey(grant.resource_type, grant.resource_id)))}</span>`).join(", ")
        : '<span class="muted">nothing yet</span>';
      return `<tr${agent.disabled_at ? ' class="revoked"' : ""}><td><a href="/agents/${escapeHTML(agent.id)}">${escapeHTML(agent.name)}</a><br><span class="small muted">${escapeHTML(agent.agent_type ?? "custom")}</span></td>
<td data-label="Keys">${agent.disabled_at ? "Disabled" : `${live.length} live`}</td><td data-label="Last used">${used ? relativeTime(used) : '<span class="muted">never</span>'}</td><td data-label="Reaches">${reach}</td><td class="end"><a class="button" href="/agents/${escapeHTML(agent.id)}">Manage</a></td></tr>`;
    })
    .join("");
}

/** What used to be /keys: a person's agents, the form that makes a key for one of them or for the person, and their own keys. */
async function agentsPage(config: Config, caller: Caller, created?: CreatedKey): Promise<Response> {
  const [enabled, restricts, oauth, reviews] = await Promise.all([grantsEnabled(config), restrictionsEnabled(config.store), oauthEnabled(config), reviewsEnabled(config)]);
  const limitsFolders = restricts && caller.canPublish;
  // The agent's role picker and a key's folder limit offer the same folders, so they are read once.
  const folders = enabled || limitsFolders ? listProjectOutline(config, caller) : null;
  const [keys, agents, options, outline] = await Promise.all([
    listKeys(config.store, caller.principal.id),
    enabled ? listAgents(config, caller).then((listing) => listing.agents) : [],
    enabled && folders ? grantOptions(config, caller, folders) : [],
    limitsFolders && folders ? folders.then((listing) => listing.projects) : []
  ]);
  const usable = await Promise.all(
    agents.map((agent) => usableRoles(config, { ...agent, kind: "agent", email: null } as Principal, caller.principal))
  );
  const live = agents.filter((agent) => !agent.disabled_at);
  const asMe = caller.canPublish
    ? `<label class="choice"><input type="radio" name="acts_as" value="me"${enabled ? "" : " checked"}> Me: anything I can do, wherever I can do it</label>`
    : "";
  const asAgent = enabled
    ? `<label class="choice"><input type="radio" name="acts_as" value="new" checked> A new agent: <input name="agent_name" maxlength="100" placeholder="e.g. Claude on my laptop" aria-label="Agent name"><select name="agent_type" aria-label="Agent type">${AGENT_TYPE_OPTIONS}</select></label>
${live.map((agent) => `<label class="choice"><input type="radio" name="acts_as" value="${escapeHTML(agent.id)}"> ${escapeHTML(agent.name)} <span class="muted small">${escapeHTML(agent.agent_type ?? "custom")}</span></label>`).join("")}`
    : "";
  const form =
    asMe || asAgent
      ? `<details class="create" id="new-key"><summary class="button primary">New key</summary><div class="panel">
<div class="block-head"><h2>New key</h2></div>
<form class="stack" method="post" action="/agents/keys">
<label class="field">Name<input name="name" required maxlength="100" placeholder="What the key is for, e.g. laptop Claude Code" aria-label="Key name"></label>
<fieldset><legend>Acts as</legend>${asMe}${asAgent}</fieldset>
${enabled ? `<fieldset><legend>What a new or chosen agent can reach</legend>${picker(options)}</fieldset>` : ""}
<fieldset><legend>What the key can do</legend>${keyLimits(restricts, SCOPE_SELECT, false, reviews)}</fieldset>
${keyProjects(outline)}
<div class="form-foot"><select name="expires_days" aria-label="Expiry">${EXPIRY_OPTIONS}</select> <button class="primary" type="submit">Create key</button><span class="small muted">A page may hide instructions for an agent; a ${SCOPE_LABELS.read} key cannot act on them.</span></div>
</form></div></details>`
      : `<p class="notice">Agents are not enabled on this server yet.</p>`;
  const personal =
    caller.canPublish || keys.length
      ? `<section class="block"><div class="block-head"><h2>Keys that act as you</h2></div>
<div class="table-wrap"><table class="stack"><thead>${KEY_TABLE_HEAD(false)}</thead><tbody>${keyRows(keys, (key) => `/keys/${escapeHTML(key.id)}/revoke`, false)}</tbody></table></div></section>`
      : "";
  const body = `<main>
<div class="page-head"><div><h1>Agents</h1>
<p class="lead">Agents connect over MCP at <code>${escapeHTML(config.appOrigin)}/mcp</code> or the REST API.</p></div>${form}</div>
${created ? newKeyPanel(config, created.secret, created.name, created.publishing, created.agent) : ""}
${oauth ? `<section class="block"><div class="block-head"><div><h2>Connect without a key</h2><p class="section-note">claude.ai, Claude Desktop and ChatGPT: add it as a custom connector.</p></div></div><input class="secret" readonly value="${escapeHTML(mcpResource(config))}" aria-label="Connector address"></section>` : ""}
${enabled ? `<section class="block"><div class="block-head"><h2>Your agents</h2></div><div class="table-wrap"><table class="stack"><thead><tr><th>Agent</th><th>Keys</th><th>Last used</th><th>What it can reach</th><th class="end"></th></tr></thead><tbody>${agentRows(agents, usable)}</tbody></table></div></section>` : ""}
${personal}
</main>`;
  return htmlResponse(layout({ title: "Agents", caller, body, active: "agents" }));
}

/** One agent: its keys, at most two live so a new one can replace the old, and what it can reach. Its sponsor manages it; an admin can see it and switch it off. */
async function agentPage(config: Config, caller: Caller, id: string, created?: CreatedKey): Promise<Response> {
  const agent = await findAgent(config, caller, id);
  const sponsor = agent.sponsor_id === caller.principal.id;
  const [keys, grants, options, sponsorRow, restricts, reviews] = await Promise.all([
    listKeys(config.store, agent.id),
    grantsHeldBy(config, agent.id),
    sponsor && !agent.disabled_at ? grantOptions(config, caller) : [],
    sponsor ? caller.principal : agent.sponsor_id ? getPrincipal(config.store, agent.sponsor_id) : null,
    restrictionsEnabled(config.store),
    reviewsEnabled(config)
  ]);
  const usable = await usableRoles(config, agent, sponsorRow);
  const now = new Date().toISOString();
  const liveKeys = keys.filter((key) => isLiveKey(key, now));
  const base = `/agents/${escapeHTML(agent.id)}`;
  const keyForm =
    sponsor && !agent.disabled_at
      ? liveKeys.length < AGENT_LIVE_KEYS
        ? `<form class="stack" method="post" action="${base}/keys"><label class="field">Name<input name="name" required maxlength="100" placeholder="Key name, e.g. rotated October" aria-label="Key name"></label>
<fieldset><legend>What the key can do</legend>${keyLimits(restricts, SCOPE_SELECT, false, reviews)}</fieldset>
<div class="form-foot"><select name="expires_days" aria-label="Expiry">${EXPIRY_OPTIONS}</select> <button class="primary" type="submit">Create key</button></div></form>`
        : `<p class="small muted">It holds ${AGENT_LIVE_KEYS} live keys; revoke one to make another.</p>`
      : "";
  const grantRows = grants.length
    ? grants
        .map(
          (grant) => `<tr><td>${grant.resource_type === "artifact" ? `<a href="/a/${escapeHTML(grant.resource_id)}">${escapeHTML(grant.name)}</a>` : grant.resource_type === "project" ? `<a href="${escapeHTML(projectHref(grant.resource_id))}">${escapeHTML(grant.name)}</a>` : escapeHTML(grant.name)}<span class="kind">${TYPE_LABELS[grant.resource_type]}</span></td>
<td data-label="Role">${roleNow(grant.role, usable.get(grantKey(grant.resource_type, grant.resource_id)))}${grant.resource_type === "project" ? '<br><span class="small muted">and everything inside it</span>' : ""}</td><td data-label="Expires">${grant.expires_at ? escapeHTML(grant.expires_at.slice(0, 10)) : '<span class="muted">never</span>'}</td>
<td class="end"><form class="inline" method="post" action="${base}/grants/revoke"><input type="hidden" name="resource_type" value="${grant.resource_type}"><input type="hidden" name="resource_id" value="${escapeHTML(grant.resource_id)}"><button class="danger" type="submit">Remove</button></form></td></tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="none">Nothing: this agent can open only public links.</td></tr>`;
  const edit =
    sponsor && !agent.disabled_at
      ? `<form class="stack" method="post" action="${base}/grants"><fieldset><legend>Change what it can reach</legend>${picker(
          options,
          new Map(grants.map((grant) => [grantKey(grant.resource_type, grant.resource_id), grant.role]))
        )}</fieldset><p><button class="primary" type="submit">Save</button></p></form>`
      : "";
  const status = agent.disabled_at
    ? `<p class="notice">Disabled ${relativeTime(agent.disabled_at)}: its keys are revoked and it can do nothing.</p>`
    : `<details class="menu"><summary class="button danger">Disable this agent</summary><div class="confirm"><p class="small">Revokes every key it holds at once. It cannot be undone; make a new agent instead.</p><form method="post" action="${base}/disable"><button class="solid-danger" type="submit">Disable “${escapeHTML(agent.name)}”</button></form></div></details>`;
  const body = `<main>
<div class="page-head"><div><p class="kicker"><a href="/agents">Agents</a> /</p>
<h1>${escapeHTML(agent.name)}</h1>
<p class="lead">A ${escapeHTML(agent.agent_type ?? "custom")} agent made by ${escapeHTML(sponsorRow?.name || sponsorRow?.email || "someone")} ${relativeTime(agent.created_at)}.</p></div>
<div class="actions">${agent.disabled_at ? "" : status}</div></div>
${created ? newKeyPanel(config, created.secret, created.name, created.publishing, true) : ""}
<section class="block"><div class="block-head"><h2>Keys</h2></div>
<div class="table-wrap"><table class="stack"><thead>${KEY_TABLE_HEAD(false)}</thead><tbody>${keyRows(keys, (key) => `${base}/keys/${escapeHTML(key.id)}/revoke`, false)}</tbody></table></div>
${keyForm ? `<details class="create"><summary class="button">New key</summary><div class="panel">${keyForm}</div></details>` : ""}</section>
<section class="block"><div class="block-head"><h2>What it can reach</h2></div>
<div class="table-wrap"><table class="stack"><thead><tr><th>Name</th><th>Role</th><th>Expires</th><th class="end"></th></tr></thead><tbody>${grantRows}</tbody></table></div>
${edit ? `<details class="create"><summary class="button">Change what it can reach</summary><div class="panel">${edit}</div></details>` : ""}</section>
${agent.disabled_at ? status : ""}
</main>`;
  return htmlResponse(layout({ title: agent.name, caller, body, active: "agents" }));
}

type KeyForm = { name: string; scope: KeyScope; expiresAt: string | null; limits?: KeyLimits };

function readKeyForm(form: FormData): KeyForm {
  const name = keyName(String(form.get("name") ?? ""));
  const scope = form.get("scope") === "write" ? "write" : "read";
  return { name, scope, expiresAt: readExpiry(form), limits: readKeyLimits(form) };
}

/** When a key from a form with EXPIRY_OPTIONS expires; null for never. */
export function readExpiry(form: FormData): string | null {
  const days = String(form.get("expires_days") ?? "");
  if (days !== "" && !["30", "90", "365"].includes(days)) throw badRequest("Pick an expiry from the list");
  return days ? new Date(Date.now() + Number(days) * 86_400_000).toISOString() : null;
}

/** The restrictions a key form picked, undefined from a form that offered none, as before migration 0010. */
export function readKeyLimits(form: FormData): KeyLimits | undefined {
  const offered = form.has("tools_offered");
  const cap = String(form.get("max_visibility") ?? "");
  const projects = [...new Set(form.getAll("projects").map(String).filter(Boolean))];
  const review = form.has("review_offered") ? parseReviewKinds(form.getAll("review").map(String)) : [];
  if (!offered && !cap && projects.length === 0 && review.length === 0) return undefined;
  const picked = new Set(form.getAll("tool").map(String));
  for (const name of picked) if (!TOOLS_BY_NAME.has(name)) throw badRequest(`There is no tool named ${name}`);
  if (projects.length > MAX_KEY_PROJECTS) throw badRequest(`Limit a key to at most ${MAX_KEY_PROJECTS} folders`);
  const visibility = cap ? parseVisibility(cap, "max_visibility") : null;
  const named = KEY_TOOLS.some((tool) => NAMED_ONLY.has(tool.name) && picked.has(tool.name));
  const everyOther = KEY_TOOLS.every((tool) => NAMED_ONLY.has(tool.name) || picked.has(tool.name));
  const limits: KeyLimits = {
    // Every tool ticked means every tool, including ones added later, but NAMED_ONLY, which a key that may call one lists.
    tools: offered && (named || !everyOther) ? TOOLS.filter((tool) => picked.has(tool.name)).map((tool) => tool.name) : null,
    max_visibility: visibility === "public" ? null : visibility,
    projects: projects.length > 0 ? projects : null,
    ...(review.length > 0 ? { review } : {})
  };
  return limits.tools || limits.max_visibility || limits.projects || limits.review ? limits : undefined;
}

const toGB = (bytes: number) => Number((bytes / 1024 ** 3).toFixed(2));

/** Reports, takedowns and quotas, which all start with migration 0008. The one quota row is the team's. */
async function abuseSections(config: Config, keys: ApiKeyListing[]): Promise<string> {
  if (!(await abuseControlsMigrated(config))) {
    return `<section class="block" id="reports"><div class="block-head"><div><h2>Abuse and quotas</h2><p class="section-note">Starts once a person applies <code>migrations/0008_abuse.sql</code>.</p></div></div></section>`;
  }
  const [reports, down, usage, caps] = await Promise.all([listOpenReports(config), listTakenDown(config), listOrganizationUsage(config), oauthEnabled(config)]);
  const takedownForm = (id: string) =>
    `<form class="inline" method="post" action="/admin/artifacts/${escapeHTML(id)}/takedown"><input name="reason" required maxlength="500" placeholder="Reason the owner sees" aria-label="Takedown reason"><button class="danger" type="submit">Take down</button></form>`;
  const reportRows = reports.length
    ? reports
        .map(
          (report) => `<tr><td class="when">${relativeTime(report.created_at)}</td><td data-label="Page"><a href="/a/${escapeHTML(report.artifact_id)}">${escapeHTML(report.title)}</a><br><span class="small muted">${escapeHTML(report.owner)} · ${escapeHTML(report.visibility)}</span></td>
<td data-label="Report">${escapeHTML(report.reason)}${report.reporter_email ? `<br><span class="small muted">from ${escapeHTML(report.reporter_email)}</span>` : ""}</td>
<td class="end">${report.taken_down_at ? "Taken down" : takedownForm(report.artifact_id)} <form class="inline" method="post" action="/admin/reports/${escapeHTML(report.id)}/dismiss"><button type="submit">Dismiss</button></form></td></tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="none">No open reports.</td></tr>`;
  const downRows = down.length
    ? down
        .map(
          (artifact) => `<tr><td>${escapeHTML(artifact.title)}<br><code class="small">${escapeHTML(artifact.id)}</code></td><td data-label="Owner">${escapeHTML(artifact.owner)}</td><td data-label="Since">${relativeTime(artifact.taken_down_at)}</td><td data-label="Reason">${escapeHTML(artifact.takedown_reason)}</td>
<td class="end"><form class="inline" method="post" action="/admin/artifacts/${escapeHTML(artifact.id)}/reinstate"><button type="submit">Reinstate</button></form></td></tr>`
        )
        .join("")
    : `<tr><td colspan="5" class="none">Nothing is taken down.</td></tr>`;
  const usageRows = usage.length
    ? usage
        .map((row) => {
          const bytesLimit = row.quota_bytes ?? config.quotas.bytes;
          const artifactsLimit = row.quota_artifacts ?? config.quotas.artifacts;
          return `<tr><td data-label="${TEAM.name}">${TEAM.name}</td><td data-label="Artifacts">${row.artifacts} of ${artifactsLimit}</td><td data-label="Storage">${formatBytes(row.bytes)} of ${formatBytes(bytesLimit)}</td>
<td data-label="Override"><form class="inline" method="post" action="/admin/quotas/organizations"><input type="hidden" name="organization_id" value="${escapeHTML(row.organization_id)}">
<input name="quota_gb" inputmode="decimal" size="6" placeholder="${toGB(config.quotas.bytes)}" value="${row.quota_bytes === null ? "" : row.quota_bytes / 1024 ** 3}" aria-label="Storage quota in GB"> GB
<input name="quota_artifacts" inputmode="numeric" size="6" placeholder="${config.quotas.artifacts}" value="${row.quota_artifacts ?? ""}" aria-label="Artifact quota"> artifacts
${caps ? `<input name="max_connection_days" inputmode="numeric" size="6" placeholder="${config.maxConnectionDays ?? "any"}" value="${row.max_connection_days ?? ""}" aria-label="Longest OAuth connection in days"> days a connection lasts` : ""}
<button type="submit">Save</button></form></td></tr>`;
        })
        .join("")
    : `<tr><td colspan="4" class="none">No pages yet.</td></tr>`;
  const keyOptions = keys
    .filter((key) => !key.revoked_at)
    .map((key) => `<option value="${escapeHTML(key.id)}">${escapeHTML(key.principal_email ?? key.principal_name)} / ${escapeHTML(key.name)} (${escapeHTML(key.prefix)}…)</option>`)
    .join("");
  return `<section class="block" id="reports"><div class="block-head"><div><h2>Abuse reports</h2>
<p class="section-note">A takedown blocks the page for everyone; its owner sees your reason.</p></div></div>
<div class="table-wrap"><table class="stack"><thead><tr><th>When</th><th>Page</th><th>Report</th><th class="end"></th></tr></thead><tbody>${reportRows}</tbody></table></div></section>
<section class="block"><div class="block-head"><h2>Taken down</h2>
<form class="inline" method="post" action="/admin/takedowns"><input name="artifact" required placeholder="Artifact id or link" aria-label="Artifact id or link"><input name="reason" required maxlength="500" placeholder="Reason the owner sees" aria-label="Takedown reason"><button class="danger" type="submit">Take down</button></form></div>
<div class="table-wrap"><table class="stack"><thead><tr><th>Page</th><th>Owner</th><th>Since</th><th>Reason</th><th class="end"></th></tr></thead><tbody>${downRows}</tbody></table></div></section>
<section class="block" id="quotas"><div class="block-head"><div><h2>Quotas</h2>
<p class="section-note">Leave a field empty for the default.</p></div></div>
<div class="table-wrap"><table class="stack"><thead><tr><th>Team</th><th>Artifacts</th><th>Storage</th><th>Override</th></tr></thead><tbody>${usageRows}</tbody></table></div>
<div class="block-head sub"><h2>Publishes a day for one key</h2></div>
<form class="inline" method="post" action="/admin/quotas/keys"><select name="key_id" aria-label="Key">${keyOptions}</select>
<input name="quota_publishes_per_day" inputmode="numeric" size="6" placeholder="${config.quotas.publishesPerDay}" aria-label="Publishes a day"><button type="submit">Save</button></form></section>`;
}

/** Pages published with no key, against the cap, and the open reports on them: once there are any, or while publishing with no key is on. */
function unclaimedSection(config: Config, overview: Awaited<ReturnType<typeof unclaimedOverview>>): string {
  if (!overview || (!config.keyless.enabled && overview.live === 0 && overview.reports.length === 0)) return "";
  const rows = overview.reports.length
    ? overview.reports
        .map(
          (report) => `<tr><td class="when">${relativeTime(report.created_at)}</td><td data-label="Page">${escapeHTML(report.title)}<br><span class="small muted">${formatBytes(report.bytes)} · expires ${clock(report.expires_at)}</span></td>
<td data-label="Report">${escapeHTML(report.reason)}${report.reporter_email ? `<br><span class="small muted">from ${escapeHTML(report.reporter_email)}</span>` : ""}</td>
<td class="end"><form class="inline" method="post" action="/admin/unclaimed/${escapeHTML(report.page_id)}/remove"><button class="danger" type="submit">Remove</button></form> <form class="inline" method="post" action="/admin/unclaimed/reports/${escapeHTML(report.id)}/dismiss"><button type="submit">Dismiss</button></form></td></tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="none">No open reports.</td></tr>`;
  return `<section class="block" id="unclaimed"><div class="block-head"><div><h2>Unclaimed pages</h2>
<p class="section-note">${overview.live} of ${config.keyless.liveMax} waiting to be claimed${config.keyless.enabled ? "" : "; publishing with no key is off"}.</p></div></div>
<div class="table-wrap"><table class="stack"><thead><tr><th>When</th><th>Page</th><th>Report</th><th class="end"></th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}


const principalToggle = (id: string, disabled: boolean) =>
  `<form class="inline" method="post" action="/admin/principals/${escapeHTML(id)}/${disabled ? "enable" : "disable"}"><button type="submit"${disabled ? "" : ' class="danger"'}>${disabled ? "Enable" : "Disable"}</button></form>`;

/** The service accounts, with a form to add one and one to issue each a key. */
function servicesSection(services: Principal[], restricts: boolean, reviews: boolean): string {
  const serviceRows = services.length
    ? services
        .map(
          (service) => `<tr><td>${escapeHTML(service.name)}${service.disabled_at ? ' <span class="muted small">disabled</span>' : ""}</td><td data-label="Created">${relativeTime(service.created_at)}</td>
<td data-label="Issue a key"><form class="inline" method="post" action="/admin/services/${escapeHTML(service.id)}/keys">
<input name="name" required maxlength="100" placeholder="Key name, e.g. production" aria-label="Key name">
${SCOPE_SELECT}
<select name="expires_days" aria-label="Expiry"><option value="">Never expires</option><option value="365">1 year</option><option value="90">90 days</option></select>
<label class="check small" title="Lets this key read as a named person with X-Act-As, and publish with Read + write scope"><input type="checkbox" name="can_act_as" value="1"> can act for people</label>
${restricts ? `<details class="limits"><summary>Limits</summary>${keyLimits(true, "", true, reviews)}</details>` : ""}
<button type="submit">Create key</button></form></td><td class="end">${principalToggle(service.id, service.disabled_at !== null)}</td></tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="none">No service accounts yet.</td></tr>`;
  return `<section class="block" id="services"><div class="block-head"><div><h2>Service accounts</h2>
<p class="section-note">A key that <strong>can act for people</strong> can open anyone's private pages.</p></div>
<form class="inline" method="post" action="/admin/services"><input name="name" required pattern="[a-z0-9][a-z0-9-]{1,39}" placeholder="name, e.g. helpdesk" aria-label="Service name" title="Lowercase letters, digits and dashes"><button class="primary" type="submit">Add service account</button></form></div>
<div class="table-wrap"><table class="stack"><thead><tr><th>Name</th><th>Created</th><th>Issue a key</th><th class="end"></th></tr></thead><tbody>${serviceRows}</tbody></table></div></section>`;
}

function agentsSection(users: Principal[], agents: Principal[]): string {
  const sponsors = new Map(users.map((user) => [user.id, user.email ?? user.name]));
  const agentRows = agents.length
    ? agents
        .map(
          (agent) => `<tr><td><a href="/agents/${escapeHTML(agent.id)}">${escapeHTML(agent.name)}</a>${agent.disabled_at ? ' <span class="muted small">disabled</span>' : ""}</td><td data-label="Type">${escapeHTML(agent.agent_type ?? "custom")}</td>
<td data-label="Made by">${escapeHTML((agent.sponsor_id && sponsors.get(agent.sponsor_id)) ?? agent.sponsor_id ?? "")}</td><td data-label="Created">${relativeTime(agent.created_at)}</td><td class="end">${agent.disabled_at ? "" : principalToggle(agent.id, false)}</td></tr>`
        )
        .join("")
    : `<tr><td colspan="5" class="none">No agents yet.</td></tr>`;
  return `<section class="block" id="agents"><div class="block-head"><div><h2>Agents</h2>
<p class="section-note">Disabling an agent revokes its keys for good.</p></div></div>
<div class="table-wrap"><table class="stack"><thead><tr><th>Agent</th><th>Type</th><th>Made by</th><th>Created</th><th class="end"></th></tr></thead><tbody>${agentRows}</tbody></table></div></section>`;
}

/** Every key, which the admin rule's admins revoke. */
const allKeysSection = (keys: ApiKeyListing[]) => `<section class="block" id="keys"><div class="block-head"><h2>All API keys</h2></div>
<div class="table-wrap"><table class="stack"><thead>${KEY_TABLE_HEAD(true)}</thead><tbody>${keyRows(keys, (key) => `/admin/keys/${escapeHTML(key.id)}/revoke`, true)}</tbody></table></div></section>`;

type AdminTab = "team" | "folders" | "keys" | "pages" | "analytics" | "audit";

const ADMIN_TABS: [AdminTab, string, string][] = [
  ["team", "/admin", "Team"],
  ["folders", "/admin/folders", "Folders"],
  ["keys", "/admin/keys", "Keys"],
  ["pages", "/admin/pages", "Pages"],
  ["analytics", "/admin/analytics", "Analytics"],
  ["audit", "/admin/audit", "Audit"]
];
/** Admin's title and the team's tabs. On a phone the tabs scroll sideways. */
function adminHead(active: AdminTab): string {
  const tabs = ADMIN_TABS.map(([tab, href, label]) => `<a href="${href}"${tab === active ? ' aria-current="page"' : ""}>${label}</a>`);
  return `<div class="page-head"><div><h1>Admin</h1></div></div>
<div class="toolbar"><nav class="switch" aria-label="Admin" style="max-width: 100%; overflow-x: auto">${tabs.join("")}</nav></div>`;
}

const MEMBER_ROLE_LABELS: Record<MemberRole, string> = { member: "Member", admin: "Admin" };

const memberName = (member: Member) =>
  `${escapeHTML(member.principal.name)}${member.principal.email && member.principal.email !== member.principal.name ? `<br><span class="small muted">${escapeHTML(member.principal.email)}</span>` : ""}`;

/** A member as an admin of their organization manages them; one team's instance admins also disable them. */
function memberRow(caller: Caller, member: Member): string {
  const id = escapeHTML(member.principal.id);
  const name = escapeHTML(member.principal.name);
  const me = member.principal.id === caller.principal.id;
  const role = member.admin_by_rule
    ? `Admin <span class="muted small">by rule</span>`
    : me
      ? `${MEMBER_ROLE_LABELS[member.role]} <span class="muted small">you</span>`
      : `<form class="inline" method="post" action="/org/members/${id}/role"><select name="role" aria-label="Role of ${name}">${MEMBER_ROLES.map((option) => `<option value="${option}"${option === member.role ? " selected" : ""}>${MEMBER_ROLE_LABELS[option]}</option>`).join("")}</select><button type="submit">Save</button></form>`;
  const remove =
    member.admin_by_rule || me
      ? ""
      : `<details class="menu"><summary class="button danger">Remove</summary><div class="confirm"><p class="small">Ends their sessions, keys and roles here, and their agents here.</p>
<form method="post" action="/org/members/${id}/remove"><button class="solid-danger" type="submit">Remove ${name}</button></form></div></details>`;
  const disable = caller.isAdmin && !me ? ` ${principalToggle(member.principal.id, member.disabled)}` : "";
  const joined = `${relativeTime(member.joined_at)}${member.invited_by ? `<br><span class="small muted">invited by ${escapeHTML(member.invited_by)}</span>` : ""}`;
  return `<tr${member.disabled ? ' class="revoked"' : ""}><td>${memberName(member)}</td><td data-label="Role">${role}</td><td data-label="Joined">${joined}</td><td class="end">${remove}${disable}</td></tr>`;
}

/** The team's members, for its admins, with a form to invite someone. */
function membersSection(caller: Caller, members: Member[]): string {
  const invite = `<form class="inline" method="post" action="/org/members"><input type="email" name="email" required maxlength="254" placeholder="Email address" aria-label="Email address">
<select name="role" aria-label="Role">${MEMBER_ROLES.map((role) => `<option value="${role}">${MEMBER_ROLE_LABELS[role]}</option>`).join("")}</select><button class="primary" type="submit">Invite</button></form>`;
  return `<section class="block"><div class="block-head"><h2>Members</h2>
${invite}</div>
<div class="table-wrap"><table class="stack"><thead><tr><th>Member</th><th>Role</th><th>Joined</th><th class="end"></th></tr></thead><tbody>${members.map((member) => memberRow(caller, member)).join("")}</tbody></table></div></section>`;
}

const memberEmails = (members: Member[]) => `<datalist id="org-members">${members.map((member) => `<option value="${escapeHTML(member.principal.email ?? "")}">`).join("")}</datalist>`;

/** A set-password link an admin just made: shown this once, to send the person another way. */
const issuedPanel = (issued: IssuedLink) => `<div class="panel fresh"><h2>Send ${escapeHTML(issued.email)} this link now</h2>
<p class="muted">It is shown only once. Whoever opens it chooses this person's password and signs in, once, until ${clock(issued.expiresAt)}.</p>
<input class="secret" readonly value="${escapeHTML(issued.url)}" aria-label="Set-password link"></div>`;

/** Someone with password sign-in, with where their password stands and, for anyone but the admin, Reset and Remove. */
function passwordRow(caller: Caller, row: PasswordListing, now: string): string {
  const id = escapeHTML(row.principal_id);
  const who = `${escapeHTML(row.email)}${row.name && row.name !== row.email ? `<br><span class="small muted">${escapeHTML(row.name)}</span>` : ""}${row.disabled_at ? ' <span class="muted small">disabled</span>' : ""}`;
  const state = row.set_at
    ? `Set ${relativeTime(row.set_at)}`
    : row.link_expires_at && row.link_expires_at > now
      ? `Not chosen yet; the link works until ${clock(row.link_expires_at)}`
      : "Not chosen; the link expired";
  const actions =
    row.principal_id === caller.principal.id
      ? `<span class="small muted">Change yours on <a href="/settings#password">Settings</a></span>`
      : `<details class="menu"><summary class="button">Reset</summary><div class="confirm"><p class="small">Their password stops working and their sessions end. You get a new link to send them.</p>
<form method="post" action="/admin/passwords/${id}/reset"><button class="primary" type="submit">Reset password</button></form></div></details>
<details class="menu"><summary class="button danger">Remove</summary><div class="confirm"><p class="small">They can no longer sign in, and their sessions end. Their pages and keys stay until you disable them.</p>
<form method="post" action="/admin/passwords/${id}/remove"><button class="solid-danger" type="submit">Remove password sign-in</button></form></div></details>`;
  return `<tr><td>${who}</td><td data-label="Password">${state}</td><td class="end">${actions}</td></tr>`;
}

/** Who signs in with a password, for the admin rule's admins, with a form to add someone. */
async function passwordsSection(config: Config, caller: Caller): Promise<string> {
  if (!(await passwordsEnabled(config.store))) return waitingFor("Password sign-in", PASSWORDS_MIGRATION);
  const now = new Date().toISOString();
  const listed = await listPasswords(config.store);
  const rows = listed.length ? listed.map((row) => passwordRow(caller, row, now)).join("") : `<tr><td colspan="3" class="none">Nobody signs in with a password yet.</td></tr>`;
  return `<section class="block" id="passwords"><div class="block-head"><div><h2>Password sign-in</h2>
<p class="section-note">Adding someone or resetting a password gives you a link to send them. With it they choose their password within ${dayCount(SET_PASSWORD_LINK_DAYS)}.</p></div>
<form class="inline" method="post" action="/admin/passwords"><input type="email" name="email" required maxlength="254" placeholder="Email address" aria-label="Email address"><button class="primary" type="submit">Add person</button></form></div>
<div class="table-wrap"><table class="stack"><thead><tr><th>Person</th><th>Password</th><th class="end"></th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

function foldersSection(projects: OrganizationProject[]): string {
  const folderRows = projects.length
    ? projects
        .map((project) => `<tr><td>${escapeHTML(project.path)}</td><td data-label="Made by">${project.made_by ? escapeHTML(project.made_by) : '<span class="muted">nobody</span>'}</td><td data-label="Created">${relativeTime(project.created_at)}</td></tr>`)
        .join("")
    : `<tr><td colspan="3" class="none">No folders yet.</td></tr>`;
  return `<section class="block"><div class="block-head"><h2>Folders</h2></div>
<div class="table-wrap"><table class="stack"><thead><tr><th>Folder</th><th>Made by</th><th>Created</th></tr></thead><tbody>${folderRows}</tbody></table></div></section>`;
}

/** The keys that act in an organization, which its admins revoke, and the service accounts acting in it. */
function organizationKeysSection(keys: ApiKeyListing[], services: Principal[]): string {
  return `<section class="block"><div class="block-head"><div><h2>API keys</h2>
${services.length ? `<p class="section-note">Service accounts: ${services.map((service) => escapeHTML(service.name)).join(", ")}</p>` : ""}</div></div>
<div class="table-wrap"><table class="stack"><thead>${KEY_TABLE_HEAD(true)}</thead><tbody>${keyRows(keys, (key) => `/org/keys/${escapeHTML(key.id)}/revoke`, true)}</tbody></table></div></section>`;
}

/**
 * An admin opens no one's private page here either: only a page that is not private, or their own, links to the
 * viewer. An organization the caller does not belong to, which the instance's admins list, links only its public pages
 * and offers no Transfer. An owner also gets Share, which gives a role on the page through its usual sharing: an
 * override, which its owner hears of.
 */
function organizationArtifactRow(caller: Caller, artifact: OrganizationArtifact, member = true, owner = false): string {
  const id = escapeHTML(artifact.id);
  const own = member && artifact.owner.id === caller.principal.id;
  const opens = member ? artifact.visibility !== "private" || own : artifact.visibility === "public";
  const title = opens ? `<a href="/a/${id}">${escapeHTML(artifact.title)}</a>` : escapeHTML(artifact.title);
  const share = owner
    ? `<details class="menu"><summary class="button">Share</summary><div><h3>Share as an owner</h3><form class="inline" method="post" action="/org/artifacts/${id}/share"><input type="email" name="email" required list="org-members" placeholder="Email address" aria-label="Email address"><select name="role" aria-label="Role">${roleOptions(shareCeiling(caller, "artifact", "admin") ?? "viewer")}</select>${expiryField(null)}<button type="submit">Share</button></form>
<p class="small muted">Gives a role on this page whatever you hold on it; give yourself one to open it. ${escapeHTML(artifact.owner.email ?? artifact.owner.name)} is told and can remove it, and the audit log marks it as an override.</p></div></details> `
    : "";
  const transfer = `<details class="menu"><summary class="button">Transfer</summary><div><h3>Transfer to another member</h3><form class="inline" method="post" action="/org/artifacts/${id}/transfer"><input type="email" name="email" required list="org-members" placeholder="New owner's email" aria-label="New owner's email"><button type="submit">Transfer</button></form></div></details>`;
  return `<tr><td>${title}</td><td data-label="Owner">${escapeHTML(artifact.owner.email ?? artifact.owner.name)}</td>
<td data-label="Folder">${artifact.project ? escapeHTML(artifact.project.path) : '<span class="muted">none</span>'}</td><td data-label="Visibility">${visibilityBadge(artifact.visibility, own)}</td><td data-label="Updated">${relativeTime(artifact.updated_at)}</td>
${member ? `<td class="end">${share}${transfer}</td>` : ""}</tr>`;
}

/** An organization's pages, newest first and filtered by owner, listed on `base`. */
async function pagesSection(config: Config, caller: Caller, organization: OrganizationSummary, url: URL, base: string): Promise<string> {
  const owner = url.searchParams.get("owner")?.trim() ?? "";
  const pages = await artifactsOf(config, organization, { ownerEmail: owner || undefined, limit: 50, cursor: url.searchParams.get("cursor") ?? undefined });
  const overrides = isOwner(config, caller);
  const pageRows = pages.artifacts.length
    ? pages.artifacts.map((artifact) => organizationArtifactRow(caller, artifact, true, overrides)).join("")
    : `<tr><td colspan="6" class="none">${owner ? `Nothing owned by ${escapeHTML(owner)}.` : "No pages yet."}</td></tr>`;
  const older = pages.next_cursor ? `<a class="next" href="${base}?${escapeHTML(new URLSearchParams({ ...(owner ? { owner } : {}), cursor: pages.next_cursor }).toString())}">Older →</a>` : "";
  const note = overrides ? "As an owner, you can share any page here, a private one included. Transfer gives a page whose owner left to another member." : "Transfer gives a page whose owner left to another member.";
  return `<section class="block"><div class="block-head"><div><h2>Pages</h2>
<p class="section-note">${note}</p></div>
<form class="inline" method="get" action="${base}"><input type="email" name="owner" value="${escapeHTML(owner)}" list="org-members" placeholder="Owner's email" aria-label="Owner's email"><button type="submit">Filter</button>${owner ? ` <a href="${base}">All pages</a>` : ""}</form></div>
<div class="table-wrap"><table class="stack"><thead><tr><th>Page</th><th>Owner</th><th>Folder</th><th>Visibility</th><th>Updated</th><th class="end"></th></tr></thead><tbody>${pageRows}</tbody></table></div>
${older}</section>`;
}

/** /org's analytics: the organization's pages over the last days, and how long it keeps views. */
function organizationAnalyticsSection(config: Config, caller: Caller, analytics: OrganizationAnalytics): string {
  // An admin opens no one's private page here either.
  const opens = (artifact: ViewedArtifact) => artifact.visibility !== "private" || artifact.owner_id === caller.principal.id;
  const kept = analytics.retention_days === config.analyticsDays ? "" : String(analytics.retention_days);
  return `<section class="block"><div class="block-head"><div><h2>Analytics</h2>
<p class="section-note">Last ${PANEL_DAYS} days, every page of the team</p></div></div>
<section class="analytics">${panelBody(analytics, bars("Most viewed", pageRows(analytics.artifacts, opens)), bars("From", referrerRows(analytics)))}
<form class="inline" method="post" action="/org/analytics"><label class="small">Keep views for <input type="number" name="analytics_days" min="1" max="${MAX_ANALYTICS_DAYS}" value="${kept}" placeholder="${config.analyticsDays}" aria-label="Days to keep views"> days</label><button type="submit">Save</button></form></section></section>`;
}

const waitingFor = (heading: string, migration: string) =>
  `<section class="block"><div class="block-head"><div><h2>${heading}</h2><p class="section-note">Starts once a person applies <code>migrations/${migration}</code>.</p></div></div></section>`;
const MEMBERS_MIGRATION = "0011_organizations_audit.sql";

type TeamTab = "team" | "folders" | "keys" | "pages" | "analytics";

/** What one tab of one team's Admin holds: the team's, null before migration 0011, for its admins, and the instance's for the admin rule's. */
type TeamSection = (config: Config, caller: Caller, team: OrganizationSummary | null, url: URL, created?: CreatedKey) => Promise<string>;

const TEAM_SECTIONS: Record<TeamTab, TeamSection> = {
  async team(config, caller, team) {
    const [members, users] = await Promise.all([team ? membersOf(config, team) : [], caller.isAdmin ? listPrincipals(config.store, "user") : []]);
    const membersBlock = team ? membersSection(caller, members) : waitingFor("Members", MEMBERS_MIGRATION);
    if (!caller.isAdmin) return membersBlock;
    const inside = new Set(members.map((member) => member.principal.id));
    const outside = users.filter((user) => !inside.has(user.id));
    const note = `<p class="section-note">Admins are ${escapeHTML(describeAdminRule(config.auth))}. Disabling someone also disables their agents for good.</p>`;
    const passwords = config.auth.provider === "password" ? `\n${await passwordsSection(config, caller)}` : "";
    if (outside.length === 0) return `${membersBlock}\n${note}${passwords}`;
    const outsideRows = outside
      .map(
        (user) => `<tr><td>${escapeHTML(user.email)}</td><td data-label="Name">${escapeHTML(user.name)}</td><td data-label="Joined">${relativeTime(user.created_at)}</td>
<td class="end">${user.id === caller.principal.id ? "" : principalToggle(user.id, user.disabled_at !== null)}</td></tr>`
      )
      .join("");
    return `${membersBlock}
<section class="block"><div class="block-head"><div><h2>Not in the team</h2>
${note}</div></div>
<div class="table-wrap"><table class="stack"><thead><tr><th>Email</th><th>Name</th><th>Joined</th><th class="end"></th></tr></thead><tbody>${outsideRows}</tbody></table></div></section>${passwords}`;
  },
  async folders(config, caller, team) {
    return team ? foldersSection(await projectsOf(config, team)) : waitingFor("Folders", MEMBERS_MIGRATION);
  },
  async keys(config, caller, team, url, created) {
    if (!caller.isAdmin) {
      return team ? organizationKeysSection(...(await Promise.all([keysOf(config, team), servicesOf(config)]))) : waitingFor("API keys", MEMBERS_MIGRATION);
    }
    const [services, users, agents, keys, restricts, reviews] = await Promise.all([
      listPrincipals(config.store, "service"),
      listPrincipals(config.store, "user"),
      listPrincipals(config.store, "agent"),
      listKeys(config.store),
      restrictionsEnabled(config.store),
      reviewsEnabled(config)
    ]);
    return `${created ? newKeyPanel(config, created.secret, created.name, created.publishing) : ""}
${servicesSection(services, restricts, reviews)}
${allKeysSection(keys)}
${agentsSection(users, agents)}`;
  },
  async pages(config, caller, team, url) {
    const [pages, members] = team ? await Promise.all([pagesSection(config, caller, team, url, "/admin/pages"), membersOf(config, team)]) : [waitingFor("Pages", MEMBERS_MIGRATION), []];
    if (!caller.isAdmin) return `${pages}${memberEmails(members)}`;
    const [keys, unclaimed] = await Promise.all([listKeys(config.store), unclaimedOverview(config)]);
    return `${pages}${memberEmails(members)}${await abuseSections(config, keys)}${unclaimedSection(config, unclaimed)}`;
  },
  async analytics(config, caller, team) {
    if (!team) return waitingFor("Analytics", MEMBERS_MIGRATION);
    if (!(await recordsViews(config.store))) return waitingFor("Analytics", "0018_views.sql");
    return organizationAnalyticsSection(config, caller, await organizationAnalytics(config, team, lastDays(PANEL_DAYS)));
  }
};

/**
 * /admin and its tabs: the team's members, folders, keys, pages and analytics, for its admins, and the instance's
 * accounts for the admin rule's. `issued` is a set-password link the form that led here made.
 */
async function teamAdminPage(config: Config, caller: Caller, tab: TeamTab, url: URL, created?: CreatedKey, issued?: IssuedLink): Promise<Response> {
  // WHY: an admin role a grant on the team gives counts here as it does in every admin tool.
  const byGrant = async () => accessTo(caller, { type: "org", id: TEAM.id }, await heldGrants(config, caller))?.role === "admin";
  if (!caller.organizationAdmin && !caller.isAdmin && !(await byGrant())) throw notFound();
  const team = (await recordsMembers(config.store)) ? await authorizeOrganization(config, caller, "members", TEAM.id, "Opening the team's admin page") : null;
  const body = `<main>
${adminHead(tab)}
${issued ? issuedPanel(issued) : ""}
${await TEAM_SECTIONS[tab](config, caller, team, url, created)}
</main>`;
  return htmlResponse(layout({ title: "Admin", caller, body, active: "admin" }));
}

/** The audit filter in a page's query, by the names list_audit_events takes. */
function auditQuery(url: URL): { filters: AuditFilters; params: Record<string, string> } {
  const params = Object.fromEntries(
    AUDIT_FILTERS.flatMap((field) => {
      const value = url.searchParams.get(field)?.trim();
      return value ? [[field, value]] : [];
    })
  );
  return { filters: parseAuditFilters(params), params };
}

function auditRow(event: AuditEvent): string {
  const person = (principal: AuditEvent["actor"]) => escapeHTML(principal.email ?? principal.name);
  const who = `${person(event.actor)}${event.actor.kind && event.actor.kind !== "user" ? ` <span class="muted small">${escapeHTML(event.actor.kind)}</span>` : ""}${event.on_behalf_of ? `<br><span class="small muted">for ${person(event.on_behalf_of)}</span>` : ""}${event.sponsor ? `<br><span class="small muted">agent of ${person(event.sponsor)}</span>` : ""}`;
  const about = [
    event.artifact ? `<a href="/a/${escapeHTML(event.artifact.id)}">${escapeHTML(event.artifact.title ?? event.artifact.id)}</a>` : null,
    event.project ? `<span class="small">folder ${escapeHTML(event.project.name ?? event.project.id)}</span>` : null,
    event.target ? `<span class="small">${person(event.target)}</span>` : null
  ].filter(Boolean);
  const override = event.detail.override === OWNER_OVERRIDE ? `<br><span class="status status-changed">Owner override</span>` : "";
  const action = `${escapeHTML(event.action)}${override}${event.result === "denied" ? `<br><span class="status status-removed">Refused: ${escapeHTML(event.deny_reason ?? "")}</span>` : ""}`;
  const from = [event.surface, event.key ? `key ${event.key.name ?? event.key.id}` : null, event.client_name, event.ip].filter(Boolean).map((part) => escapeHTML(part)).join("<br>");
  return `<tr><td class="when">${relativeTime(event.at)}</td><td data-label="Who">${who}</td><td data-label="Action">${action}</td><td data-label="About">${about.join("<br>")}</td>
<td data-label="From" class="small">${from}</td><td class="small muted detail">${escapeHTML(JSON.stringify(event.detail))}</td></tr>`;
}

/** /admin/audit: the team's audit log, filtered by the query, newest first, with the same filter as CSV and the team's webhooks. */
async function auditPage(config: Config, caller: Caller, url: URL): Promise<Response> {
  const { filters, params } = auditQuery(url);
  const [{ events, next_cursor }, webhooksOn] = await Promise.all([
    listAuditEvents(config, caller, filters, { limit: 50, cursor: url.searchParams.get("cursor") ?? undefined }),
    webhooksEnabled(config)
  ]);
  const base = "/admin/audit";
  const query = (extra: Record<string, string> = {}) => escapeHTML(new URLSearchParams({ ...params, ...extra }).toString());
  const csv = `<a class="button" href="${base}.csv?${query()}" title="Newest ${MAX_CSV_EVENTS.toLocaleString("en-US")} events of this filter">Download CSV</a>`;
  const head = `${adminHead("audit")}
<div class="block-head"><h2>Audit log</h2><div class="actions">${webhooksOn ? '<a class="button" href="/admin/webhooks">Webhooks</a> ' : ""}${csv}</div></div>`;
  const input = (field: (typeof AUDIT_FILTERS)[number], label: string, type = "text") =>
    `<input type="${type}" name="${field}"${field === "action" ? ` maxlength="${MAX_ACTION}"` : ""} value="${escapeHTML(params[field] ?? "")}" placeholder="${label}" aria-label="${label}">`;
  const results = `<select name="result" aria-label="Result"><option value="">Any result</option>${RESULTS.map((result) => `<option value="${result}"${params.result === result ? " selected" : ""}>${result === "ok" ? "Done" : "Refused"}</option>`).join("")}</select>`;
  const rows = events.length ? events.map(auditRow).join("") : `<tr><td colspan="6" class="none">No events match.</td></tr>`;
  const body = `<main>
${head}
<form class="filters" method="get" action="${base}">${input("actor", "Who (email)")}${input("action", "Action, e.g. artifact.*")}${input("artifact_id", "Page id")}${input("project_id", "Folder id")}${results}
<label class="small">From ${input("since", "From", "date")}</label><label class="small">to ${input("until", "To", "date")}</label><button type="submit">Filter</button></form>
<div class="table-wrap"><table class="stack"><thead><tr><th>When</th><th>Who</th><th>Action</th><th>About</th><th>From</th><th>Detail</th></tr></thead><tbody>${rows}</tbody></table></div>
${next_cursor ? `<a class="next" href="${base}?${query({ cursor: next_cursor })}">Older →</a>` : ""}
</main>`;
  return htmlResponse(layout({ title: "Audit log", caller, body, active: "admin" }));
}

async function auditDownload(config: Config, caller: Caller, url: URL): Promise<Response> {
  const { organization, csv } = await auditCSV(config, caller, auditQuery(url).filters);
  const filename = `audit-${organization.id}-${new Date().toISOString().slice(0, 10)}.csv`;
  return new Response(csv, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${filename}"`, "cache-control": "private, no-store" }
  });
}

const DELIVERY_STATES: Record<DeliveryStatus, { label: string; tone: string }> = {
  pending: { label: "Pending", tone: "same" },
  failed: { label: "Retrying", tone: "changed" },
  delivered: { label: "Delivered", tone: "added" },
  dead: { label: "Dead", tone: "removed" }
};

const utc = (iso: string) => `<time datetime="${escapeHTML(iso)}">${escapeHTML(utcMinute(iso).replace("T", " "))} UTC</time>`;

/** A box for each event type, all ticked unless the webhook takes fewer. */
function eventTypeChoices(selected: EventType[] | null): string {
  const boxes = EVENT_TYPES.map((type) => `<label class="check"><input type="checkbox" name="event_type" value="${type}"${selected === null || selected.includes(type) ? " checked" : ""}> ${type}</label>`);
  return `<div class="tools">${boxes.join("")}</div>`;
}

/** The types a webhook form ticked; every one ticked is every type, ones added later included. */
function readEventTypes(form: FormData): EventType[] | null {
  const picked = new Set(form.getAll("event_type").map((type) => oneOf(EVENT_TYPES, type, "event_type")));
  if (picked.size === 0) throw badRequest("Tick at least one event");
  return EVENT_TYPES.every((type) => picked.has(type)) ? null : EVENT_TYPES.filter((type) => picked.has(type));
}

const webhookHost = (webhook: Pick<Webhook, "url">) => new URL(webhook.url).host;
const webhooksHref = (webhook: Pick<Webhook, "project_id">) => (webhook.project_id ? `/projects/${webhook.project_id}/webhooks` : "/admin/webhooks");
const eventsLabel = (webhook: Webhook) => (webhook.event_types === null ? "Every event" : countOf(webhook.event_types.length, "event type"));

/** /admin/webhooks and /projects/<id>/webhooks: the team's or a folder's webhooks, for its admins, and a form for a new one. */
async function webhooksPage(config: Config, caller: Caller, request: ScopeRequest): Promise<Response> {
  const listing = await listWebhooks(config, caller, request);
  const project = listing.project_id ? await getLiveProject(config, listing.project_id) : null;
  const home = { href: "/admin/audit", label: "Admin" };
  const back = project ? { href: projectHref(project.id), label: pathOfProject(project) } : home;
  const rows = listing.webhooks.length
    ? listing.webhooks
        .map((webhook) => {
          const href = `/webhooks/${escapeHTML(webhook.id)}`;
          return `<tr><td><a href="${href}">${escapeHTML(webhookHost(webhook))}</a><br><span class="small muted">${escapeHTML(webhook.url)}</span></td>
<td data-label="Events">${eventsLabel(webhook)}</td><td data-label="Status">${webhook.active ? "Active" : "Paused"}</td>
<td data-label="Created">${relativeTime(webhook.created_at)}${webhook.created_by ? `<br><span class="small muted">by ${escapeHTML(webhook.created_by.name)}</span>` : ""}</td><td><a class="button" href="${href}">Manage</a></td></tr>`;
        })
        .join("")
    : `<tr><td colspan="5" class="muted">No webhooks yet.</td></tr>`;
  const body = `<main>
<p class="kicker"><a href="${escapeHTML(back.href)}">${escapeHTML(back.label)}</a></p>
<h1>Webhooks</h1>
<table class="stack"><thead><tr><th>Endpoint</th><th>Events</th><th>Status</th><th>Created</th><th></th></tr></thead><tbody>${rows}</tbody></table>
<h2>Add a webhook</h2>
<form class="stack" method="post" action="${escapeHTML(webhooksHref(listing))}">
<input type="url" name="url" required maxlength="2000" placeholder="https://example.com/hooks/artifacts" aria-label="Endpoint URL">
<fieldset><legend>Events</legend>${eventTypeChoices(null)}</fieldset>
<p><button class="primary" type="submit">Add webhook</button></p></form>
<p class="small muted">Each POST is signed, and failed sends are retried for about 12 hours.</p>
</main>`;
  return htmlResponse(layout({ title: "Webhooks", caller, body, active: project ? "gallery" : "admin" }));
}

function deliveryRow(webhook: Webhook, delivery: Delivery): string {
  const replay =
    delivery.status === "delivered" || delivery.status === "dead"
      ? `<form class="inline" method="post" action="/webhooks/${escapeHTML(webhook.id)}/deliveries/${escapeHTML(delivery.id)}/replay"><button type="submit">Replay</button></form>`
      : "";
  const answer = [delivery.response_status === null ? "" : String(delivery.response_status), delivery.error ? `<span class="small muted">${escapeHTML(delivery.error)}</span>` : ""]
    .filter(Boolean)
    .join(" ");
  const when =
    delivery.status === "delivered" && delivery.delivered_at
      ? relativeTime(delivery.delivered_at)
      : delivery.status === "failed" && delivery.next_attempt_at
        ? `next ${utc(delivery.next_attempt_at)}`
        : "";
  return `<tr><td>${relativeTime(delivery.created_at)}</td><td data-label="Event">${escapeHTML(delivery.event_type ?? "unknown")} <span class="small muted">#${delivery.event_id}</span>${delivery.replay_of ? '<br><span class="small muted">replay</span>' : ""}</td>
<td data-label="Status"><span class="status status-${DELIVERY_STATES[delivery.status].tone}">${DELIVERY_STATES[delivery.status].label}</span></td><td data-label="Attempts">${delivery.attempt}</td>
<td data-label="Response">${answer}</td><td data-label="When">${when}</td><td>${replay}</td></tr>`;
}

/** /webhooks/<id>: one webhook's settings and delivery log; `secret` is a new one, shown this once. */
async function webhookPage(config: Config, caller: Caller, id: string, url: URL, secret?: string): Promise<Response> {
  const webhook = await readWebhook(config, caller, id);
  const shown = DELIVERY_STATUSES.find((option) => option === url.searchParams.get("status"));
  const { deliveries, next_cursor } = await listDeliveries(config, caller, id, { status: shown, limit: 50, cursor: url.searchParams.get("cursor") ?? undefined });
  const base = `/webhooks/${escapeHTML(webhook.id)}`;
  const statuses = ['<option value="">Every status</option>', ...DELIVERY_STATUSES.map((option) => `<option value="${option}"${option === shown ? " selected" : ""}>${DELIVERY_STATES[option].label}</option>`)].join("");
  const rows = deliveries.length ? deliveries.map((delivery) => deliveryRow(webhook, delivery)).join("") : `<tr><td colspan="7" class="muted">Nothing sent yet.</td></tr>`;
  const older = next_cursor ? `<a class="next" href="${base}?${escapeHTML(new URLSearchParams({ ...(shown ? { status: shown } : {}), cursor: next_cursor }).toString())}">Older →</a>` : "";
  const body = `<main>
<p class="kicker"><a href="${escapeHTML(webhooksHref(webhook))}">Webhooks</a></p>
<h1>${escapeHTML(webhookHost(webhook))}</h1>
<p class="lead">${webhook.active ? "Active" : "Paused"} · ${eventsLabel(webhook)} · secret …${escapeHTML(webhook.secret_hint)}</p>
${webhook.active ? "" : `<p class="small muted">Paused: nothing is sent, and what happens meanwhile is skipped.</p>`}
${secret ? `<div class="panel"><h2>Copy the signing secret now</h2><p class="muted">It is shown only once.</p><input class="secret" readonly value="${escapeHTML(secret)}" aria-label="Signing secret"></div>` : ""}
<h2>Settings</h2>
<form class="stack" method="post" action="${base}">
<input type="url" name="url" required maxlength="2000" value="${escapeHTML(webhook.url)}" aria-label="Endpoint URL">
<fieldset><legend>Events</legend>${eventTypeChoices(webhook.event_types)}</fieldset>
<p><button class="primary" type="submit">Save</button></p></form>
<div class="crumbs-row"><div class="actions"><form class="inline" method="post" action="${base}/active"><input type="hidden" name="active" value="${!webhook.active}"><button type="submit">${webhook.active ? "Pause" : "Resume"}</button></form>
<details class="menu"><summary class="button">Rotate secret</summary><div><p class="small">The old secret stops working at once.</p><form method="post" action="${base}/rotate"><button type="submit">Rotate secret</button></form></div></details>
<details class="menu"><summary class="button danger">Delete</summary><div><p class="small">It sends nothing more.</p><form method="post" action="${base}/delete"><button class="danger" type="submit">Delete this webhook</button></form></div></details></div></div>
<h2 id="deliveries">Deliveries</h2>
<form class="inline" method="get" action="${base}"><select name="status" aria-label="Status">${statuses}</select><button type="submit">Filter</button></form>
<table class="stack"><thead><tr><th>Queued</th><th>Event</th><th>Status</th><th>Attempts</th><th>Response</th><th>When</th><th></th></tr></thead><tbody>${rows}</tbody></table>
${older}
</main>`;
  return htmlResponse(layout({ title: "Webhook", caller, body, active: webhook.project_id ? "gallery" : "admin" }));
}

const NOTIFICATION_LABELS: Record<NotificationKind, string> = {
  shared: "Shared with you",
  comment: "Comments and replies",
  mention: "Mentions",
  review: "Review requests",
  expiring: "Shares about to expire"
};

/** With password sign-in, the form that changes the person's own password, and a note once it has. */
function passwordSettings(config: Config, caller: Caller, url: URL): string {
  if (config.auth.provider !== "password") return "";
  const field = (name: string, label: string, autocomplete: string, minimum: boolean) =>
    `<label>${label} <input type="password" name="${name}" required${minimum ? ` minlength="${MIN_PASSWORD}"` : ""} autocomplete="${autocomplete}"></label>`;
  return `<section class="block" id="password"><div class="block-head"><div><h2>Password</h2>
<p class="section-note">${url.searchParams.get("password") === "changed" ? "Changed. You are still signed in here, and signed out everywhere else." : "Changing it signs you out everywhere else."}</p></div></div>
<form class="stacked" method="post" action="/settings/password">
<input type="email" name="email" value="${escapeHTML(caller.principal.email ?? "")}" autocomplete="username" hidden>
${field("current", "Current password", "current-password", false)}
${field("password", "New password", "new-password", true)}
${field("repeat", "Repeat the new password", "new-password", true)}
<p class="muted small">${escapeHTML(PASSWORD_HINT)}</p>
<p><button class="primary" type="submit">Change password</button></p></form></section>`;
}

/** How the signed-in person hears about each kind of notification, among the ways this server reaches people, and their password. */
async function settingsPage(config: Config, caller: Caller, url: URL): Promise<Response> {
  const channels = channelsOf(config);
  const section = (note: string, form = "") =>
    `<section class="block"><div class="block-head"><div><h2>Notifications</h2>${note ? `<p class="section-note">${note}</p>` : ""}</div></div>${form}</section>`;
  let notifications: string;
  if (!(await notificationsEnabled(config))) notifications = section("Notifications are not enabled yet.");
  else if (channels.length === 0) notifications = section("This server sends no notifications yet.");
  else {
    const { settings } = await getNotificationSettings(config, caller);
    const both = channels.length === 2;
    const choices: [NotificationSetting, string][] = [
      ["default", both ? "Slack, or email" : channels[0] === "slack" ? "Slack" : "Email"],
      ...(both ? ([["slack", "Slack"], ["email", "Email"]] as [NotificationSetting, string][]) : []),
      ["off", "Off"]
    ];
    const select = (kind: NotificationKind) => {
      // A setting for a way this server no longer reaches people shows as the default it falls back to.
      const current = choices.some(([offered]) => offered === settings[kind]) ? settings[kind] : "default";
      const options = choices.map(([value, label]) => `<option value="${value}"${value === current ? " selected" : ""}>${label}</option>`).join("");
      return `<select name="${kind}" aria-label="${NOTIFICATION_LABELS[kind]}">${options}</select>`;
    };
    const rows = NOTIFICATION_KINDS.map((kind) => `<tr><td>${NOTIFICATION_LABELS[kind]}</td><td>${select(kind)}</td></tr>`).join("");
    notifications = section(
      "",
      `<form method="post" action="/settings/notifications"><div class="table-wrap"><table><thead><tr><th>Tell me about</th><th>By</th></tr></thead><tbody>${rows}</tbody></table></div>
<p><button class="primary" type="submit">Save</button></p></form>`
    );
  }
  const body = `<main class="narrow">
<div class="page-head"><div><h1>Settings</h1></div></div>
${notifications}
${passwordSettings(config, caller, url)}
</main>`;
  return htmlResponse(layout({ title: "Settings", caller, body, active: "settings" }));
}

function aboutPage(config: Config, caller: Caller | null): Response {
  const body = `<main class="about narrow">
<div class="page-head"><div><h1>About</h1>
<p class="lead">People and agents publish HTML pages here, each with its own link.</p></div></div>
<h2>How a page works</h2>
<ul>
<li>Every page has an owner, a stable link, and a version for each publish. Older versions stay readable from the Versions menu, which also compares any two versions and lets the owner restore an earlier one as the next version.</li>
<li>A page starts private. Its owner can share it with people and agents, with its team or with anyone who has the link, and can delete it. Deleting breaks the link for everyone at once and moves the page to its owner's trash for ${dayCount(config.trashDays)}, where it can be restored; after that every version is gone for good.</li>
<li>Pages are filed in projects: folders of their team, nested up to ${MAX_DEPTH} deep. A new page lands in General unless its publisher picked another folder, and its admins can move it. Sharing a folder gives its role on everything inside it.</li>
<li>Star a page or a folder to keep it under Favorites.</li>
<li>Pages run in a separate, locked-down origin, so a page's scripts cannot see your sign-in or anyone's data.</li>
</ul>
<h2>Who can see a page</h2>
<dl class="terms">
<dt>Only me</dt><dd>Just the owner, and whoever it is shared with. Others it was shared with see it as Private.</dd>
<dt>Team</dt><dd>Anyone signed in from the team saved on the page. It shows under Team in their gallery.</dd>
<dt>Public</dt><dd>Anyone with the link, signed in or not. It is still listed only to the team saved on the page, and to whoever starred it.</dd>
<dt>Shared</dt><dd>People and agents it, or a folder it is in, was shared with, each with a role: a viewer opens it, a commenter also comments, an editor also publishes and edits, an admin also shares, moves and deletes it.</dd>
</dl>
<p>A page saves its owner's team on each publish and visibility change.</p>
<h2>Publishing</h2>
<p>Publish with a key from Agents, over MCP at <code>${escapeHTML(config.appOrigin)}/mcp</code> or the REST API at <code>${escapeHTML(config.appOrigin)}/api/v1</code>.</p>
<dl class="terms">
<dt>${SCOPE_LABELS.write}</dt><dd>The key can list, open, publish, change visibility, delete and restore its holder's artifacts.</dd>
<dt>${SCOPE_LABELS.read}</dt><dd>The key can list and open, nothing more.</dd>
<dt>Restrictions</dt><dd>A key can be held to some tools, a visibility cap and some folders.</dd>
<dt>Agent</dt><dd>An identity for one agent instance, such as Claude on a laptop, with keys of its own and only the roles the person who made it gave it, never more than they hold at the time.</dd>
<dt>Service account</dt><dd>An identity for a system, such as a helpdesk bot, so it publishes under its own name rather than a person's key. Admins manage them.</dd>
</dl>
<h2>Admins</h2>
<p>Being an admin opens no page.</p>
</main>`;
  return htmlResponse(layout({ title: "About", caller, body, active: "about" }));
}

/** A form field holding JSON, which a page's script filled; empty is null. */
function parseFormJSON(value: string, field: string): unknown {
  if (value === "") return null;
  try {
    return JSON.parse(value);
  } catch {
    throw badRequest(`${field} is not JSON`);
  }
}

/** An empty field is null, the default. */
function optionalQuota(form: FormData, field: string, label: string, whole = false): number | null {
  const raw = String(form.get(field) ?? "").trim();
  if (raw === "") return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || (whole && !Number.isSafeInteger(value))) {
    throw badRequest(`${label} must be ${whole ? "a whole number" : "a number"} of 0 or more, or empty for the default`);
  }
  return value;
}

/** A key that acts as its holder can publish, so someone who cannot publish never gets one; an agent's key holds only the agent's roles. */
async function assertCanPublish(config: Config, caller: Caller): Promise<void> {
  if (!caller.canPublish) await refuse(config, caller, "key.create", forbidden("API keys are for people who can publish"));
}

/** A new key for an agent the caller sponsors, at most AGENT_LIVE_KEYS live at once, shown once. */
async function mintForAgent(config: Config, caller: Caller, agent: Pick<Principal, "id" | "name" | "disabled_at">, key: KeyForm, limits: KeyLimits | undefined): Promise<Response> {
  const minted = await mintKeyForAgent(config, caller, agent, { name: key.name, scope: key.scope, canActAs: false, createdBy: caller.principal.id, expiresAt: key.expiresAt, limits }, new Date().toISOString());
  return agentPage(config, caller, agent.id, { secret: minted.secret, name: `${agent.name} / ${key.name}`, publishing: publishes(key.scope, limits), agent: true });
}

/** Pages and their form posts. Every POST here has already passed the same-origin check in worker.ts. */
export async function handlePage(config: Config, caller: Caller | null, request: Request, url: URL): Promise<Response> {
  const path = url.pathname;
  const viewMatch = path.match(/^\/a\/([\w-]+)(\/source)?$/);
  if (request.method === "GET" && viewMatch) {
    try {
      return await (viewMatch[2] ? sourceText(config, caller, viewMatch[1], url) : viewer(config, caller, request, viewMatch[1], url));
    } catch (error) {
      if (!caller && error instanceof HTTPError && error.status === 404 && fetchesPreviews(request)) return privateCard(config, url);
      // WHY: only a public page opens signed out; for anything else signing in may be all that is missing.
      if (!caller && error instanceof HTTPError && error.status === 404) return signInRedirect(`${path}${url.search}`, 302);
      throw error;
    }
  }
  if (request.method === "GET") {
    const picture = path.match(/^\/a\/([\w-]+)\/thumbnail$/);
    if (picture) return artifactThumbnail(config, caller, picture[1], url);
    const linkPicture = path.match(/^\/s\/([\w-]+)\/thumbnail$/);
    if (linkPicture) return linkThumbnail(config, linkPicture[1]);
    const signedPicture = path.match(/^\/thumbnails\/([\w.-]+)$/);
    if (signedPicture) return signedThumbnail(config, signedPicture[1]);
  }
  if (request.method === "GET" && path === "/about") return aboutPage(config, caller);
  // An embed never reads the session: it shows what anyone may see, whoever's browser frames it.
  const embedMatch = path.match(/^\/(?:embed\/([\w-]+)|s\/([\w-]+)\/embed)$/);
  if (embedMatch && (request.method === "GET" || request.method === "HEAD")) {
    return embedMatch[1] ? embedByID(config, embedMatch[1]) : embedByLink(config, embedMatch[2]);
  }
  const linkMatch = path.match(/^\/s\/([\w-]+)$/);
  if (linkMatch && request.method === "GET") return linkPage(config, caller, request, linkMatch[1]);
  if (linkMatch && request.method === "POST") return linkPost(config, caller, request, linkMatch[1]);
  const linkReport = path.match(/^\/s\/([\w-]+)\/report$/);
  if (linkReport && (request.method === "GET" || request.method === "POST")) {
    const [, token] = linkReport;
    const opened = await liveLink(config, caller, request, token);
    if (opened instanceof Response) return opened;
    // The form names the page, so like the page it waits for the password and, on a link with a use limit, a use.
    if (opened.needs) return seeOther(`/s/${token}`);
    const { link } = opened;
    if (request.method === "GET") return behindLink(caller, () => reportPage(config, caller, link.artifact_id, url.searchParams.has("sent"), token));
    const report = reportOf(await readForm(request));
    return behindLink(caller, async () => {
      await createReport(config, request, null, link.artifact_id, report, "link");
      return seeOther(`/s/${token}/report?sent=1`);
    });
  }
  const previewMatch = path.match(/^\/preview\/([\w-]+)$/);
  if (previewMatch && request.method === "GET") return previewPage(config, caller, previewMatch[1]);
  const previewReport = path.match(/^\/preview\/([\w-]+)\/report$/);
  if (previewReport && (request.method === "GET" || request.method === "POST")) {
    const [, token] = previewReport;
    if (request.method === "GET") {
      return behindLink(caller, async () => reportResponse(caller, await unclaimedTitle(config, token), `/preview/${token}/report`, url.searchParams.has("sent")));
    }
    const report = reportOf(await readForm(request));
    return behindLink(caller, async () => {
      await reportUnclaimed(config, request, caller, token, report);
      return seeOther(`/preview/${token}/report?sent=1`);
    });
  }
  const claimMatch = path.match(/^\/claim\/([\w-]+)$/);
  if (claimMatch && request.method === "GET") return claimPage(config, caller, claimMatch[1]);
  if (claimMatch && request.method === "POST") {
    if (!caller) return signInRedirect(path, 303);
    return behindLink(caller, async () => seeOther(`/a/${(await claimUnclaimed(config, caller, claimMatch[1])).id}`));
  }
  const reportMatch = path.match(/^\/report\/([\w-]+)$/);
  if (reportMatch && request.method === "GET") return reportPage(config, caller, reportMatch[1], url.searchParams.has("sent"));
  if (reportMatch && request.method === "POST") {
    await createReport(config, request, caller, reportMatch[1], reportOf(await readForm(request)));
    return seeOther(`/report/${reportMatch[1]}?sent=1`);
  }
  if (path === "/signed-out" && request.method === "GET") {
    return caller ? new Response(null, { status: 302, headers: { location: "/", "cache-control": "no-store" } }) : signedOutPage();
  }
  // edit.js's calls, which answer in JSON, a 401 included, and never with a form's redirect.
  const editMatch = path.match(/^\/a\/([\w-]+)\/edit$/);
  if (editMatch && request.method === "POST") return handlePointEdit(config, caller, request, editMatch[1]);
  // viewer.js's JSON calls, which answer in JSON, a 401 included, and never with a form's redirect.
  const stateMatch = path.match(/^\/a\/([\w-]+)\/state$/);
  if (stateMatch && request.method === "POST") return handleStateBridge(config, caller, request, stateMatch[1]);
  if (!caller) return request.method === "GET" ? signInRedirect(`${path}${url.search}`, 302) : signInRedirect(formPage(path), 303);

  if (request.method === "GET") {
    if (path === "/") return gallery(config, caller, url);
    if (path === "/agents") return agentsPage(config, caller);
    // WHY: /keys was the page before agents; old links and bookmarks still land somewhere.
    if (path === "/keys") return new Response(null, { status: 302, headers: { location: "/agents", "cache-control": "no-store" } });
    const agentMatch = path.match(/^\/agents\/([\w-]+)$/);
    if (agentMatch) return agentPage(config, caller, agentMatch[1]);
    const tab = path.match(/^\/admin(?:\/(folders|keys|pages|analytics))?$/);
    if (tab) return teamAdminPage(config, caller, (tab[1] as TeamTab | undefined) ?? "team", url);
    if (path === "/admin/audit") return auditPage(config, caller, url);
    if (path === "/admin/audit.csv") return auditDownload(config, caller, url);
    if (path === "/admin/webhooks") return webhooksPage(config, caller, {});
    if (path === "/settings") return settingsPage(config, caller, url);
    const reviewMatch = path.match(/^\/reviews\/([\w-]+)$/);
    if (reviewMatch) return reviewPage(config, caller, reviewMatch[1]);
    const folderWebhooks = path.match(/^\/projects\/([\w-]+)\/webhooks$/);
    if (folderWebhooks) return webhooksPage(config, caller, { projectID: folderWebhooks[1] });
    const webhookView = path.match(/^\/webhooks\/([\w-]+)$/);
    if (webhookView) return webhookPage(config, caller, webhookView[1], url);
    throw notFound();
  }
  if (request.method !== "POST") throw new HTTPError(400, "Unsupported method");
  const form = await readForm(request);

  if (path === "/settings/notifications") {
    const chosen = NOTIFICATION_KINDS.filter((kind) => form.has(kind)).map((kind) => [kind, String(form.get(kind))]);
    await updateNotificationSettings(config, caller, parseNotificationSettings(Object.fromEntries(chosen)));
    return seeOther("/settings");
  }
  if (path === "/settings/password") {
    await changePassword(config, caller, request, { current: String(form.get("current") ?? ""), password: String(form.get("password") ?? ""), repeat: String(form.get("repeat") ?? "") });
    return seeOther("/settings?password=changed#password");
  }
  const settingsMatch = path.match(/^\/a\/([\w-]+)\/settings$/);
  if (settingsMatch) {
    await updateSettings(config, caller, settingsMatch[1], { visibility: parseVisibility(form.get("visibility")) });
    return seeOther(`/a/${settingsMatch[1]}`);
  }
  const embedSettings = path.match(/^\/a\/([\w-]+)\/embed$/);
  if (embedSettings) {
    await updateSettings(config, caller, embedSettings[1], { embedSites: formSites(form) });
    return seeOther(`/a/${embedSettings[1]}`);
  }
  const stateSettingsMatch = path.match(/^\/a\/([\w-]+)\/state\/settings$/);
  if (stateSettingsMatch) {
    const setting = form.get("enabled") === "false" ? { enabled: false } : { read: form.get("read"), write: form.get("write") };
    await updateSettings(config, caller, stateSettingsMatch[1], { state: parseStateSetting(setting) });
    return seeOther(`/a/${stateSettingsMatch[1]}`);
  }
  const linksMatch = path.match(/^\/a\/([\w-]+)\/links(?:\/([\w-]+)\/(expiry|password|uses|revoke))?$/);
  if (linksMatch) {
    const [, id, linkID, change] = linksMatch;
    let made: ChangedLink | null = null;
    if (!linkID) {
      const typed = parsePassword(String(form.get("password") ?? ""));
      made = await createShareLink(config, caller, id, {
        expiresAt: formExpiry(form.get("expires_at")),
        password: typed,
        generatePassword: typed === null && form.get("password_mode") === "generate",
        label: optionalLabel(form.get("label")),
        maxUses: parseMaxUses(optionalQuota(form, "max_uses", "Uses", true))
      });
    } else if (change === "expiry") {
      await updateShareLink(config, caller, linkID, { artifactID: id, expiresAt: formExpiry(form.get("expires_at")) });
    } else if (change === "password" && form.get("generate") === "1") {
      made = await updateShareLink(config, caller, linkID, { artifactID: id, generatePassword: true });
    } else if (change === "password") {
      const password = form.get("remove") === "1" ? null : parsePassword(String(form.get("password") ?? ""));
      if (password === null && form.get("remove") !== "1") throw badRequest("Type a password of 6 to 200 characters, or remove the one it has");
      await updateShareLink(config, caller, linkID, { artifactID: id, password });
    } else if (change === "uses") {
      await updateShareLink(config, caller, linkID, { artifactID: id, maxUses: parseMaxUses(optionalQuota(form, "max_uses", "Uses", true)) });
    } else {
      await revokeShareLink(config, caller, linkID, { artifactID: id, reissue: form.get("reissue") === "1" });
    }
    // A password the form made shows on this one response and nowhere after.
    if (made?.generated_password) return viewer(config, caller, request, id, new URL(`/a/${id}`, url), { label: made.label, password: made.generated_password });
    return seeOther(`/a/${id}`);
  }
  const restoreVersionMatch = path.match(/^\/a\/([\w-]+)\/versions\/(\d+)\/restore$/);
  if (restoreVersionMatch) {
    const expected = Number(form.get("expected_version"));
    await restoreVersion(config, caller, restoreVersionMatch[1], {
      version: Number(restoreVersionMatch[2]),
      expectedVersion: Number.isInteger(expected) && expected > 0 ? expected : undefined
    });
    return seeOther(`/a/${restoreVersionMatch[1]}`);
  }
  const entryMatch = path.match(/^\/a\/([\w-]+)\/entry\/(verify|release)$/);
  if (entryMatch) {
    const [, id, change] = entryMatch;
    // A claim of the viewer's own ends as theirs; anyone else's needs force, which only the entry's admins have.
    if (change === "release") await releaseEntry(config, caller, { artifactID: id, force: true });
    else {
      const version = Number(form.get("version"));
      if (!Number.isInteger(version) || version < 1) throw badRequest("version must be a version number");
      await verifyEntry(config, caller, { artifactID: id, version });
    }
    return seeOther(`/a/${id}`);
  }
  const deleteMatch = path.match(/^\/a\/([\w-]+)\/delete$/);
  if (deleteMatch) {
    await deleteArtifact(config, caller, deleteMatch[1]);
    return seeOther("/");
  }
  const moveMatch = path.match(/^\/a\/([\w-]+)\/move$/);
  if (moveMatch) {
    await moveArtifact(config, caller, moveMatch[1], String(form.get("project_id") ?? ""));
    return seeOther(`/a/${moveMatch[1]}`);
  }
  const forkMatch = path.match(/^\/a\/([\w-]+)\/fork$/);
  if (forkMatch) {
    const version = Number(form.get("version"));
    const copy = await forkArtifact(config, caller, forkMatch[1], {
      version: Number.isInteger(version) && version > 0 ? version : undefined,
      projectID: String(form.get("project_id") ?? "") || undefined,
      title: String(form.get("title") ?? "") || undefined
    });
    return seeOther(`/a/${copy.id}`);
  }
  const projectForkMatch = path.match(/^\/projects\/([\w-]+)\/fork$/);
  if (projectForkMatch) {
    const { project } = await forkProject(config, caller, projectForkMatch[1], {
      name: String(form.get("name") ?? ""),
      parentID: String(form.get("parent_id") ?? "") || undefined
    });
    return seeOther(projectHref(project.id));
  }
  if (path === "/import") {
    const imported = await importURL(config, caller, {
      url: String(form.get("url") ?? ""),
      title: String(form.get("title") ?? "").trim() || undefined,
      projectID: String(form.get("project_id") ?? "") || undefined
    });
    // A new page that waits for a person's review opens on its request, since the page itself does not exist yet.
    return seeOther(imported.pending_review?.change === "publish" ? imported.pending_review.url : `/a/${imported.id}`);
  }
  if (path === "/projects") {
    const project = await createProject(config, caller, {
      name: String(form.get("name") ?? ""),
      parentID: String(form.get("parent_id") ?? "") || undefined
    });
    return seeOther(projectHref(project.id, TABS.find((entry) => entry.tab === form.get("tab"))?.tab));
  }
  const markMatch = path.match(/^\/(a|projects)\/([\w-]+)\/(favorite|watch)$/);
  if (markMatch) {
    const [, kind, id, mark] = markMatch;
    const value = form.get(mark);
    if (value !== "true" && value !== "false") throw badRequest(`${mark} must be true or false`);
    if (mark === "watch") await setSubscription(config, caller, kind === "a" ? "artifact" : "project", id, value === "true");
    else if (kind === "a") await favoriteArtifact(config, caller, id, value === "true");
    else await favoriteProject(config, caller, id, value === "true");
    const back = form.get("return");
    return seeOther(typeof back === "string" && back ? safeReturnPath(config, back) : kind === "a" ? `/a/${id}` : projectHref(id));
  }
  const commentsMatch = path.match(/^\/a\/([\w-]+)\/comments(?:\/settings|\/([\w-]+)\/(replies|resolve|reopen|delete))?$/);
  if (commentsMatch) {
    const [, id, commentID, verb] = commentsMatch;
    const viewing = Number(form.get("v"));
    const back = (fragment: string) => seeOther(`/a/${id}${Number.isInteger(viewing) && viewing > 0 ? `?v=${viewing}` : ""}#${fragment}`);
    const body = String(form.get("body") ?? "");
    if (path.endsWith("/settings")) {
      await updateSettings(config, caller, id, { commentsMode: parseCommentsMode(form.get("comments_mode")) });
      return seeOther("comments");
    }
    if (!commentID) {
      const version = Number(form.get("version"));
      const thread = await createComment(config, caller, {
        artifactID: id,
        body,
        anchor: readAnchor(parseFormJSON(String(form.get("anchor") ?? ""), "anchor")),
        version: Number.isInteger(version) && version > 0 ? version : undefined,
        internal: form.get("internal") === "1"
      });
      return back(`c-${thread.id}`);
    }
    if (verb === "replies") return back(`c-${(await replyToComment(config, caller, { commentID, body, artifactID: id })).id}`);
    if (verb === "delete") {
      await deleteComment(config, caller, { commentID, artifactID: id });
      return seeOther("comments");
    }
    return back(`c-${(await resolveComment(config, caller, { commentID, resolved: verb === "resolve", artifactID: id })).id}`);
  }
  const decision = path.match(/^\/reviews\/([\w-]+)$/);
  if (decision) {
    const verb = form.get("decision");
    if (verb !== "approve" && verb !== "reject") throw badRequest("decision must be approve or reject");
    const note = String(form.get("note") ?? "");
    await (verb === "approve" ? approveReviewRequest : rejectReviewRequest)(config, caller, decision[1], note);
    return seeOther(`/reviews/${decision[1]}`);
  }
  const folderReview = path.match(/^\/projects\/([\w-]+)\/review$/);
  if (folderReview) {
    await updateProject(config, caller, folderReview[1], { review: parseReviewKinds(form.getAll("review").map(String)) });
    return seeOther(projectHref(folderReview[1]));
  }
  const folderComments = path.match(/^\/projects\/([\w-]+)\/comments$/);
  if (folderComments) {
    await updateProject(config, caller, folderComments[1], { commentsMode: parseCommentsMode(form.get("comments_mode")) });
    return seeOther(projectHref(folderComments[1]));
  }
  const analyticsReadersMatch = path.match(/^\/(a|projects)\/([\w-]+)\/analytics\/readers$/);
  if (analyticsReadersMatch) {
    const [, kind, id] = analyticsReadersMatch;
    await shareAnalytics(config, caller, { resourceType: kind === "a" ? "artifact" : "project", resourceID: id, principal: sharedWith(form), allowed: form.get("allowed") !== "false" });
    return seeOther(kind === "a" ? `/a/${id}` : projectHref(id));
  }
  const shareMatch = path.match(/^\/(a|projects)\/([\w-]+)\/(share|unshare)$/);
  if (shareMatch) {
    const [, kind, id, verb] = shareMatch;
    const target = { resourceType: (kind === "a" ? "artifact" : "project") as ResourceType, resourceID: id };
    if (verb === "share") await shareResource(config, caller, { ...target, principal: sharee(form, false), role: parseRole(form.get("role")), expiresAt: null });
    else await unshareResource(config, caller, { ...target, principal: sharee(form, true) });
    return seeOther(kind === "a" ? `/a/${id}` : projectHref(id));
  }
  const restoreMatch = path.match(/^\/a\/([\w-]+)\/restore$/);
  if (restoreMatch) {
    await restoreArtifact(config, caller, restoreMatch[1]);
    return seeOther(`/a/${restoreMatch[1]}`);
  }
  const purgeMatch = path.match(/^\/a\/([\w-]+)\/purge$/);
  if (purgeMatch) {
    await purgeArtifact(config, caller, purgeMatch[1]);
    return seeOther("/?tab=trash");
  }
  // POST /keys is the form from before agents; it still makes a key that acts as the person.
  const actsAs = path === "/keys" ? "me" : path === "/agents/keys" ? String(form.get("acts_as") ?? "") : null;
  if (actsAs !== null) {
    const key = readKeyForm(form);
    const now = new Date().toISOString();
    if (actsAs === "me") await assertCanPublish(config, caller);
    // Before anything is written, so a new agent is never left without its key.
    const limits = await keyLimitsFor(config, caller, key.limits, actsAs === "me");
    if (actsAs === "me") {
      const { secret } = await mintRecordedKey(
        config,
        caller,
        caller.principal,
        { principalID: caller.principal.id, name: key.name, scope: key.scope, canActAs: false, createdBy: caller.principal.id, expiresAt: key.expiresAt, limits },
        now
      );
      return agentsPage(config, caller, { secret, name: key.name, publishing: publishes(key.scope, limits) });
    }
    if (actsAs === "new") {
      const agent = await createAgent(config, caller, { name: String(form.get("agent_name") ?? ""), agentType: parseAgentType(form.get("agent_type")) }, readPicks(form));
      return mintForAgent(config, caller, agent, key, limits);
    }
    const agent = await findAgent(config, caller, actsAs, true);
    await setAgentGrants(config, caller, agent, readPicks(form), false);
    return mintForAgent(config, caller, agent, key, limits);
  }
  const revokeMatch = path.match(/^\/keys\/([\w-]+)\/revoke$/);
  if (revokeMatch) {
    await revokeKey(config, caller, revokeMatch[1], caller.principal.id);
    return seeOther("/agents");
  }
  const agentAction = path.match(/^\/agents\/([\w-]+)\/(keys|grants|grants\/revoke|disable|keys\/([\w-]+)\/revoke)$/);
  if (agentAction) {
    const [, id, action, keyID] = agentAction;
    // Only its sponsor gives an agent keys and roles, which never exceed the sponsor's own; an admin may also switch it off.
    const agent = await findAgent(config, caller, id, action === "keys" || action === "grants");
    const back = seeOther(`/agents/${id}`);
    if (action === "disable") {
      await disableAgent(config, caller, agent);
      return back;
    }
    if (keyID) {
      await revokeKey(config, caller, keyID, agent.id);
      return back;
    }
    if (action === "grants/revoke") {
      await unshareResource(config, caller, { resourceType: parseResourceType(form.get("resource_type")), resourceID: String(form.get("resource_id") ?? ""), principal: { principal_id: agent.id } });
      return back;
    }
    if (action === "keys") {
      const key = readKeyForm(form);
      return mintForAgent(config, caller, agent, key, await keyLimitsFor(config, caller, key.limits, false));
    }
    await setAgentGrants(config, caller, agent, readPicks(form), true);
    return back;
  }

  // The team is managed on Admin's tabs, where each of these forms comes back.
  if (path === "/org/members") {
    await inviteMember(config, caller, { email: String(form.get("email") ?? ""), role: parseMemberRole(form.get("role") ?? "member") });
    return seeOther("/admin");
  }
  const memberMatch = path.match(/^\/org\/members\/([\w-]+)\/(role|remove)$/);
  if (memberMatch) {
    const principal = { principal_id: memberMatch[1] };
    if (memberMatch[2] === "role") await setMemberRole(config, caller, { principal, role: parseMemberRole(form.get("role")) });
    else await removeMember(config, caller, { principal });
    return seeOther("/admin");
  }
  const folderWebhooks = path.match(/^\/projects\/([\w-]+)\/webhooks$/);
  if (path === "/admin/webhooks" || folderWebhooks) {
    const created = await createWebhook(config, caller, { projectID: folderWebhooks?.[1], url: String(form.get("url") ?? "").trim(), eventTypes: readEventTypes(form) });
    return webhookPage(config, caller, created.id, url, created.secret);
  }
  const replayMatch = path.match(/^\/webhooks\/([\w-]+)\/deliveries\/([\w-]+)\/replay$/);
  if (replayMatch) {
    await replayDelivery(config, caller, replayMatch[1], replayMatch[2]);
    return seeOther(`/webhooks/${replayMatch[1]}#deliveries`);
  }
  const webhookMatch = path.match(/^\/webhooks\/([\w-]+)(?:\/(active|rotate|delete))?$/);
  if (webhookMatch) {
    const [, id, change] = webhookMatch;
    if (change === "rotate") return webhookPage(config, caller, id, url, (await updateWebhook(config, caller, id, { rotateSecret: true })).secret);
    if (change === "delete") return seeOther(webhooksHref(await deleteWebhook(config, caller, id)));
    if (change === "active") {
      const active = form.get("active");
      if (active !== "true" && active !== "false") throw badRequest("active must be true or false");
      await updateWebhook(config, caller, id, { active: active === "true" });
    } else {
      await updateWebhook(config, caller, id, { url: String(form.get("url") ?? "").trim(), eventTypes: readEventTypes(form) });
    }
    return seeOther(`/webhooks/${id}`);
  }
  if (path === "/org/analytics") {
    await setAnalyticsDays(config, caller, parseAnalyticsDays(String(form.get("analytics_days") ?? "")));
    return seeOther("/admin/analytics");
  }
  const organizationKeyMatch = path.match(/^\/org\/keys\/([\w-]+)\/revoke$/);
  if (organizationKeyMatch) {
    await revokeOrganizationKey(config, caller, organizationKeyMatch[1]);
    return seeOther("/admin/keys");
  }
  const transferMatch = path.match(/^\/org\/artifacts\/([\w-]+)\/transfer$/);
  if (transferMatch) {
    await transferArtifact(config, caller, transferMatch[1], parsePrincipalRef({ email: String(form.get("email") ?? "") }));
    return seeOther("/admin/pages");
  }
  const ownerShareMatch = path.match(/^\/org\/artifacts\/([\w-]+)\/share$/);
  if (ownerShareMatch) {
    const principal = parsePrincipalRef({ email: String(form.get("email") ?? "") });
    const share = { resourceType: "artifact" as const, resourceID: ownerShareMatch[1], principal, role: parseRole(form.get("role")), expiresAt: formExpiry(form.get("expires_at")), asOwner: true };
    await shareResource(config, caller, share);
    return seeOther("/admin/pages");
  }

  if (!caller.isAdmin) throw notFound();
  const now = new Date().toISOString();
  // A link these make is shown on the page they answer with, once, since nothing keeps it.
  if (path === "/admin/passwords") return teamAdminPage(config, caller, "team", url, undefined, await addPasswordSignIn(config, caller, String(form.get("email") ?? "")));
  const passwordMatch = path.match(/^\/admin\/passwords\/([\w-]+)\/(reset|remove)$/);
  if (passwordMatch) {
    if (passwordMatch[2] === "reset") return teamAdminPage(config, caller, "team", url, undefined, await resetPassword(config, caller, passwordMatch[1]));
    await removePasswordSignIn(config, caller, passwordMatch[1]);
    return seeOther("/admin#passwords");
  }
  if (path === "/admin/services") {
    const name = String(form.get("name") ?? "").trim();
    if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(name)) throw badRequest("Service names are 2–40 lowercase letters, digits and dashes");
    const service = await createService(config.store, name, now);
    const event = eventStatement(caller, "service.create", null, { principal_id: service.id, name, organization_id: TEAM.id }, now);
    await config.store.run(event.sql, event.params);
    return seeOther("/admin/keys");
  }
  const serviceKeyMatch = path.match(/^\/admin\/services\/([\w-]+)\/keys$/);
  if (serviceKeyMatch) {
    const service = await getPrincipal(config.store, serviceKeyMatch[1]);
    if (!service || service.kind !== "service" || service.id === SYSTEM_PRINCIPAL_ID) throw notFound();
    const key = readKeyForm(form);
    const limits = await keyLimitsFor(config, caller, key.limits, false);
    const { secret } = await mintRecordedKey(
      config,
      caller,
      service,
      { principalID: service.id, name: key.name, scope: key.scope, canActAs: form.get("can_act_as") === "1", createdBy: caller.principal.id, expiresAt: key.expiresAt, limits },
      now
    );
    const created = { secret, name: `${service.name} / ${key.name}`, publishing: publishes(key.scope, limits) };
    return teamAdminPage(config, caller, "keys", url, created);
  }
  const adminRevokeMatch = path.match(/^\/admin\/keys\/([\w-]+)\/revoke$/);
  if (adminRevokeMatch) {
    await revokeKey(config, caller, adminRevokeMatch[1], null);
    return seeOther("/admin/keys");
  }
  const reportDismissMatch = path.match(/^\/admin\/reports\/([\w-]+)\/dismiss$/);
  if (reportDismissMatch) {
    await dismissReport(config, caller, reportDismissMatch[1]);
    return seeOther("/admin/pages");
  }
  const unclaimedRemove = path.match(/^\/admin\/unclaimed\/([\w-]+)\/remove$/);
  if (unclaimedRemove) {
    await removeUnclaimed(config, caller, unclaimedRemove[1]);
    return seeOther("/admin/pages");
  }
  const unclaimedDismiss = path.match(/^\/admin\/unclaimed\/reports\/([\w-]+)\/dismiss$/);
  if (unclaimedDismiss) {
    await dismissUnclaimedReport(config, caller, unclaimedDismiss[1]);
    return seeOther("/admin/pages");
  }
  const takedownMatch = path.match(/^\/admin\/artifacts\/([\w-]+)\/(takedown|reinstate)$/);
  if (takedownMatch) {
    if (takedownMatch[2] === "takedown") await takeDown(config, caller, takedownMatch[1], String(form.get("reason") ?? ""));
    else await reinstate(config, caller, takedownMatch[1]);
    return seeOther("/admin/pages");
  }
  if (path === "/admin/takedowns") {
    const given = String(form.get("artifact") ?? "").trim();
    const id = given.match(/(?:\/a\/)?(art_[\w-]+)/)?.[1];
    if (!id) throw badRequest("Give the artifact's id (art_…) or its link");
    await takeDown(config, caller, id, String(form.get("reason") ?? ""));
    return seeOther("/admin/pages");
  }
  if (path === "/admin/quotas/organizations") {
    const organizationID = String(form.get("organization_id") ?? "").trim();
    if (!ORGANIZATION_ID.test(organizationID)) throw badRequest("Pick a team from the list");
    const gb = optionalQuota(form, "quota_gb", "Storage");
    const days = (await oauthEnabled(config)) ? optionalQuota(form, "max_connection_days", "Days a connection lasts", true) : undefined;
    if (typeof days === "number" && (days < 1 || days > LONGEST_CONNECTION_DAYS)) {
      throw badRequest(`Days a connection lasts must be 1 to ${LONGEST_CONNECTION_DAYS}, or empty for the default`);
    }
    await setOrganizationQuota(config, caller, organizationID, {
      bytes: gb === null ? null : Math.round(gb * 1024 ** 3),
      artifacts: optionalQuota(form, "quota_artifacts", "Artifacts", true),
      maxConnectionDays: days
    });
    return seeOther("/admin/pages");
  }
  if (path === "/admin/quotas/keys") {
    await setKeyQuota(config, caller, String(form.get("key_id") ?? ""), optionalQuota(form, "quota_publishes_per_day", "Publishes a day", true));
    return seeOther("/admin/pages");
  }
  const toggleMatch = path.match(/^\/admin\/principals\/([\w-]+)\/(disable|enable)$/);
  if (toggleMatch && toggleMatch[1] !== caller.principal.id) {
    const disabling = toggleMatch[2] === "disable";
    const target = await getPrincipal(config.store, toggleMatch[1]);
    if (!target) throw notFound();
    // WHY: an agent's keys are revoked when it is disabled, so enabling one would bring nothing back; make a new one instead.
    if (target.kind === "agent") {
      if (disabling) await disableAgent(config, caller, target);
      return seeOther("/admin/keys");
    }
    // Offboarding: the agents someone made stop with them, keys revoked.
    const sponsored = disabling && target.kind === "user" && (await grantsEnabled(config)) ? (await listSponsoredAgents(config.store, target.id)).filter((agent) => !agent.disabled_at) : [];
    await config.store.batch([
      setDisabled(target.id, disabling ? now : null),
      ...(disabling ? [deleteSessionsOf(target.id)] : []),
      ...disableAgents(caller, sponsored, "sponsor disabled", now),
      eventStatement(caller, disabling ? "principal.disable" : "principal.enable", null, {
        principal_id: target.id,
        organization_id: viewerOf(config, target, target.organization_id).organizationID
      }, now)
    ]);
    return seeOther("/admin");
  }
  throw notFound();
}
