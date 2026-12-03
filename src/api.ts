import { parseJsonExact } from "./exact_json";
import { AUDIT_FILTERS } from "./audit";
import type { Config } from "./config";
import { badRequest, HTTPError, RETRY_AFTER_SECONDS } from "./errors";
import { pendingOf } from "./reviews";
import { assertToolAllowed, namedIn, parseUnclaimedInput, runTool, TOOLS_BY_NAME, type ToolContext } from "./tools";
import { admitUnclaimed, publishUnclaimed, UNCLAIMED_PATH, unclaimedEnabled } from "./unclaimed";

/**
 * REST over the same tools MCP serves, for callers that would rather not speak JSON-RPC
 * (Go services, curl in CI). Every route maps to one tool, so the two cannot drift apart.
 */

export type Route = {
  method: string;
  pattern: RegExp;
  /** Query parameters the route also needs, so one method and path can lead to two tools. */
  query?: Record<string, string>;
  /** A POST or PUT that takes nothing but its path, so an empty body is fine. */
  noBody?: true;
  /** A POST whose body is a file's bytes as they are, not JSON. */
  raw?: true;
  tool: string;
  args(match: RegExpMatchArray, url: URL, body: Record<string, unknown>, bytes: Uint8Array<ArrayBuffer> | null): Record<string, unknown>;
};

const integer = (value: string | null) => (value === null ? undefined : Number(value));

/** /api/v1/artifacts/:id/grants, /api/v1/projects/:id/grants and /api/v1/orgs/:id/grants. */
const GRANTS = /^\/api\/v1\/(artifacts|projects|orgs)\/([\w-]+)\/grants$/;
const RESOURCE_TYPES: Record<string, string> = { artifacts: "artifact", projects: "project", orgs: "org" };
const resource = (match: RegExpMatchArray) => ({ resource_type: RESOURCE_TYPES[match[1]], resource_id: match[2] });
/** /api/v1/favorites/:type/:id and /api/v1/subscriptions/:type/:id, for an artifact or a project; any other type reaches the tool, which refuses it. */
const FAVORITES = /^\/api\/v1\/favorites\/([\w-]+)\/([\w-]+)$/;
const SUBSCRIPTIONS = /^\/api\/v1\/subscriptions\/([\w-]+)\/([\w-]+)$/;
const typedResource = (match: RegExpMatchArray) => ({ resource_type: match[1], resource_id: match[2] });
const LINKS = /^\/api\/v1\/artifacts\/([\w-]+)\/links$/;
const LINK = /^\/api\/v1\/artifacts\/([\w-]+)\/links\/([\w-]+)$/;
const COMMENTS = /^\/api\/v1\/artifacts\/([\w-]+)\/comments$/;
const comment = (match: RegExpMatchArray) => ({ artifact_id: match[1], comment_id: match[2] });
/** /api/v1/artifacts/:id/state, then a collection, then a document of it. */
const STATE = /^\/api\/v1\/artifacts\/([\w-]+)\/state$/;
const STATE_COLLECTION = /^\/api\/v1\/artifacts\/([\w-]+)\/state\/([\w.-]+)$/;
const STATE_DOCUMENT = /^\/api\/v1\/artifacts\/([\w-]+)\/state\/([\w.-]+)\/([\w.-]+)$/;
const stateDocument = (match: RegExpMatchArray, url: URL) => ({
  artifact_id: match[1],
  collection: match[2],
  doc_id: match[3],
  scope: url.searchParams.get("scope") ?? undefined
});
const stateListing = (url: URL) => ({
  scope: url.searchParams.get("scope") ?? undefined,
  limit: integer(url.searchParams.get("limit")),
  cursor: url.searchParams.get("cursor") ?? undefined
});
/** /api/v1/artifacts/:id/data-files, and one data file there by the path the page reads it at, data/ included. */
const DATA_FILES = /^\/api\/v1\/artifacts\/([\w-]+)\/data-files$/;
const DATA_FILE = /^\/api\/v1\/artifacts\/([\w-]+)\/data-files\/([\w.@+~/-]+)$/;
const dataFile = (match: RegExpMatchArray, url: URL) => ({
  artifact_id: match[1],
  path: match[2],
  expected_version: integer(url.searchParams.get("expected_version"))
});
/** /api/v1/org/members/:principal_id. */
const MEMBER = /^\/api\/v1\/org\/members\/([\w-]+)$/;
/** /api/v1/entries/:id, and the claim on it. */
const ENTRY = /^\/api\/v1\/entries\/([\w-]+)$/;
const ENTRY_CLAIM = /^\/api\/v1\/entries\/([\w-]+)\/claim$/;
const onEntry = (match: RegExpMatchArray, body: Record<string, unknown>) => ({ ...body, artifact_id: match[1] });
const WEBHOOKS = /^\/api\/v1\/webhooks$/;
const WEBHOOK = /^\/api\/v1\/webhooks\/([\w-]+)$/;
// Anything but true or false reaches the tool as text, which refuses it.
const flag = (value: string | null) => (value === null ? undefined : value === "true" ? true : value === "false" ? false : value);

const subscriptionFlag = (value: string | null) => (value === "1" ? true : flag(value));

export const ROUTES: Route[] = [
  { method: "GET", pattern: /^\/api\/v1\/me$/, tool: "whoami", args: () => ({}) },
  { method: "GET", pattern: /^\/api\/v1\/me\/notifications$/, tool: "get_notification_settings", args: () => ({}) },
  { method: "PATCH", pattern: /^\/api\/v1\/me\/notifications$/, tool: "update_notification_settings", args: (_, __, body) => ({ settings: body.settings }) },
  { method: "GET", pattern: /^\/api\/v1\/preview$/, tool: "preview_link", args: (_, url) => ({ url: url.searchParams.get("url") ?? undefined }) },
  {
    method: "GET",
    pattern: /^\/api\/v1\/artifacts$/,
    tool: "list_artifacts",
    args: (_, url) => ({
      scope: url.searchParams.get("scope") ?? undefined,
      owner: url.searchParams.get("owner") ?? undefined,
      query: url.searchParams.get("q") ?? undefined,
      project_id: url.searchParams.get("project_id") ?? undefined,
      include_children: flag(url.searchParams.get("include_children")),
      favorite: flag(url.searchParams.get("favorite")),
      subscribed: subscriptionFlag(url.searchParams.get("subscribed")),
      kind: url.searchParams.get("kind") ?? undefined,
      sort: url.searchParams.get("sort") ?? undefined,
      limit: integer(url.searchParams.get("limit")),
      cursor: url.searchParams.get("cursor") ?? undefined
    })
  },
  { method: "POST", pattern: /^\/api\/v1\/artifacts$/, tool: "publish_artifact", args: (_, __, body) => ({ ...body, artifact_id: undefined }) },
  { method: "POST", pattern: /^\/api\/v1\/artifacts\/import$/, tool: "import_url", args: (_, __, body) => ({ ...body, artifact_id: undefined }) },
  { method: "POST", pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/import$/, tool: "import_url", args: (match, _, body) => ({ ...body, artifact_id: match[1] }) },
  {
    method: "GET",
    pattern: /^\/api\/v1\/search$/,
    tool: "search_artifacts",
    args: (_, url) => ({
      query: url.searchParams.get("q") ?? undefined,
      match: url.searchParams.get("match") ?? undefined,
      scope: url.searchParams.get("scope") ?? undefined,
      project_id: url.searchParams.get("project_id") ?? undefined,
      include_children: flag(url.searchParams.get("include_children")),
      favorite: flag(url.searchParams.get("favorite")),
      subscribed: subscriptionFlag(url.searchParams.get("subscribed")),
      kind: url.searchParams.get("kind") ?? undefined,
      limit: integer(url.searchParams.get("limit")),
      cursor: url.searchParams.get("cursor") ?? undefined
    })
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/artifacts\/([\w-]+)$/,
    tool: "read_artifact",
    args: (match, url) => ({
      artifact_id: match[1],
      version: integer(url.searchParams.get("version")),
      path: url.searchParams.get("path") ?? undefined
    })
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/download$/,
    tool: "download_artifact",
    args: (match, url) => ({ artifact_id: match[1], version: integer(url.searchParams.get("version")), include_state: flag(url.searchParams.get("include_state")) })
  },
  { method: "PATCH", pattern: /^\/api\/v1\/artifacts\/([\w-]+)$/, tool: "update_artifact_settings", args: (match, _, body) => ({ ...body, artifact_id: match[1] }) },
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/artifacts\/([\w-]+)$/,
    query: { purge: "true" },
    tool: "purge_artifact",
    args: (match) => ({ artifact_id: match[1] })
  },
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/artifacts\/([\w-]+)$/,
    tool: "delete_artifact",
    args: (match, url) => {
      // WHY: a caller asking for a purge in some other spelling must not get a quiet move to the trash instead.
      if (url.searchParams.has("purge")) throw badRequest("purge must be true, to delete for good now, or left out, to move to the trash");
      return { artifact_id: match[1] };
    }
  },
  { method: "POST", pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/restore$/, noBody: true, tool: "restore_artifact", args: (match) => ({ artifact_id: match[1] }) },
  { method: "GET", pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/versions$/, tool: "list_versions", args: (match) => ({ artifact_id: match[1] }) },
  {
    method: "GET",
    pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/analytics$/,
    tool: "get_artifact_analytics",
    args: (match, url) => ({ artifact_id: match[1], since: url.searchParams.get("since") ?? undefined, until: url.searchParams.get("until") ?? undefined })
  },
  { method: "POST", pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/versions$/, tool: "publish_artifact", args: (match, _, body) => ({ ...body, artifact_id: match[1] }) },
  { method: "POST", pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/edit$/, tool: "edit_artifact", args: (match, _, body) => ({ ...body, artifact_id: match[1] }) },
  {
    method: "GET",
    pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/diff$/,
    tool: "diff_versions",
    args: (match, url) => ({
      artifact_id: match[1],
      from: integer(url.searchParams.get("from")),
      to: integer(url.searchParams.get("to")),
      path: url.searchParams.get("path") || undefined
    })
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/versions\/(\d+)\/restore$/,
    tool: "restore_version",
    args: (match, _, body) => ({ ...body, artifact_id: match[1], version: Number(match[2]) })
  },
  { method: "POST", pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/move$/, tool: "move_artifact", args: (match, _, body) => ({ ...body, artifact_id: match[1] }) },
  { method: "POST", pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/fork$/, tool: "fork_artifact", args: (match, _, body) => ({ ...body, artifact_id: match[1] }) },
  {
    method: "GET",
    pattern: COMMENTS,
    tool: "list_comments",
    args: (match, url) => ({
      artifact_id: match[1],
      status: url.searchParams.get("status") ?? undefined,
      limit: integer(url.searchParams.get("limit")),
      cursor: url.searchParams.get("cursor") ?? undefined
    })
  },
  { method: "POST", pattern: COMMENTS, tool: "create_comment", args: (match, _, body) => ({ ...body, artifact_id: match[1] }) },
  { method: "POST", pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/comments\/([\w-]+)\/replies$/, tool: "reply_to_comment", args: (match, _, body) => ({ ...body, ...comment(match) }) },
  { method: "POST", pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/comments\/([\w-]+)\/resolve$/, noBody: true, tool: "resolve_comment", args: (match) => ({ ...comment(match), resolved: true }) },
  { method: "POST", pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/comments\/([\w-]+)\/reopen$/, noBody: true, tool: "resolve_comment", args: (match) => ({ ...comment(match), resolved: false }) },
  { method: "DELETE", pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/comments\/([\w-]+)$/, tool: "delete_comment", args: (match) => comment(match) },
  {
    method: "GET",
    pattern: STATE,
    tool: "list_state",
    args: (match, url) => ({ artifact_id: match[1], collection: url.searchParams.get("collection") ?? undefined, ...stateListing(url) })
  },
  { method: "POST", pattern: STATE, tool: "import_state", args: (match, _, body) => ({ ...body, artifact_id: match[1] }) },
  { method: "GET", pattern: STATE_COLLECTION, tool: "list_state", args: (match, url) => ({ artifact_id: match[1], collection: match[2], ...stateListing(url) }) },
  {
    method: "POST",
    pattern: STATE_COLLECTION,
    tool: "write_state",
    args: (match, url, body) => ({ ...body, artifact_id: match[1], collection: match[2], doc_id: undefined, scope: url.searchParams.get("scope") ?? body.scope })
  },
  { method: "GET", pattern: STATE_DOCUMENT, tool: "read_state", args: (match, url) => stateDocument(match, url) },
  { method: "PUT", pattern: STATE_DOCUMENT, tool: "write_state", args: (match, url, body) => ({ ...body, ...stateDocument(match, url), scope: url.searchParams.get("scope") ?? body.scope }) },
  {
    method: "DELETE",
    pattern: STATE_DOCUMENT,
    tool: "delete_state",
    args: (match, url) => ({ ...stateDocument(match, url), expected_version: integer(url.searchParams.get("expected_version")) })
  },
  { method: "GET", pattern: DATA_FILES, tool: "list_data_files", args: (match) => ({ artifact_id: match[1] }) },
  { method: "PUT", pattern: DATA_FILE, raw: true, tool: "write_data_file", args: (match, url, _, bytes) => ({ ...dataFile(match, url), bytes }) },
  { method: "DELETE", pattern: DATA_FILE, tool: "delete_data_file", args: (match, url) => dataFile(match, url) },
  { method: "POST", pattern: /^\/api\/v1\/entries$/, tool: "write_entry", args: (_, __, body) => ({ ...body, artifact_id: undefined }) },
  { method: "GET", pattern: ENTRY, tool: "read_entry", args: (match, url) => ({ artifact_id: match[1], version: integer(url.searchParams.get("version")) }) },
  { method: "PUT", pattern: ENTRY, tool: "write_entry", args: (match, _, body) => onEntry(match, body) },
  { method: "POST", pattern: /^\/api\/v1\/entries\/([\w-]+)\/edit$/, tool: "edit_entry", args: (match, _, body) => onEntry(match, body) },
  { method: "POST", pattern: /^\/api\/v1\/entries\/([\w-]+)\/append$/, tool: "append_entry", args: (match, _, body) => onEntry(match, body) },
  { method: "PUT", pattern: ENTRY_CLAIM, tool: "claim_entry", args: (match, _, body) => onEntry(match, body) },
  {
    method: "DELETE",
    pattern: ENTRY_CLAIM,
    tool: "release_entry",
    args: (match, url) => ({ artifact_id: match[1], session_id: url.searchParams.get("session_id") ?? undefined, force: flag(url.searchParams.get("force")) })
  },
  { method: "POST", pattern: /^\/api\/v1\/entries\/([\w-]+)\/verify$/, tool: "verify_entry", args: (match, _, body) => onEntry(match, body) },
  { method: "POST", pattern: /^\/api\/v1\/entries\/([\w-]+)\/supersede$/, tool: "supersede_entry", args: (match, _, body) => onEntry(match, body) },
  {
    method: "GET",
    pattern: /^\/api\/v1\/projects$/,
    tool: "list_projects",
    args: (_, url) => ({
      parent_id: url.searchParams.get("parent_id") ?? undefined,
      favorite: flag(url.searchParams.get("favorite")),
      limit: integer(url.searchParams.get("limit")),
      cursor: url.searchParams.get("cursor") ?? undefined
    })
  },
  { method: "POST", pattern: /^\/api\/v1\/projects$/, tool: "create_project", args: (_, __, body) => body },
  { method: "GET", pattern: /^\/api\/v1\/projects\/([\w-]+)$/, tool: "read_project", args: (match) => ({ project_id: match[1] }) },
  { method: "PATCH", pattern: /^\/api\/v1\/projects\/([\w-]+)$/, tool: "update_project", args: (match, _, body) => ({ ...body, project_id: match[1] }) },
  { method: "DELETE", pattern: /^\/api\/v1\/projects\/([\w-]+)$/, tool: "delete_project", args: (match) => ({ project_id: match[1] }) },
  {
    method: "GET",
    pattern: /^\/api\/v1\/projects\/([\w-]+)\/analytics$/,
    tool: "get_project_analytics",
    args: (match, url) => ({
      project_id: match[1],
      include_children: flag(url.searchParams.get("include_children")),
      since: url.searchParams.get("since") ?? undefined,
      until: url.searchParams.get("until") ?? undefined
    })
  },
  { method: "PUT", pattern: FAVORITES, noBody: true, tool: "favorite_resource", args: (match) => typedResource(match) },
  { method: "DELETE", pattern: FAVORITES, tool: "unfavorite_resource", args: (match) => typedResource(match) },
  {
    method: "GET",
    pattern: /^\/api\/v1\/subscriptions$/,
    tool: "list_subscriptions",
    args: (_, url) => ({ limit: integer(url.searchParams.get("limit")), cursor: url.searchParams.get("cursor") ?? undefined })
  },
  { method: "PUT", pattern: SUBSCRIPTIONS, noBody: true, tool: "subscribe_resource", args: (match) => typedResource(match) },
  { method: "DELETE", pattern: SUBSCRIPTIONS, tool: "unsubscribe_resource", args: (match) => typedResource(match) },
  {
    method: "GET",
    pattern: /^\/api\/v1\/events$/,
    tool: "list_events",
    args: (_, url) => ({
      since: url.searchParams.get("since") ?? undefined,
      scope: url.searchParams.get("scope") ?? undefined,
      resource_type: url.searchParams.get("resource_type") ?? undefined,
      resource_id: url.searchParams.get("resource_id") ?? undefined,
      types: url.searchParams.get("types")?.split(","),
      limit: integer(url.searchParams.get("limit"))
    })
  },
  {
    method: "GET",
    pattern: WEBHOOKS,
    tool: "list_webhooks",
    args: (_, url) => ({ project_id: url.searchParams.get("project_id") ?? undefined, organization_id: url.searchParams.get("organization_id") ?? undefined })
  },
  { method: "POST", pattern: WEBHOOKS, tool: "create_webhook", args: (_, __, body) => body },
  { method: "PATCH", pattern: WEBHOOK, tool: "update_webhook", args: (match, _, body) => ({ ...body, webhook_id: match[1] }) },
  { method: "DELETE", pattern: WEBHOOK, tool: "delete_webhook", args: (match) => ({ webhook_id: match[1] }) },
  {
    method: "GET",
    pattern: /^\/api\/v1\/webhooks\/([\w-]+)\/deliveries$/,
    tool: "list_webhook_deliveries",
    args: (match, url) => ({
      webhook_id: match[1],
      status: url.searchParams.get("status") ?? undefined,
      limit: integer(url.searchParams.get("limit")),
      cursor: url.searchParams.get("cursor") ?? undefined
    })
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/webhooks\/([\w-]+)\/deliveries\/([\w-]+)\/replay$/,
    noBody: true,
    tool: "replay_webhook_delivery",
    args: (match) => ({ webhook_id: match[1], delivery_id: match[2] })
  },
  { method: "GET", pattern: LINKS, tool: "list_share_links", args: (match) => ({ artifact_id: match[1] }) },
  { method: "POST", pattern: LINKS, tool: "create_share_link", args: (match, _, body) => ({ ...body, artifact_id: match[1] }) },
  { method: "PATCH", pattern: LINK, tool: "update_share_link", args: (match, _, body) => ({ ...body, artifact_id: match[1], link_id: match[2] }) },
  {
    method: "POST",
    pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/links\/([\w-]+)\/revoke$/,
    tool: "revoke_share_link",
    args: (match, _, body) => ({ ...body, artifact_id: match[1], link_id: match[2] })
  },
  { method: "POST", pattern: /^\/api\/v1\/projects\/([\w-]+)\/fork$/, tool: "fork_project", args: (match, _, body) => ({ ...body, project_id: match[1] }) },
  {
    method: "GET",
    pattern: /^\/api\/v1\/templates$/,
    tool: "list_templates",
    args: (_, url) => ({
      project_id: url.searchParams.get("project_id") ?? undefined,
      query: url.searchParams.get("q") ?? undefined,
      limit: integer(url.searchParams.get("limit")),
      cursor: url.searchParams.get("cursor") ?? undefined
    })
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/(artifacts|projects)\/([\w-]+)\/analytics\/readers$/,
    tool: "share_analytics",
    args: (match, _, body) => ({ ...body, ...resource(match) })
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/artifacts\/([\w-]+)\/errors$/,
    tool: "list_page_errors",
    args: (match, url) => ({ artifact_id: match[1], version: integer(url.searchParams.get("version")) })
  },
  { method: "GET", pattern: GRANTS, tool: "list_grants", args: (match) => resource(match) },
  { method: "POST", pattern: GRANTS, tool: "share_resource", args: (match, _, body) => ({ ...body, ...resource(match) }) },
  {
    method: "DELETE",
    pattern: GRANTS,
    tool: "unshare_resource",
    args: (match, url) => ({
      ...resource(match),
      principal: {
        email: url.searchParams.get("email") ?? undefined,
        principal_id: url.searchParams.get("principal_id") ?? undefined,
        domain: url.searchParams.get("domain") ?? undefined
      }
    })
  },
  { method: "GET", pattern: /^\/api\/v1\/agents$/, tool: "list_agents", args: () => ({}) },
  { method: "POST", pattern: /^\/api\/v1\/agents$/, tool: "create_agent", args: (_, __, body) => body },
  {
    method: "GET",
    pattern: /^\/api\/v1\/keys$/,
    tool: "list_keys",
    args: (_, url) => ({ agent_id: url.searchParams.get("agent_id") ?? undefined, include_revoked: flag(url.searchParams.get("include_revoked")) })
  },
  { method: "POST", pattern: /^\/api\/v1\/keys$/, tool: "create_key", args: (_, __, body) => body },
  { method: "POST", pattern: /^\/api\/v1\/keys\/([\w-]+)\/revoke$/, noBody: true, tool: "revoke_key", args: (match) => ({ key_id: match[1] }) },
  { method: "GET", pattern: /^\/api\/v1\/org\/members$/, tool: "list_members", args: (_, url) => ({ organization_id: url.searchParams.get("organization_id") ?? undefined }) },
  { method: "POST", pattern: /^\/api\/v1\/org\/members$/, tool: "invite_member", args: (_, __, body) => body },
  {
    method: "PATCH",
    pattern: MEMBER,
    tool: "set_member_role",
    args: (match, url, body) => ({ organization_id: url.searchParams.get("organization_id") ?? undefined, ...body, principal: { principal_id: match[1] } })
  },
  {
    method: "DELETE",
    pattern: MEMBER,
    tool: "remove_member",
    args: (match, url) => ({ organization_id: url.searchParams.get("organization_id") ?? undefined, principal: { principal_id: match[1] } })
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/org\/audit$/,
    tool: "list_audit_events",
    args: (_, url) => ({
      ...Object.fromEntries(["organization_id", ...AUDIT_FILTERS, "cursor"].map((name) => [name, url.searchParams.get(name) ?? undefined])),
      limit: integer(url.searchParams.get("limit"))
    })
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/reviews$/,
    tool: "list_review_requests",
    args: (_, url) => ({
      scope: url.searchParams.get("scope") ?? undefined,
      status: url.searchParams.get("status") ?? undefined,
      artifact_id: url.searchParams.get("artifact_id") ?? undefined,
      project_id: url.searchParams.get("project_id") ?? undefined,
      limit: integer(url.searchParams.get("limit")),
      cursor: url.searchParams.get("cursor") ?? undefined
    })
  },
  { method: "GET", pattern: /^\/api\/v1\/reviews\/([\w-]+)$/, tool: "get_review_request", args: (match) => ({ review_id: match[1] }) },
  { method: "POST", pattern: /^\/api\/v1\/reviews\/([\w-]+)\/approve$/, tool: "approve_review_request", args: (match, _, body) => ({ ...body, review_id: match[1] }) },
  { method: "POST", pattern: /^\/api\/v1\/reviews\/([\w-]+)\/reject$/, tool: "reject_review_request", args: (match, _, body) => ({ ...body, review_id: match[1] }) },
  { method: "POST", pattern: /^\/api\/v1\/org\/export$/, tool: "export_organization", args: (_, __, body) => body },
  { method: "GET", pattern: /^\/api\/v1\/org\/export\/([\w-]+)$/, tool: "get_export", args: (match) => ({ export_id: match[1] }) },
  { method: "POST", pattern: /^\/api\/v1\/import\/manifest$/, tool: "import_organization", args: (_, __, body) => body },
  {
    method: "POST",
    pattern: /^\/api\/v1\/import\/files\/([\w-]+)\/(\d+)\/([\w.@+~/-]+)$/,
    raw: true,
    tool: "import_file",
    args: (match, url, _, bytes) => ({ import_id: url.searchParams.get("import_id") ?? undefined, artifact_id: match[1], version: Number(match[2]), path: match[3], bytes })
  }
];

export const CREATES = new Set([
  "publish_artifact",
  "import_url",
  "edit_artifact",
  "restore_version",
  "fork_artifact",
  "create_project",
  "fork_project",
  "share_resource",
  "create_share_link",
  "create_agent",
  "create_key",
  "invite_member",
  "create_comment",
  "reply_to_comment",
  "export_organization",
  "write_state",
  "write_entry",
  "edit_entry",
  "append_entry",
  "create_webhook",
  "replay_webhook_delivery"
]);

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

export function matchesAPIRoute(pathname: string): boolean {
  return ROUTES.some((route) => route.pattern.test(pathname));
}

/**
 * The ids a route's address names, for the event of a call refused before its arguments are read: never
 * its body, and nothing when its query would not pass the tool's own checks.
 */
function addressed(route: Route, match: RegExpMatchArray, url: URL): Record<string, unknown> {
  try {
    return namedIn(route.args(match, url, {}, null));
  } catch (error) {
    if (error instanceof HTTPError) return {};
    throw error;
  }
}

/** The route a request takes, and the routes its path matches whatever the method. */
export function findRoute(method: string, url: URL): { route: Route | undefined; candidates: Route[] } {
  const candidates = ROUTES.filter((route) => route.pattern.test(url.pathname));
  const route = candidates.find(
    (candidate) => candidate.method === method && Object.entries(candidate.query ?? {}).every(([name, value]) => url.searchParams.get(name) === value)
  );
  return { route, candidates };
}

export async function handleAPI(context: ToolContext, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const { route, candidates } = findRoute(request.method, url);
  if (!route) {
    return jsonResponse({ error: { message: `Use ${[...new Set(candidates.map((candidate) => candidate.method))].join(", ")}` } }, 405);
  }
  try {
    const tool = TOOLS_BY_NAME.get(route.tool);
    if (!tool) throw new Error(`route names missing tool ${route.tool}`);
    const match = url.pathname.match(route.pattern);
    if (!match) throw new Error(`route ${route.tool} matched and then did not`);
    await assertToolAllowed(context, tool, { path: url.pathname, ...addressed(route, match, url) });
    const bytes = route.raw ? new Uint8Array(await request.arrayBuffer()) : null;
    const body = ["POST", "PATCH", "PUT"].includes(request.method) && !route.noBody && !route.raw ? await readJSONObject(request) : {};
    const result = await runTool(context, tool, route.args(match, url, body, bytes));
    // A change that waits for a person's review was accepted, not made.
    return jsonResponse(result, pendingOf(result) ? 202 : request.method === "POST" && CREATES.has(route.tool) ? 201 : 200);
  } catch (error) {
    if (!(error instanceof HTTPError)) throw error;
    return errorResponse(error);
  }
}

/**
 * POST /api/v1/unclaimed, the one route that takes no key, which worker.ts sends here before reading one. Null while
 * publishing with no key is off, or before migration 0032, so it answers as every route answers a call with no key.
 */
export async function handleUnclaimedPublish(config: Config, request: Request): Promise<Response | null> {
  if (request.headers.has("authorization")) return errorResponse(badRequest(`${UNCLAIMED_PATH} takes no key; with one, publish with POST /api/v1/artifacts`));
  if (!(await unclaimedEnabled(config))) return null;
  if (request.method !== "POST") {
    const refused = jsonResponse({ error: { message: "Use POST" } }, 405);
    refused.headers.set("allow", "POST");
    return refused;
  }
  try {
    const address = await admitUnclaimed(config, request);
    return jsonResponse(await publishUnclaimed(config, address, await parseUnclaimedInput(config, await readJSONObject(request))), 201);
  } catch (error) {
    if (!(error instanceof HTTPError)) throw error;
    return errorResponse(error);
  }
}

/** A refusal as the JSON routes answer it. */
export function errorResponse(error: HTTPError): Response {
  const response = jsonResponse({ error: { message: error.message, ...error.details } }, error.status);
  if (error.status === 429) response.headers.set("retry-after", String(RETRY_AFTER_SECONDS));
  return response;
}

export async function readJSONObject(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await request.text().then((text) => parseJsonExact(text)).catch(() => {
    throw badRequest("Body is not JSON");
  });
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw badRequest("Body must be a JSON object");
  return body as Record<string, unknown>;
}
