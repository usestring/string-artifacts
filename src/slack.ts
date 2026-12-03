import { personCaller } from "./auth";
import type { ExecutionContext } from "./cloudflare.types";
import { TEAM, type Config } from "./config";
import { hmacVerifyHex } from "./crypto_helpers";
import { plain } from "./html";
import { getUserByEmail } from "./identity";
import { PRIVATE_TITLE, previewLink, type Audience, type LinkPreview } from "./previews";
import type { SlackAPI, SlackConfig } from "./slack_api";

/** Slack signs with v0 and refuses requests over five minutes old, and so does this. */
const MAX_AGE_SECONDS = 300;
const MAX_BODY = 64 * 1024;

/** Whether `body` came from Slack: its v0 signature, an HMAC-SHA-256 of the timestamp and body under the signing secret. */
async function signedBySlack(secret: string, request: Request, body: string, now = Date.now()): Promise<boolean> {
  const timestamp = request.headers.get("x-slack-request-timestamp") ?? "";
  const signature = request.headers.get("x-slack-signature") ?? "";
  if (!/^\d+$/.test(timestamp) || !signature.startsWith("v0=") || Math.abs(now / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) return false;
  return hmacVerifyHex(secret, `v0:${timestamp}:${body}`, signature.slice(3));
}

/** Mrkdwn reads &, < and > as markup, so names and titles, which anyone wrote, have them escaped. */
export const mrkdwn = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const context = (text: string) => ({ type: "context", elements: [{ type: "mrkdwn", text }] });

/** A link's unfurl: the title, description, owner and picture, or for a page the conversation may not see, only that it is private. */
function unfurlOf(preview: LinkPreview): Record<string, unknown> {
  if (preview.private) return { blocks: [{ type: "section", text: { type: "mrkdwn", text: `*${PRIVATE_TITLE}*` } }, context("String Artifacts")] };
  const text = [`*<${preview.url}|${mrkdwn(preview.title)}>*`, ...(preview.description ? [mrkdwn(preview.description)] : [])].join("\n");
  return {
    blocks: [
      { type: "section", text: { type: "mrkdwn", text } },
      ...(preview.thumbnail ? [{ type: "image", image_url: preview.thumbnail.url, alt_text: `Preview of ${preview.title}`.slice(0, 2000) }] : []),
      context(`${preview.owner ? `${mrkdwn(preview.owner)} · ` : ""}String Artifacts`)
    ]
  };
}

type Conversation = { is_shared?: boolean; is_ext_shared?: boolean; is_org_shared?: boolean; is_pending_ext_shared?: boolean; is_im?: boolean; is_mpim?: boolean; user?: string };
type Member = { id?: string; deleted?: boolean; is_bot?: boolean; is_restricted?: boolean; is_ultra_restricted?: boolean; profile?: { email?: string } };

/** The workspace member `user` while they are a full one: not a guest, a bot or deactivated, and with an email. */
async function fullMember(api: SlackAPI, user: string | undefined): Promise<Member | null> {
  if (!user) return null;
  const answer = await api.call("users.info", { user });
  const member = answer.user as Member | undefined;
  return answer.ok && member && !member.deleted && !member.is_bot && !member.is_restricted && !member.is_ultra_restricted && member.profile?.email ? member : null;
}

const MAX_CONVERSATION_MEMBERS = 200;
const MEMBERS_PAGE_SIZE = 100;

async function othersAreMembers(api: SlackAPI, channel: string, conversation: Conversation, poster: string, app: string): Promise<boolean> {
  if (conversation.is_im) return (await fullMember(api, conversation.user)) !== null;
  let cursor = "";
  let count = 0;
  do {
    const answer = await api.call("conversations.members", { channel, limit: MEMBERS_PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    if (!answer.ok || !Array.isArray(answer.members) || answer.members.length === 0 || !answer.members.every((member) => typeof member === "string" && member.length > 0)) return false;
    count += answer.members.length;
    if (count > MAX_CONVERSATION_MEMBERS) return false;
    // WHY: Slack lists a private channel's members only to an app in it, so our own bot user is always there.
    const others = answer.members.filter((member) => member !== poster && member !== app);
    if (!(await Promise.all(others.map((other) => fullMember(api, other)))).every((member) => member !== null)) return false;
    const metadata = answer.response_metadata as { next_cursor?: string } | undefined;
    cursor = metadata?.next_cursor?.trim() ?? "";
    if (cursor && count >= MAX_CONVERSATION_MEMBERS) return false;
  } while (cursor);
  return true;
}

type App = { team: string; user: string };

// WHY: a bot token's workspace and bot user never change, so once Slack has said which they are, it is not asked again.
const apps = new WeakMap<SlackAPI, App>();

async function appOf(api: SlackAPI): Promise<App | null> {
  const known = apps.get(api);
  if (known) return known;
  const answer = await api.call("auth.test", {});
  if (!answer.ok || typeof answer.team_id !== "string" || typeof answer.user_id !== "string" || !answer.user_id) return null;
  const app = { team: answer.team_id, user: answer.user_id };
  apps.set(api, app);
  return app;
}

/**
 * Who sees an unfurl in a conversation. Everyone in it, so an org page shows its title only in the team's workspace,
 * the one the app is installed in, in a conversation shared with no other workspace, when the person who pasted the link is a full
 * member who opens it and everyone else there but our own app is a full member too. Anything else, Slack's answer
 * failing included, shows what anyone sees.
 */
async function audienceOf(config: Config, slack: SlackConfig, team: string, channel: string, user: string): Promise<Audience> {
  const anyone: Audience = { kind: "anyone" };
  const [app, conversation, member] = await Promise.all([appOf(slack.api), slack.api.call("conversations.info", { channel }), fullMember(slack.api, user)]);
  const shared = conversation.channel as Conversation | undefined;
  if (!app || app.team !== team || !conversation.ok || !shared || shared.is_shared || shared.is_ext_shared || shared.is_org_shared || shared.is_pending_ext_shared) return anyone;
  if (!member?.profile?.email || !(await othersAreMembers(slack.api, channel, shared, user, app.user))) return anyone;
  const principal = await getUserByEmail(config.store, member.profile.email);
  return { kind: "organization", organizationID: TEAM.id, poster: principal && (await personCaller(config, principal.id)) };
}

type LinkShared = { channel: string; user: string; message_ts?: string; unfurl_id?: string; source?: string; links?: { url?: string }[] };

const MAX_LINKS = 10;

/**
 * Answers a link_shared event with an unfurl of each link to an artifact here, as the conversation's audience may see
 * it. The audience costs calls to Slack, so it is asked only once a link needs it.
 */
async function unfurlLinks(config: Config, slack: SlackConfig, team: string, event: LinkShared): Promise<void> {
  const links = (event.links ?? []).map((link) => link.url).filter((url): url is string => typeof url === "string").slice(0, MAX_LINKS);
  if (links.length === 0) return;
  let audience: Promise<Audience> | null = null;
  const lazy = () =>
    (audience ??= audienceOf(config, slack, team, event.channel, event.user).catch((error: unknown) => {
      console.error(JSON.stringify({ message: "slack audience failed", error: error instanceof Error ? error.message : String(error) }));
      return { kind: "anyone" } as const;
    }));
  const previews = await Promise.all(links.map((link) => previewLink(config, lazy, link)));
  const unfurls: Record<string, unknown> = {};
  links.forEach((link, index) => {
    const preview = previews[index];
    if (preview) unfurls[link] = unfurlOf(preview);
  });
  if (Object.keys(unfurls).length === 0) return;
  const where = event.unfurl_id && event.source ? { unfurl_id: event.unfurl_id, source: event.source } : { channel: event.channel, ts: event.message_ts };
  const answer = await slack.api.call("chat.unfurl", { ...where, unfurls });
  if (!answer.ok) console.error(JSON.stringify({ message: "slack unfurl failed", error: answer.error }));
}

/**
 * The Slack app's Events API endpoint: a signed request from Slack, answered at once, since Slack retries anything
 * slower than three seconds, with the work done after the answer. It verifies the endpoint and unfurls links.
 */
export async function handleSlackEvents(config: Config, request: Request, ctx: ExecutionContext): Promise<Response> {
  const slack = config.slack;
  if (!slack?.signingSecret) return plain(404, "Not found");
  if (request.method !== "POST") return plain(405, "Method not allowed", { allow: "POST" });
  const body = await request.text();
  if (body.length > MAX_BODY || !(await signedBySlack(slack.signingSecret, request, body))) return plain(401, "Not signed by Slack");
  let payload: { type?: string; challenge?: unknown; team_id?: unknown; event?: { type?: string } & Partial<LinkShared> };
  try {
    payload = JSON.parse(body);
  } catch {
    return plain(400, "Not JSON");
  }
  if (payload.type === "url_verification") return plain(200, String(payload.challenge ?? ""));
  const event = payload.event;
  if (payload.type === "event_callback" && event?.type === "link_shared" && typeof event.channel === "string" && typeof event.user === "string" && typeof payload.team_id === "string") {
    const team = payload.team_id;
    ctx.waitUntil(
      unfurlLinks(config, slack, team, event as LinkShared).catch((error: unknown) => {
        console.error(JSON.stringify({ message: "slack unfurl failed", error: error instanceof Error ? error.message : String(error) }));
      })
    );
  }
  return new Response(null, { status: 200 });
}

/** A Slack error the next try may get past: Slack was busy or unreachable. */
export const retryable = (error: string | undefined) => error === "ratelimited" || error === "fatal_error" || error === "internal_error" || error?.startsWith("http_5") === true;

/** The full workspace member a person is, by their email; null when the workspace has none, or only a guest, with it. */
export async function slackMemberOf(slack: SlackConfig, email: string): Promise<{ id: string } | { error: string } | null> {
  const found = await slack.api.call("users.lookupByEmail", { email });
  if (!found.ok) return found.error === "users_not_found" ? null : { error: found.error ?? "unknown_error" };
  const user = found.user as Member | undefined;
  return user?.id && !user.deleted && !user.is_bot && !user.is_restricted && !user.is_ultra_restricted ? { id: user.id } : null;
}
