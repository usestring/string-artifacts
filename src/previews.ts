import { NO_GRANTS } from "./access";
import { findArtifacts, opensFor, opensNow, type ArtifactRow, type Visibility } from "./artifacts";
import type { Caller } from "./auth";
import type { Config } from "./config";
import { badRequest } from "./errors";
import { clip, escapeHTML } from "./html";
import { linkByToken, linkOpensForAnyone, type LinkRow } from "./links";
import { linkThumbnailURL, signedThumbnailURL, thumbnailOf, thumbnailURL } from "./thumbnails";

export const PRIVATE_TITLE = "Private artifact";
const PROVIDER = "String Artifacts";
const MAX_DESCRIPTION = 300;

/**
 * What a link to an artifact shows where it is pasted: a Slack unfurl, an Open Graph card, an oEmbed answer, a
 * preview_link result. `private` shows nothing of the page: no title, owner, description or picture.
 */
export type LinkPreview = {
  url: string;
  private: boolean;
  title: string;
  description: string | null;
  owner: string | null;
  version: number | null;
  visibility: Visibility | null;
  thumbnail: { url: string; width: number; height: number } | null;
};

/**
 * Who a preview is shown to. `anyone` is whoever holds the link, such as a site fetching it for its card. `caller` is
 * an API key's holder. `organization` is a Slack workspace an organization connected, in a conversation shared with
 * nobody outside it, where `poster` is the person who pasted the link.
 */
export type Audience = { kind: "anyone" } | { kind: "caller"; caller: Caller } | { kind: "organization"; organizationID: string; poster: Caller | null };

/** An audience, or how to find it out only when a preview depends on it, as a Slack conversation's costs calls to Slack. */
export type AudienceOf = Audience | (() => Promise<Audience>);

/**
 * The artifact a link names: by its address, with the version `?v=` asks for, or through a share link, `open` when
 * anyone holding that link opens the page.
 */
export type Target = { artifact: ArtifactRow; version: number | null; link: { token: string; open: boolean } | null };

const ARTIFACT_PATH = /^\/a\/([\w-]+)\/?$/;
const LINK_PATH = /^\/s\/([\w-]+)\/?$/;

/** What an artifact's own address names, at the version it asks for or the current one. */
export const addressTarget = (artifact: ArtifactRow, version: number | null): Target => ({ artifact, version, link: null });

/** What share link `token` names, open only while anyone holding it opens the page with nothing to give or spend. */
export const linkTarget = (artifact: ArtifactRow, token: string, link: LinkRow): Target => ({
  artifact,
  version: null,
  link: { token, open: linkOpensForAnyone(link, new Date().toISOString()) }
});

/**
 * The artifact a link on this instance names; "missing" for one that names nothing there, which previews as a
 * private page does so nobody learns what exists; null for a link that is not to an artifact here at all.
 */
async function targetOf(config: Config, link: string): Promise<Target | "missing" | null> {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.origin !== config.appOrigin) return null;
  const byID = url.pathname.match(ARTIFACT_PATH);
  if (byID) {
    const [artifact] = await findArtifacts(config, [byID[1]]);
    const requested = Number(url.searchParams.get("v"));
    return artifact ? addressTarget(artifact, Number.isInteger(requested) && requested > 0 ? requested : null) : "missing";
  }
  const byLink = url.pathname.match(LINK_PATH);
  if (!byLink) return null;
  const shared = await linkByToken(config, byLink[1]);
  const [artifact] = shared ? await findArtifacts(config, [shared.artifact_id]) : [];
  return shared && artifact ? linkTarget(artifact, byLink[1], shared) : "missing";
}

/** Whether anyone holding the link opens the page: public by its address, or through a share link that opens for anyone. */
function opensForAnyone(target: Target): boolean {
  return (target.link === null || target.link.open) && opensFor({ caller: null, grants: NO_GRANTS }, target.artifact, target.link !== null);
}

/**
 * Whether the audience sees an org or public page that does not open for anyone: a caller who opens it, and a Slack
 * workspace of its own organization, when the person who pasted the link opens it too.
 */
async function audienceSees(config: Config, audience: Audience, artifact: ArtifactRow): Promise<boolean> {
  if (audience.kind === "anyone") return false;
  if (audience.kind === "caller") return opensNow(config, audience.caller, artifact);
  return artifact.organization_id === audience.organizationID && audience.poster !== null && (await opensNow(config, audience.poster, artifact));
}

export function privatePreview(url: string): LinkPreview {
  return { url, private: true, title: PRIVATE_TITLE, description: null, owner: null, version: null, visibility: null, thumbnail: null };
}

/**
 * What `link` shows its audience: the page's title, owner, description and picture when the audience may see it, and
 * otherwise only that it is a private artifact, the same as for a link that names nothing. Null for a link that is
 * not to an artifact on this instance.
 */
export async function previewLink(config: Config, audience: AudienceOf, link: string): Promise<LinkPreview | null> {
  const target = await targetOf(config, link);
  if (target === null) return null;
  return target === "missing" ? privatePreview(link) : previewOf(config, audience, link, target);
}

/**
 * previewLink for a target already read. A private page never shows where it is pasted, whoever holds the link, and a
 * share link shows its page only where it opens for anyone. The picture is the version's own, linked where the
 * audience can fetch it: at the page's own address when it opens for anyone, and for a Slack workspace, a signed
 * link that stops when the page leaves its organization's view. The owner is named by name alone, never by address.
 */
export async function previewOf(config: Config, audienceOf: AudienceOf, link: string, target: Target): Promise<LinkPreview> {
  const { artifact } = target;
  const forAnyone = opensForAnyone(target);
  let audience: Audience | null = null;
  if (!forAnyone) {
    if (target.link !== null || artifact.visibility === "private") return privatePreview(link);
    audience = typeof audienceOf === "function" ? await audienceOf() : audienceOf;
    if (!(await audienceSees(config, audience, artifact))) return privatePreview(link);
  }
  const version = Math.min(target.version ?? artifact.current_version, artifact.current_version);
  const picture = await thumbnailOf(config, artifact.id, version);
  const pictureURL = !picture
    ? null
    : forAnyone
      ? target.link
        ? linkThumbnailURL(config, target.link.token)
        : thumbnailURL(config, artifact.id, version)
      : audience?.kind === "organization"
        ? await signedThumbnailURL(config, artifact.id, version, audience.organizationID)
        : null;
  return {
    url: link,
    private: false,
    title: artifact.title,
    description: artifact.description ? clip(artifact.description, MAX_DESCRIPTION) : null,
    owner: artifact.owner_name?.trim() || null,
    version,
    visibility: artifact.visibility,
    thumbnail: pictureURL && picture ? { url: pictureURL, width: picture.width, height: picture.height } : null
  };
}

/** preview_link: what a link shows the caller, refusing anything that is not a link to an artifact here. */
export async function previewForCaller(config: Config, caller: Caller, link: string): Promise<LinkPreview> {
  const preview = await previewLink(config, { kind: "caller", caller }, link);
  if (!preview) throw badRequest(`Give a link to an artifact on ${config.appOrigin}: /a/<id> or a share link /s/<token>`);
  return preview;
}

/** The oEmbed discovery link and Open Graph tags of a page that opens for anyone, from what it previews as. */
export function openGraphTags(config: Config, preview: LinkPreview): string {
  const meta = (property: string, content: string | number) => `<meta property="${property}" content="${escapeHTML(content)}">`;
  const tags = [
    meta("og:type", "website"),
    meta("og:site_name", PROVIDER),
    meta("og:title", preview.title),
    meta("og:url", preview.url),
    ...(preview.description ?? preview.owner ? [meta("og:description", preview.description ?? `By ${preview.owner}`)] : []),
    `<meta name="twitter:card" content="${preview.thumbnail ? "summary_large_image" : "summary"}">`
  ];
  if (preview.thumbnail) {
    tags.push(meta("og:image", preview.thumbnail.url), meta("og:image:width", preview.thumbnail.width), meta("og:image:height", preview.thumbnail.height), meta("og:image:alt", preview.title));
  }
  if (!preview.private) {
    const oembed = `${config.appOrigin}/oembed?${new URLSearchParams({ url: preview.url, format: "json" })}`;
    tags.push(`<link rel="alternate" type="application/json+oembed" href="${escapeHTML(oembed)}" title="${escapeHTML(preview.title)}">`);
  }
  return tags.join("\n");
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300", "access-control-allow-origin": "*" }
  });

const OEMBED_NOT_FOUND = { error: "No embed for this link" };

/**
 * oEmbed for links that open for anyone, as a link with its title, owner and picture. Anything else, a private or org
 * page or a link that names nothing, is the same 404, so an answer never says what exists. A picture is left out
 * when maxwidth or maxheight is smaller than it, as the spec asks.
 */
export async function handleOEmbed(config: Config, url: URL): Promise<Response> {
  const format = url.searchParams.get("format") ?? "json";
  if (format !== "json") return json({ error: "Only format=json is served" }, 501);
  const link = url.searchParams.get("url");
  if (!link) return json({ error: "Give the url to embed" }, 400);
  const preview = await previewLink(config, { kind: "anyone" }, link);
  if (!preview || preview.private) return json(OEMBED_NOT_FOUND, 404);
  const fits = (name: string, size: number) => {
    const most = Number(url.searchParams.get(name) ?? Number.POSITIVE_INFINITY);
    return !(most < size);
  };
  const picture = preview.thumbnail && fits("maxwidth", preview.thumbnail.width) && fits("maxheight", preview.thumbnail.height) ? preview.thumbnail : null;
  return json({
    version: "1.0",
    type: "link",
    title: preview.title,
    ...(preview.owner ? { author_name: preview.owner } : {}),
    provider_name: PROVIDER,
    provider_url: config.appOrigin,
    cache_age: 300,
    ...(picture ? { thumbnail_url: picture.url, thumbnail_width: picture.width, thumbnail_height: picture.height } : {})
  });
}

/** The fetchers that make link cards, by the names robots.txt lets read what a card needs. */
export const CARD_FETCHERS = ["Slackbot-LinkExpanding", "Slackbot", "Twitterbot", "LinkedInBot", "facebookexternalhit", "Discordbot", "TelegramBot", "WhatsApp", "Iframely", "Embedly", "SkypeUriPreview"];

// WHY: app names alone also match those apps' own in-app browsers, which people use, so only fetchers are named.
const FETCHES_CARDS = new RegExp([...CARD_FETCHERS, "bot\\b", "bot/", "preview"].join("|"), "i");

/** Whether a request comes from a site or app fetching a link to show its card: it gets a card instead of the sign-in redirect a person gets. */
export function fetchesPreviews(request: Request): boolean {
  return FETCHES_CARDS.test(request.headers.get("user-agent") ?? "");
}
