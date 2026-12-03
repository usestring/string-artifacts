// What the MCP Apps viewer checks before it shows anything. The host relays a tool result it got from the server,
// but the viewer runs in the host's sandbox, so whatever reaches it is treated as untrusted.

/** What the viewer shows of a read_artifact or publish_artifact result; expiresAt is when viewURL stops, in ms. */
export type Shown = { id: string; title: string; version: number; viewURL: string | null; expiresAt: number | null; url: string | null };

const ARTIFACT_ID = /^art_[\w-]{1,64}$/;
const MAX_TITLE = 300;

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parseURL(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** `value` as a URL on `origin` whose path `path` accepts, with no credentials, query or fragment; null for anything else. */
function urlOn(value: unknown, origin: string, path: (pathname: string) => boolean): string | null {
  const url = typeof value === "string" ? parseURL(value) : null;
  if (!url || url.origin !== parseURL(origin)?.origin) return null;
  return path(url.pathname) && !url.username && !url.password && !url.search && !url.hash ? url.href : null;
}

/**
 * The artifact a tool result is about, or null for an error or anything else. The view link in its _meta must read that
 * version of that artifact from the content origin, and its url must be the artifact's page on the app origin, which
 * the viewer opens at that version.
 */
export function readResult(result: unknown, origins: { app: string; content: string }): Shown | null {
  if (!isObject(result) || result.isError === true || !isObject(result.structuredContent)) return null;
  const content = result.structuredContent;
  const meta = isObject(result._meta) ? result._meta : {};
  const id = content.id;
  if (typeof id !== "string" || !ARTIFACT_ID.test(id)) return null;
  // read_artifact gives the version it read as an object, with that version's title; publish_artifact the new one as a number.
  const read = isObject(content.version) ? content.version : null;
  const version = read ? read.version : content.version;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) return null;
  const title = [read?.title, content.title].find((value): value is string => typeof value === "string" && value !== "") ?? id;
  const page = urlOn(content.url, origins.app, (path) => path === `/a/${id}`);
  const expires = typeof meta.view_expires_at === "string" ? Date.parse(meta.view_expires_at) : NaN;
  return {
    id,
    title: title.slice(0, MAX_TITLE),
    version,
    viewURL: urlOn(meta.view_url, origins.content, (path) => path.startsWith(`/t/${id}.${version}.`)),
    expiresAt: Number.isFinite(expires) ? expires : null,
    url: page && `${page}?v=${version}`
  };
}

/**
 * Whether the host keeps the viewer from framing the content origin: the CSP it says it approved leaves the origin out
 * of its frame domains, or, saying nothing, it is ChatGPT (`inChatGPT`, its window.openai), which allows no nested frame.
 */
export function framesBlocked(hostCapabilities: unknown, contentOrigin: string, inChatGPT: boolean): boolean {
  const sandbox = isObject(hostCapabilities) ? hostCapabilities.sandbox : undefined;
  const approved = isObject(sandbox) ? sandbox.csp : undefined;
  if (!isObject(approved)) return inChatGPT;
  const frames = Array.isArray(approved.frameDomains) ? approved.frameDomains : [];
  return !frames.some((domain) => typeof domain === "string" && parseURL(domain)?.origin === parseURL(contentOrigin)?.origin);
}

const DEFAULT_PORTS: Record<string, string> = { "http:": "80", "https:": "443" };

/** CSP source matching for what UI_FRAME_ANCESTORS takes: an origin, an origin with a *. host, or a scheme. */
function sourceMatches(source: string, origin: string): boolean {
  const url = parseURL(origin);
  if (!url) return false;
  const scheme = source.match(/^([a-z][a-z0-9+.-]*):$/i);
  if (scheme) return url.protocol === `${scheme[1].toLowerCase()}:`;
  const parts = source.match(/^([a-z][a-z0-9+.-]*):\/\/(\*\.)?([a-z0-9.-]+)(?::(\d+))?$/i);
  if (!parts) return false;
  const [, sourceScheme, wildcard, host, port] = parts.map((part) => part?.toLowerCase());
  // As in CSP, an http source also matches https, and one with no port only the default port.
  const schemeMatches = url.protocol === `${sourceScheme}:` || (sourceScheme === "http" && url.protocol === "https:");
  const hostMatches = wildcard ? url.hostname.endsWith(`.${host}`) : url.hostname === host;
  const portMatches = port === undefined ? url.port === "" : (url.port || DEFAULT_PORTS[url.protocol]) === port;
  return schemeMatches && hostMatches && portMatches;
}

/**
 * Whether the content host's frame-ancestors, `allowed`, admits every origin the page's frame would sit under: the
 * viewer's own and each of its ancestors'. Where the browser cannot list them (null), none is admitted, since a frame
 * the content host refuses shows the person nothing.
 */
export function ancestorsAllowed(ancestors: string[] | null, allowed: string[]): boolean {
  return ancestors !== null && ancestors.every((origin) => allowed.some((source) => sourceMatches(source, origin)));
}

// WHY: this file ends up inside the viewer's own inline <script>, which "</script" would end and "<!--" would confuse,
// so neither appears in it as written.
const DOCTYPE = /^﻿?\s*(?:<[!]--(?:(?!-->)[\s\S])*-->\s*)*<!doctype[^>]*>/i;

/** With the base, a link to #name would leave the srcdoc document for the content host; this keeps it in the page. */
const SAME_PAGE_LINKS = `<script>document.addEventListener("click",function(e){var a=!e.defaultPrevented&&e.target instanceof Element&&e.target.closest('a[href^="#"]');if(a){e.preventDefault();location.hash=a.getAttribute("href")}})${"<" + "/script>"}`;

/**
 * The page as a srcdoc frame shows it: first a <base> on the content host, so its relative files load from there, and
 * the script that keeps same-page links in it. Placed after the doctype, which must come first, the parser puts both in
 * the head the page's own markup opens.
 */
export function srcdocPage(html: string, base: string): string {
  const head = `<base href="${base.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}">${SAME_PAGE_LINKS}`;
  const doctype = html.match(DOCTYPE)?.[0];
  return doctype === undefined ? `${head}${html}` : `${doctype}${head}${html.slice(doctype.length)}`;
}
