import { authorizeArtifact, type ArtifactRow } from "./artifacts";
import { FRAME_ANCESTOR, type Config } from "./config";
import { contentURL, mintViewToken } from "./content";
import { badRequest, HTTPError, notEnabled, notFound } from "./errors";
import { escapeHTML, plain } from "./html";
import { hasLiveLink, linkByToken, linkState, recordDeniedVisit } from "./links";

const EMBEDS_NOT_ENABLED = "Embedding is not enabled yet: this server's database is waiting for migration 0029_embeds.sql";
export const ANY_SITE = "*";
export const MAX_EMBED_SITES = 20;

/** Where an artifact shows in an iframe on the sites allowed to embed it, and the iframe to paste there. */
export type Embed = { sites: string[]; url: string | null; snippet: string | null };

export function embedsEnabled(config: Config): Promise<boolean> {
  return config.store.hasColumn("artifacts", "embed_sites");
}

export async function assertEmbedsEnabled(config: Config): Promise<void> {
  if (!(await embedsEnabled(config))) throw notEnabled(EMBEDS_NOT_ENABLED);
}

/** An http(s) origin, by the rule UI_FRAME_ANCESTORS follows: a bare scheme would be every site of that scheme. */
const isSite = (source: string) => /^https?:\/\//.test(source) && FRAME_ANCESTOR.test(source);

const SITES_SHAPE = 'embed_sites is a list of origins, such as ["https://docs.example.com"], ["*"] for any site, or [] to turn embedding off';

/** The sites an admin gave, normalized; null turns embedding off. */
export function parseEmbedSites(value: unknown): string[] | null {
  if (value === null) return null;
  if (!Array.isArray(value) || value.some((site) => typeof site !== "string")) throw badRequest(SITES_SHAPE);
  const sites = [...new Set((value as string[]).map((site) => site.trim().toLowerCase().replace(/\/$/, "")).filter(Boolean))];
  if (sites.length === 0) return null;
  if (sites.includes(ANY_SITE)) {
    if (sites.length > 1) throw badRequest('"*" is any site, so it goes alone');
    return [ANY_SITE];
  }
  if (sites.length > MAX_EMBED_SITES) throw badRequest(`At most ${MAX_EMBED_SITES} sites may embed a page; use ["*"] for any site`);
  const bad = sites.find((site) => !isSite(site));
  if (bad) throw badRequest(`"${bad}" is not a site: give its origin, such as https://docs.example.com or https://*.example.com`);
  return sites;
}

/** The sites stored on an artifact; null while embedding is off. What is stored goes into a CSP header, so anything else is dropped. */
export function storedSites(value: string | null | undefined): string[] | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    const sites = Array.isArray(parsed) ? parsed.filter((site): site is string => typeof site === "string" && (site === ANY_SITE || isSite(site))) : [];
    return sites.length > 0 ? sites : null;
  } catch {
    return null;
  }
}

/** A change of sites, which `widens` when the page shows somewhere new and otherwise only narrows where it shows. */
export type EmbedChange = { sites: string[] | null; previous: string[] | null; widens: boolean };

/** null when `sites` is what the artifact has already. */
export function embedChange(artifact: Pick<ArtifactRow, "embed_sites">, sites: string[] | null): EmbedChange | null {
  const previous = storedSites(artifact.embed_sites);
  if (JSON.stringify(previous) === JSON.stringify(sites)) return null;
  const widens = sites !== null && (previous === null || (!previous.includes(ANY_SITE) && sites.some((site) => !previous.includes(site))));
  return { sites, previous, widens };
}

export function embedSnippet(url: string, title: string): string {
  return `<iframe src="${escapeHTML(url)}" title="${escapeHTML(title)}" width="100%" height="600" style="border:0" allow="fullscreen; clipboard-write" loading="lazy"></iframe>`;
}

/**
 * The artifact's embedding, for a summary, from `publicURL`, what opens it for everyone: /embed/<id> while that is its
 * own address, its live link's /embed once only the link opens it; null while embedding is off and before migration 0029.
 */
export function embedOf(config: Config, row: ArtifactRow, publicURL: string | null): Embed | null {
  const sites = storedSites(row.embed_sites);
  if (!sites) return null;
  const byID = (row.public_mode ?? "id") === "id";
  const url = publicURL === null || (!byID && (row.link_password || row.link_max_uses != null)) ? null : byID ? `${config.appOrigin}/embed/${row.id}` : `${publicURL}/embed`;
  return { sites, url, snippet: url && embedSnippet(url, row.title) };
}

/**
 * The sites allowed to frame an embed of `artifact`, which a view token minted for one reads once access is decided: it
 * stops when embedding is turned off, and one minted through a link stops once that link is revoked, expires or gets a
 * password or a use limit, neither of which an embed can ask for or count.
 */
export function assertEmbeddable(artifact: ArtifactRow, linkID: string | null): string[] {
  const sites = storedSites(artifact.embed_sites);
  if (!sites) throw notFound();
  if (linkID !== null && (artifact.link_id !== linkID || artifact.link_password || artifact.link_max_uses != null || !hasLiveLink(artifact, new Date().toISOString()))) throw notFound();
  return sites;
}

const REFUSALS: Record<number, string> = { 410: "Gone", 451: "Unavailable" };

/** A refused embed says nothing of why; the app's frame-ancestors 'none' keeps even that out of other sites' frames. */
const refused = (status: number) => plain(REFUSALS[status] ? status : 404, REFUSALS[status] ?? "Not found");

async function toContent(config: Config, artifact: ArtifactRow, linkID: string | null): Promise<Response> {
  assertEmbeddable(artifact, linkID);
  const token = await mintViewToken(config, { artifactID: artifact.id, version: artifact.current_version, viewerID: null, embed: { linkID } });
  return new Response(null, { status: 302, headers: { location: contentURL(config, token), "cache-control": "no-store" } });
}

async function orRefused(show: () => Promise<Response>): Promise<Response> {
  try {
    return await show();
  } catch (error) {
    if (error instanceof HTTPError) return refused(error.status);
    throw error;
  }
}

/**
 * /embed/<id>: the current version on the content host, for anyone, while embedding is on and the page opens by its
 * id. It never reads the session, so a private or org page is as missing here as one that never was.
 */
export function embedByID(config: Config, id: string): Promise<Response> {
  return orRefused(async () => {
    if (!(await embedsEnabled(config))) throw notFound();
    const { artifact } = await authorizeArtifact(config, null, "read", id);
    return toContent(config, artifact, null);
  });
}

/**
 * /s/<token>/embed: as /embed/<id>, through the live public link while it has no password and no use limit; a recipient's
 * link never embeds. A dead link's visit is logged as on its page.
 */
export async function embedByLink(config: Config, token: string): Promise<Response> {
  const link = await linkByToken(config, token);
  if (!link || link.password_hash !== null || link.label || link.max_uses != null || !(await embedsEnabled(config))) return refused(404);
  const state = linkState(link, new Date().toISOString());
  if (state !== "live") {
    await recordDeniedVisit(config, null, link, state);
    return refused(410);
  }
  return orRefused(async () => {
    const { artifact } = await authorizeArtifact(config, null, "read", link.artifact_id, { through: "link" });
    return toContent(config, artifact, link.id);
  });
}
