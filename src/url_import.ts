import type { Caller } from "./auth";
import { assertMayPublish, ENTRY_FILE, MAX_TITLE, publishArtifact, type HeldPublish, type PublishResult, type UploadFile, type Visibility } from "./artifacts";
import type { Config } from "./config";
import { CDN_ORIGINS, FONT_ORIGINS } from "./content";
import { badRequest, tooLarge, tooManyRequests } from "./errors";
import { escapeHTML, formatBytes } from "./html";
import { characterAt } from "./html_source";
import { textPage } from "./knowledge";
import { fetchChecked, NOT_PUBLIC, publicAddresses, urlProblem, type Network } from "./network";
import { parseProvenance, type Provenance } from "./provenance";

/** The User-Agent an import sends: the product, and nothing of the instance or of who asked. */
export const IMPORT_USER_AGENT = "String-Artifacts-Import/1";
/** The most redirects one fetch follows, each address checked before it is asked. */
export const MAX_REDIRECTS = 5;
/**
 * The most requests one import makes, its page's and every redirect included. With two lookups for each new host and a
 * write for each file it keeps, an import stays far inside the 1,000 subrequests a Cloudflare Worker may make.
 */
export const MAX_IMPORT_REQUESTS = 100;
/** The longest address an import takes, which is what provenance.source_url holds. */
export const MAX_IMPORT_URL = 500;
/** The action of the event an import records beside its version's publish. */
export const IMPORT_EVENT = "artifact.import";
const REQUEST_MS = 10_000;
/** How long an import's requests may take in all; a file not fetched by then keeps its address. */
const IMPORT_MS = 30_000;
// WHY: a Worker holds at most six connections open at once, so more at a time would only queue.
const PARALLEL_FETCHES = 6;
/** The most left-out references a result lists; not_imported_total counts them all. */
const MAX_LISTED = 100;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const PAGE_ACCEPT = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8";

export type ImportInput = {
  url: string;
  artifactID?: string;
  title?: string;
  description?: string;
  visibility?: Visibility;
  projectID?: string;
  message?: string;
  expectedVersion?: number;
  /** What the caller declares of how it was made; source_url is always the address imported. */
  provenance?: Provenance;
};

/** What a page needs from another file, by how it uses it. */
export type ResourceKind = "stylesheet" | "script" | "image" | "font" | "icon" | "media" | "frame";
/** A page's reference to another file, or to another page, which an import points at its address and never fetches. */
type Reference = ResourceKind | "link";

/** A reference an import left pointing at its address, and why. */
export type NotImported = { url: string; kind: ResourceKind; reason: string };

/** What an import fetched and kept, beside the publish it made. */
export type ImportReport = {
  /** The address asked for. */
  source_url: string;
  /** The address the page came from after redirects. */
  fetched_url: string;
  fetched_at: string;
  /** The page's type as its server sent it, without parameters. */
  content_type: string;
  /** The files the version holds, index.html included. */
  files: number;
  bytes: number;
  /** The requests the import made, redirects included. */
  requests: number;
  /** The first MAX_LISTED references left at their addresses. */
  not_imported: NotImported[];
  not_imported_total: number;
};

export type ImportResult = (PublishResult | HeldPublish) & { import: ImportReport };

/** A file one fetch ended at: where it came from after redirects, its type as sent, and its bytes. */
type Fetched = { url: URL; type: string; bytes: Uint8Array<ArrayBuffer> };

/** Why a fetch came to nothing: a refused page's reason, or why a file a page needs keeps its address. */
class Unfetched extends Error {
  constructor(
    message: string,
    readonly large = false
  ) {
    super(message);
  }
}

/** Why a request failed, in words for its caller: the timeout, or what the connection said. */
function failure(error: unknown, signal: AbortSignal): string {
  if (signal.aborted) return "it did not answer in time";
  const said = error instanceof Error ? error.message.replace(/\s+/g, " ").trim().slice(0, 200) : "";
  return said ? `it could not be reached: ${said}` : "it could not be reached";
}

/**
 * Everything one import fetches, under one count of requests, one clock and one budget of bytes. Each address is
 * checked as a webhook's is, redirects too, and a name is looked up once an import.
 */
class Fetcher {
  requests = 0;
  /** The bytes kept so far, counted as they arrive, so files read at once never hold more than one version may. */
  bytes = 0;
  private readonly lookups = new Map<string, Promise<string[] | null>>();

  constructor(
    private readonly network: Network,
    readonly maxBytes: number,
    private readonly deadline: number
  ) {}

  private addressesOf(host: string): Promise<string[] | null> {
    let found = this.lookups.get(host);
    if (!found) this.lookups.set(host, (found = publicAddresses(this.network, host)));
    return found;
  }

  /** The answer `start` ends at, through at most MAX_REDIRECTS redirects, each address checked before it is asked. */
  async get(start: URL, accept: string): Promise<Fetched> {
    let url = start;
    for (let redirects = 0; ; redirects++) {
      const where = redirects === 0 ? "" : `it redirects to ${url.protocol === "https:" ? url.host : url.href}, and `;
      const problem = urlProblem(url.href);
      if (problem) throw new Unfetched(`${where}${problem}`);
      const addresses = await this.addressesOf(url.hostname);
      if (!addresses) throw new Unfetched(`${where}${NOT_PUBLIC}`);
      if (this.requests >= MAX_IMPORT_REQUESTS) throw new Unfetched(`an import makes at most ${MAX_IMPORT_REQUESTS} requests`);
      const left = this.deadline - Date.now();
      if (left <= 0) throw new Unfetched(`the import's ${IMPORT_MS / 1000} seconds ran out`);
      this.requests++;
      const signal = AbortSignal.timeout(Math.min(REQUEST_MS, left));
      let response: Response;
      try {
        response = await this.send(url, addresses, accept, signal);
      } catch (error) {
        throw new Unfetched(failure(error, signal));
      }
      if (REDIRECTS.has(response.status)) {
        await response.body?.cancel().catch(() => {});
        if (redirects >= MAX_REDIRECTS) throw new Unfetched(`it redirects more than ${MAX_REDIRECTS} times`);
        url = nextHop(response, url);
        continue;
      }
      if (response.status < 200 || response.status > 299) {
        await response.body?.cancel().catch(() => {});
        throw new Unfetched(`it answered ${response.status}`);
      }
      return { url, type: response.headers.get("content-type") ?? "", bytes: await this.read(response, signal) };
    }
  }

  /** One request, to an address that was checked, with nothing of the caller's: no cookies, no credentials, no referrer. */
  private send(url: URL, addresses: string[], accept: string, signal: AbortSignal): Promise<Response> {
    return fetchChecked(this.network, url.href, addresses, { method: "GET", headers: { accept, "user-agent": IMPORT_USER_AGENT }, redirect: "manual", signal });
  }

  private overBytes(): Unfetched {
    return new Unfetched(`it would take the artifact past the ${formatBytes(this.maxBytes)} one version may hold`, true);
  }

  /** The body, counted against the import's bytes as each part arrives. */
  private async read(response: Response, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    const declared = Number(response.headers.get("content-length") ?? Number.NaN);
    if (declared > this.maxBytes - this.bytes) {
      await response.body?.cancel().catch(() => {});
      throw this.overBytes();
    }
    if (!response.body) return new Uint8Array(0);
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let mine = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        mine += value.byteLength;
        this.bytes += value.byteLength;
        if (this.bytes > this.maxBytes) throw this.overBytes();
        parts.push(value);
      }
    } catch (error) {
      this.bytes -= mine;
      await reader.cancel().catch(() => {});
      throw error instanceof Unfetched ? error : new Unfetched(failure(error, signal));
    }
    const bytes = new Uint8Array(mine);
    let at = 0;
    for (const part of parts) {
      bytes.set(part, at);
      at += part.byteLength;
    }
    return bytes;
  }

  /** Gives back the bytes of a file fetched and then not kept. */
  release(bytes: Uint8Array): void {
    this.bytes -= bytes.byteLength;
  }
}

/** Where a redirect goes, without its fragment, which no server sees. */
function nextHop(response: Response, from: URL): URL {
  const location = response.headers.get("location");
  try {
    if (location) {
      const next = new URL(location, from);
      next.hash = "";
      return next;
    }
  } catch {
    // An address that does not parse is no better than none.
  }
  throw new Unfetched(`it answered ${response.status} without an address to go to`);
}

/** A MIME type alone, lowercased, without its parameters. */
const mediaType = (type: string) => type.split(";")[0].trim().toLowerCase();

/** The extension each type an import keeps is saved with; the content host serves a file by its extension's type. */
const EXTENSIONS: Record<string, string> = {
  "text/html": "html",
  "application/xhtml+xml": "html",
  "text/css": "css",
  "text/javascript": "js",
  "application/javascript": "js",
  "application/x-javascript": "js",
  "application/ecmascript": "js",
  "text/ecmascript": "js",
  "image/png": "png",
  "image/x-png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/pjpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/svg+xml": "svg",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "font/woff": "woff",
  "font/woff2": "woff2",
  "font/ttf": "ttf",
  "font/otf": "otf",
  "font/sfnt": "ttf",
  "application/font-woff": "woff",
  "application/font-woff2": "woff2",
  "application/x-font-woff": "woff",
  "application/x-font-ttf": "ttf",
  "application/x-font-truetype": "ttf",
  "application/x-font-otf": "otf",
  "application/x-font-opentype": "otf",
  "application/vnd.ms-opentype": "otf",
  "application/pdf": "pdf",
  "text/markdown": "md",
  "text/x-markdown": "md",
  "text/csv": "csv",
  "application/json": "json",
  "text/plain": "txt"
};
/** Types that say nothing of what a file is, for which the extension of its address decides. */
const GENERIC = new Set(["", "application/octet-stream", "binary/octet-stream", "application/binary", "application/unknown", "text/plain"]);

const IMAGES = ["png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "ico"];
/** What a file of each kind may be saved as. */
const KEEPS: Record<"stylesheet" | "script" | "image" | "font" | "icon", ReadonlySet<string>> = {
  stylesheet: new Set(["css"]),
  script: new Set(["js", "mjs"]),
  image: new Set(IMAGES),
  icon: new Set(IMAGES),
  font: new Set(["woff", "woff2", "ttf", "otf"])
};
const A_KIND: Record<ResourceKind, string> = {
  stylesheet: "a stylesheet",
  script: "a script",
  image: "an image",
  font: "a font",
  icon: "an image",
  media: "audio or video",
  frame: "a page"
};

/** The lowercased extension of the last segment of `url`'s path; "" when it has none. */
function extensionIn(url: URL): string {
  const name = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** The extension a fetched file is saved with: its type's, or for a type that says nothing its address's; null when `allowed` has neither. */
function extensionOf(type: string, url: URL, allowed: ReadonlySet<string>): string | null {
  const media = mediaType(type);
  const byType = EXTENSIONS[media];
  if (byType && allowed.has(byType)) return byType;
  if (!GENERIC.has(media)) return null;
  const byName = extensionIn(url);
  return allowed.has(byName) ? byName : null;
}

/** What a page imported on its own is shown as, beside the index.html made to show it. */
type Single = { kind: "pdf" | "image" | "text"; extension: string };

const SINGLES: Record<string, Single> = {
  pdf: { kind: "pdf", extension: "pdf" },
  ...Object.fromEntries(IMAGES.map((extension) => [extension, { kind: "image", extension }])),
  md: { kind: "text", extension: "md" },
  markdown: { kind: "text", extension: "md" },
  csv: { kind: "text", extension: "csv" },
  json: { kind: "text", extension: "json" },
  txt: { kind: "text", extension: "txt" }
};

/** What the page asked for is: an HTML page, one of the files an artifact shows on its own, or null for anything else. */
function pageKind(page: Fetched): "html" | Single | null {
  const media = mediaType(page.type);
  if (media === "text/html" || media === "application/xhtml+xml") return "html";
  if (media.endsWith("+json")) return SINGLES.json;
  const byType = EXTENSIONS[media];
  if (byType && byType !== "txt" && SINGLES[byType]) return SINGLES[byType];
  if (!GENERIC.has(media)) return null;
  const byName = extensionIn(page.url);
  if (byName === "html" || byName === "htm") return "html";
  return SINGLES[byName] ?? (media === "text/plain" ? SINGLES.txt : null);
}

/** Text as the parser reads it, character references decoded: HTMLRewriter hands attributes and text over as written. */
function decodeReferences(source: string): string {
  if (!source.includes("&")) return source;
  let text = "";
  let at = 0;
  for (let next = source.indexOf("&"); next >= 0; next = source.indexOf("&", at)) {
    text += source.slice(at, next);
    const read = characterAt(source, next);
    text += read.text ?? source.slice(next, read.next);
    at = read.next;
  }
  return text + source.slice(at);
}

/** A value for setAttribute, which escapes quotes and leaves ampersands as they are. */
const attributeValue = (value: string) => value.replace(/&/g, "&amp;");

const HTML_CHARSET = /<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i;
const CSS_CHARSET = /^@charset\s+"([\w.:-]+)"/;

/** Bytes as text, in the encoding a byte order mark, then the type, then the file itself names; UTF-8 when none does. */
function decodeText(bytes: Uint8Array, type: string, declared?: RegExp): string {
  let label = /;\s*charset\s*=\s*["']?([\w.:-]+)/i.exec(type)?.[1];
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) label = "utf-8";
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) label = "utf-16be";
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) label = "utf-16le";
  else if (!label && declared) label = declared.exec(String.fromCharCode(...bytes.subarray(0, 1024)))?.[1];
  try {
    return new TextDecoder(label ?? "utf-8").decode(bytes);
  } catch {
    // WHY: an encoding the runtime does not know reads as UTF-8, as a browser falls back for one it does not.
    return new TextDecoder().decode(bytes);
  }
}

/**
 * An escape, kept, so a quote escaped in a selector opens no string; a comment, kept; @import with its address; url();
 * or a string, which names a file only after @import. A string left
 * open is taken whole and kept, and the space in url() is read once, so each part of a stylesheet is read once.
 */
const CSS_REFERENCE =
  /\\[\s\S]|\/\*[\s\S]*?(?:\*\/|$)|(@import\s*)?(?:url\(\s*(?:(?:"((?:[^"\\\n]|\\[\s\S])*)"|'((?:[^'\\\n]|\\[\s\S])*)'|([^"'()\s]+))\s*)?\)|"((?:[^"\\\n]|\\[\s\S])*)"|'((?:[^'\\\n]|\\[\s\S])*)'|"(?:[^"\\\n]|\\[\s\S])*|'(?:[^'\\\n]|\\[\s\S])*)/gi;

/** A CSS string's text, its escapes read. */
const unescapeCSS = (text: string) =>
  text.replace(/\\(?:([0-9a-fA-F]{1,6})\s?|\n|([\s\S]))/g, (_, hex: string | undefined, other: string | undefined) =>
    hex ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff) || 0xfffd) : (other ?? "")
  );

const quoteCSS = (text: string) => `"${text.replace(/["\\\n]/g, (character) => (character === "\n" ? "\\a " : `\\${character}`))}"`;

/**
 * Each address a stylesheet names, handed to `rewrite` with whether @import names it; what comes back takes its place,
 * null leaving it as it was. Strings anywhere else are text, never addresses.
 */
function rewriteCSS(css: string, rewrite: (raw: string, imported: boolean) => string | null): string {
  return css.replace(CSS_REFERENCE, (match: string, at?: string, dq?: string, sq?: string, bare?: string, ds?: string, ss?: string) => {
    if (match.startsWith("/*")) return match;
    const string = ds ?? ss;
    if (string !== undefined && !at) return match;
    const raw = unescapeCSS(dq ?? sq ?? bare ?? string ?? "");
    const replaced = raw ? rewrite(raw, Boolean(at)) : null;
    if (replaced === null) return match;
    return string === undefined ? `${at ?? ""}url(${quoteCSS(replaced)})` : `${at}${quoteCSS(replaced)}`;
  });
}

/** What a url() most likely names, by its extension, since only fonts and pictures are what stylesheets load. */
const kindByName = (raw: string): ResourceKind => (/\.(woff2?|ttf|otf|eot)(?:[?#]|$)/i.test(raw) ? "font" : "image");

/** A srcset's candidates, each an address and what describes it, read as the HTML parser reads them. */
function parseSrcset(value: string): { url: string; descriptor: string }[] {
  const candidates: { url: string; descriptor: string }[] = [];
  let at = 0;
  while (at < value.length) {
    while (at < value.length && /[\s,]/.test(value[at])) at++;
    if (at >= value.length) break;
    let end = at;
    while (end < value.length && !/\s/.test(value[end])) end++;
    let url = value.slice(at, end);
    at = end;
    let descriptor = "";
    if (url.endsWith(",")) {
      // WHY: a loop, not /,+$/, which reads a long run of commas inside the address once for each comma.
      let cut = url.length;
      while (cut > 0 && url[cut - 1] === ",") cut--;
      url = url.slice(0, cut);
    }
    else {
      let depth = 0;
      const start = at;
      for (; at < value.length; at++) {
        const character = value[at];
        if (character === "(") depth++;
        else if (character === ")") depth = Math.max(0, depth - 1);
        else if (character === "," && depth === 0) break;
      }
      descriptor = value.slice(start, at).trim();
      at++;
    }
    if (url) candidates.push({ url, descriptor });
  }
  return candidates;
}

const joinSrcset = (candidates: { url: string; descriptor: string }[]) =>
  candidates.map(({ url, descriptor }) => (descriptor ? `${url} ${descriptor}` : url)).join(", ");

type Element = HTMLRewriterTypes.Element;

/** What a <link> loads, by its rel and, for a preload, what it preloads. */
function linkKind(element: Element): Reference {
  const rel = ` ${(element.getAttribute("rel") ?? "").toLowerCase().trim().split(/\s+/).join(" ")} `;
  if (rel.includes(" stylesheet ")) return "stylesheet";
  if (/ (icon|apple-touch-icon|apple-touch-icon-precomposed|mask-icon) /.test(rel)) return "icon";
  if (rel.includes(" modulepreload ")) return "script";
  if (!rel.includes(" preload ")) return "link";
  const as = (element.getAttribute("as") ?? "").toLowerCase();
  return as === "style" ? "stylesheet" : as === "script" ? "script" : as === "font" ? "font" : as === "image" ? "image" : "link";
}

/** Each attribute that names another file or page, on the elements that carry it. */
const ATTRIBUTES: { selector: string; attribute: string; kind: (element: Element) => Reference; srcset?: true }[] = [
  { selector: "link[href]", attribute: "href", kind: linkKind },
  { selector: "script[src]", attribute: "src", kind: () => "script" },
  { selector: "img[src]", attribute: "src", kind: () => "image" },
  { selector: "img[srcset]", attribute: "srcset", kind: () => "image", srcset: true },
  // WHY: lazy loaders copy these into src and srcset as they are, so they get the copies' paths too.
  { selector: "img[data-src]", attribute: "data-src", kind: () => "image" },
  { selector: "img[data-srcset]", attribute: "data-srcset", kind: () => "image", srcset: true },
  { selector: "source[srcset]", attribute: "srcset", kind: () => "image", srcset: true },
  { selector: "source[data-srcset]", attribute: "data-srcset", kind: () => "image", srcset: true },
  { selector: "source[src]", attribute: "src", kind: () => "media" },
  { selector: "video[poster]", attribute: "poster", kind: () => "image" },
  { selector: "video[src]", attribute: "src", kind: () => "media" },
  { selector: "audio[src]", attribute: "src", kind: () => "media" },
  { selector: "track[src]", attribute: "src", kind: () => "media" },
  { selector: "input[src]", attribute: "src", kind: () => "image" },
  { selector: "iframe[src]", attribute: "src", kind: () => "frame" },
  { selector: "frame[src]", attribute: "src", kind: () => "frame" },
  { selector: "embed[src]", attribute: "src", kind: () => "frame" },
  { selector: "object[data]", attribute: "data", kind: () => "frame" },
  { selector: "image", attribute: "href", kind: () => "image" },
  { selector: "image", attribute: "xlink:href", kind: () => "image" },
  { selector: "use", attribute: "href", kind: () => "image" },
  { selector: "use", attribute: "xlink:href", kind: () => "image" },
  { selector: "a[href]", attribute: "href", kind: () => "link" },
  { selector: "area[href]", attribute: "href", kind: () => "link" },
  { selector: "form[action]", attribute: "action", kind: () => "link" }
];

/** What a page names, as pass one of the HTML reads it. */
type Collected = { references: { raw: string; kind: Reference }[]; css: string[]; base: string | null; title: string | null };

/** Every reference of `html`, its inline CSS, its <base> and its <title>, each as the browser would read it. */
async function collect(html: string): Promise<Collected> {
  const found: Collected = { references: [], css: [], base: null, title: null };
  let title = "";
  let style = "";
  let rewriter = new HTMLRewriter()
    .on("base[href]", {
      element(element) {
        found.base ??= decodeReferences(element.getAttribute("href") ?? "");
      }
    })
    .on("title", {
      text(chunk) {
        if (found.title !== null) return;
        title += chunk.text;
        if (chunk.lastInTextNode) found.title = decodeReferences(title);
      }
    })
    .on("[style]", {
      element(element) {
        found.css.push(decodeReferences(element.getAttribute("style") ?? ""));
      }
    })
    .on("style", {
      text(chunk) {
        style += chunk.text;
        if (!chunk.lastInTextNode) return;
        found.css.push(style);
        style = "";
      }
    });
  for (const slot of ATTRIBUTES) {
    rewriter = rewriter.on(slot.selector, {
      element(element) {
        const value = element.getAttribute(slot.attribute);
        if (value === null) return;
        const kind = slot.kind(element);
        const decoded = decodeReferences(value);
        for (const raw of slot.srcset ? parseSrcset(decoded).map((candidate) => candidate.url) : [decoded]) found.references.push({ raw, kind });
      }
    });
  }
  await rewriter.transform(new Response(html)).arrayBuffer();
  return found;
}

/** `html` with each reference `place` answers for in its place, inline CSS through `css`, and <base> without its address. */
async function rewriteHTML(html: string, place: (raw: string, kind: Reference) => string | null, css: (text: string) => string): Promise<string> {
  let style = "";
  let rewriter = new HTMLRewriter()
    // WHY: every reference is now a copy's path or a whole address, and a base would send the copies' paths elsewhere;
    // a target it sets for links still applies.
    .on("base", {
      element(element) {
        if (element.getAttribute("target") === null) element.remove();
        else element.removeAttribute("href");
      }
    })
    .on("[style]", {
      element(element) {
        const before = decodeReferences(element.getAttribute("style") ?? "");
        const after = css(before);
        if (after !== before) element.setAttribute("style", attributeValue(after));
      }
    })
    .on("style", {
      text(chunk) {
        style += chunk.text;
        if (!chunk.lastInTextNode) {
          chunk.remove();
          return;
        }
        // WHY: raw text, as a style element holds it; what was replaced is a path or an address, which holds no "</".
        chunk.replace(css(style), { html: true });
        style = "";
      }
    });
  for (const slot of ATTRIBUTES) {
    rewriter = rewriter.on(slot.selector, {
      element(element) {
        const value = element.getAttribute(slot.attribute);
        if (value === null) return;
        const kind = slot.kind(element);
        const decoded = decodeReferences(value);
        const placed = slot.srcset
          ? joinSrcset(parseSrcset(decoded).map((candidate) => ({ ...candidate, url: place(candidate.url, kind) ?? candidate.url })))
          : (place(decoded, kind) ?? decoded);
        if (placed === decoded) return;
        element.setAttribute(slot.attribute, attributeValue(placed));
        // WHY: a copy is part of the version now, and a stylesheet's bytes changed with its references; a file still
        // loaded from its address, such as a CDN's, keeps the check on what that address serves.
        if (kind !== "link" && !/^[a-z][a-z\d+.-]*:/i.test(placed)) element.removeAttribute("integrity");
      }
    });
  }
  return rewriter.transform(new Response(html)).text();
}

/** The origins pages load each kind from without a copy, as the content host's Content-Security-Policy allows. */
const LOADS_FROM: Partial<Record<ResourceKind, string[]>> = {
  script: CDN_ORIGINS,
  stylesheet: [...CDN_ORIGINS, FONT_ORIGINS[0]],
  font: [...CDN_ORIGINS, FONT_ORIGINS[1]]
};

/** Why a reference keeps its address without being fetched; null for one the import fetches. */
function keptReason(url: URL, kind: ResourceKind): string | null {
  if (url.protocol !== "https:") return "an import fetches only https addresses";
  if (kind === "media") return "an import brings in no audio or video";
  if (kind === "frame") return "an import brings in no embedded pages";
  if (LOADS_FROM[kind]?.includes(url.origin)) return `the content host lets pages load it from ${url.origin}`;
  return null;
}

/** A reference's address: null for one that names no other file, such as data:, a fragment of the same file, or text that is no URL. */
function addressOf(raw: string, base: URL): URL | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  try {
    const url = new URL(trimmed, base);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

const withoutFragment = (url: URL) => {
  const bare = new URL(url);
  bare.hash = "";
  return bare;
};

/** A file a page needs, from when the page names it to whether it was kept. */
type Asset = { url: URL; kind: ResourceKind; name?: string; bytes?: Uint8Array<ArrayBuffer>; css?: string; base?: URL };

const PRIORITY: Record<ResourceKind, number> = { stylesheet: 0, font: 1, image: 2, script: 3, icon: 4, media: 5, frame: 5 };
const STEMS: Record<ResourceKind, string> = { stylesheet: "style", script: "script", image: "image", font: "font", icon: "icon", media: "media", frame: "frame" };

function decodedName(url: URL): string {
  const last = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** A file name the store takes: letters, digits and . _ - @ + ~ only, and never a dot or a dash at either end. */
const safeStem = (text: string) =>
  text
    .replace(/[^\w.@+~-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 60)
    .replace(/[.-]+$/, "");

/** The files one page needs, fetched under the import's limits, and what each reference becomes. */
class Assets {
  private readonly byURL = new Map<string, Asset>();
  private queued: Asset[] = [];
  private readonly names = new Set<string>();
  readonly notImported: NotImported[] = [];
  private kept = 0;

  constructor(
    private readonly fetcher: Fetcher,
    private readonly maxFiles: number
  ) {}

  /** Notes a reference of the page or of a stylesheet, deciding before anything is fetched whether it stays where it is. */
  want(raw: string, base: URL, kind: Reference): void {
    if (kind === "link") return;
    const address = addressOf(raw, base);
    if (!address) return;
    const url = withoutFragment(address);
    if (this.byURL.has(url.href)) return;
    const asset: Asset = { url, kind };
    this.byURL.set(url.href, asset);
    const reason = keptReason(url, kind);
    if (reason) this.leave(asset, reason);
    else this.queued.push(asset);
  }

  private leave(asset: Asset, reason: string): void {
    this.notImported.push({ url: asset.url.href, kind: asset.kind, reason });
  }

  /** Stylesheets first, and what they import, so the fonts and pictures they need come before the page's own files. */
  async fetchAll(): Promise<void> {
    for (;;) {
      const sheets = this.queued.filter((asset) => asset.kind === "stylesheet");
      if (sheets.length === 0) break;
      this.queued = this.queued.filter((asset) => asset.kind !== "stylesheet");
      await this.fetchEach(sheets);
    }
    const rest = this.queued.sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind]);
    this.queued = [];
    await this.fetchEach(rest);
  }

  private async fetchEach(assets: Asset[]): Promise<void> {
    const waiting = [...assets];
    await Promise.all(
      Array.from({ length: Math.min(PARALLEL_FETCHES, waiting.length) }, async () => {
        for (let asset = waiting.shift(); asset; asset = waiting.shift()) await this.fetchOne(asset);
      })
    );
  }

  private fullReason(): string {
    const most = this.maxFiles + 1;
    return `an artifact holds at most ${most} file${most === 1 ? "" : "s"}`;
  }

  private async fetchOne(asset: Asset): Promise<void> {
    if (this.kept >= this.maxFiles) return this.leave(asset, this.fullReason());
    let fetched: Fetched;
    try {
      fetched = await this.fetcher.get(asset.url, asset.kind === "stylesheet" ? "text/css,*/*;q=0.1" : "*/*");
    } catch (error) {
      if (error instanceof Unfetched) return this.leave(asset, error.message);
      throw error;
    }
    const keeps = KEEPS[asset.kind as keyof typeof KEEPS];
    const extension = keeps ? extensionOf(fetched.type, fetched.url, keeps) : null;
    if (!extension || this.kept >= this.maxFiles) {
      this.fetcher.release(fetched.bytes);
      return this.leave(asset, extension ? this.fullReason() : `it is ${mediaType(fetched.type) || "of no stated type"}, not ${A_KIND[asset.kind]}`);
    }
    this.kept++;
    asset.name = this.nameFor(asset, extension);
    asset.base = fetched.url;
    if (extension !== "css") {
      asset.bytes = fetched.bytes;
      return;
    }
    asset.css = decodeText(fetched.bytes, fetched.type, CSS_CHARSET);
    rewriteCSS(asset.css, (raw, imported) => {
      this.want(raw, fetched.url, imported ? "stylesheet" : kindByName(raw));
      return null;
    });
  }

  private nameFor(asset: Asset, extension: string): string {
    const stem = safeStem(decodedName(asset.url).replace(/\.[^.]*$/, "")) || STEMS[asset.kind];
    let name = `${stem}.${extension}`;
    for (let number = 2; this.names.has(name.toLowerCase()); number++) name = `${stem}-${number}.${extension}`;
    this.names.add(name.toLowerCase());
    return name;
  }

  /**
   * What a reference becomes, written in a file `base` stands for: a kept copy's path, from the page or from a
   * stylesheet beside the copies, or else its whole address, so it reaches what it named wherever the file is served.
   */
  place(raw: string, base: URL, kind: Reference, beside: boolean, page?: URL): string | null {
    const address = addressOf(raw, base);
    if (!address) return null;
    const fragment = address.hash;
    const url = withoutFragment(address);
    if (kind === "link") return page && fragment && url.href === page.href ? fragment : address.href;
    const name = this.byURL.get(url.href)?.name;
    return name ? `${beside ? "" : "assets/"}${name}${fragment}` : address.href;
  }

  /** The kept copies as files, each stylesheet with its own references pointed at the copies beside it. */
  files(): UploadFile[] {
    return [...this.byURL.values()].flatMap((asset): UploadFile[] => {
      if (!asset.name || !asset.base) return [];
      const path = `assets/${asset.name}`;
      if (asset.css === undefined) return [{ path, bytes: asset.bytes as Uint8Array<ArrayBuffer> }];
      const base = asset.base;
      return [{ path, content: rewriteCSS(asset.css, (raw, imported) => this.place(raw, base, imported ? "stylesheet" : kindByName(raw), true)) }];
    });
  }
}

/** An HTML page with the files it needs: its stylesheets, scripts, pictures, fonts and icons, under the import's limits. */
async function importPage(fetcher: Fetcher, page: Fetched, maxFiles: number): Promise<{ files: UploadFile[]; notImported: NotImported[]; title: string | null }> {
  const html = decodeText(page.bytes, page.type, HTML_CHARSET);
  const found = await collect(html);
  const declaredBase = found.base === null ? null : addressOf(found.base, page.url);
  const base = declaredBase ?? page.url;
  const assets = new Assets(fetcher, maxFiles - 1);
  for (const reference of found.references) assets.want(reference.raw, base, reference.kind);
  for (const css of found.css) {
    rewriteCSS(css, (raw, imported) => {
      assets.want(raw, base, imported ? "stylesheet" : kindByName(raw));
      return null;
    });
  }
  await assets.fetchAll();
  const inline = (css: string) => rewriteCSS(css, (raw, imported) => assets.place(raw, base, imported ? "stylesheet" : kindByName(raw), false));
  const rewritten = await rewriteHTML(html, (raw, kind) => assets.place(raw, base, kind, false, page.url), inline);
  return { files: [{ path: ENTRY_FILE, content: rewritten }, ...assets.files()], notImported: assets.notImported, title: found.title };
}

const PAGE_HEAD = '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">';
const IMAGE_STYLE = "html,body{margin:0;height:100%;background:#f4f5f7}body{display:flex;align-items:center;justify-content:center}img{max-width:100%;max-height:100vh;object-fit:contain}";
const PDF_STYLE =
  "body{margin:0;background:#e9ebef;color:#2b3346;font:14px/1.5 system-ui,sans-serif}header{position:sticky;top:0;display:flex;gap:16px;align-items:center;justify-content:space-between;padding:10px 16px;background:#fff;border-bottom:1px solid #d9dde4}main{display:flex;flex-direction:column;align-items:center;gap:16px;padding:16px}canvas{max-width:100%;height:auto;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.2)}";
/** PDF.js, as jsDelivr serves an exact version, which it keeps unchanged: browsers show no PDF inside a sandboxed frame themselves. */
const PDFJS = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build";

function imagePage(name: string, title: string): string {
  return `<!doctype html>\n<html><head>${PAGE_HEAD}<title>${escapeHTML(title)}</title><style>${IMAGE_STYLE}</style></head>\n<body><img src="${escapeHTML(name)}" alt="${escapeHTML(title)}"></body></html>\n`;
}

/** A PDF drawn page by page with PDF.js, with a download link that works without it. */
function pdfPage(name: string, title: string): string {
  // WHY: the name is a stored path, of letters, digits and . _ - @ + ~ alone, so it is safe in the script as JSON.
  return `<!doctype html>
<html><head>${PAGE_HEAD}<title>${escapeHTML(title)}</title><style>${PDF_STYLE}</style></head>
<body><header><span>${escapeHTML(name)}</span><a href="${escapeHTML(name)}" download>Download</a></header><main id="pages"></main>
<script type="module">
const pages = document.getElementById("pages");
try {
  const pdfjs = await import("${PDFJS}/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = "${PDFJS}/pdf.worker.min.mjs";
  const pdf = await pdfjs.getDocument(${JSON.stringify(name)}).promise;
  for (let number = 1; number <= pdf.numPages; number++) {
    const page = await pdf.getPage(number);
    const viewport = page.getViewport({ scale: 2 });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    canvas.style.width = viewport.width / 2 + "px";
    pages.append(canvas);
    await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
  }
} catch {
  pages.textContent = "This PDF cannot be shown here; download it instead.";
}
</script></body></html>
`;
}

/** A PDF, a picture or a text file, saved as it came beside the index.html that shows it. */
function importFile(page: Fetched, single: Single, title: string): UploadFile[] {
  const stem = safeStem(decodedName(page.url).replace(/\.[^.]*$/, "")) || (single.kind === "pdf" ? "document" : single.kind === "image" ? "image" : "file");
  const name = `${stem}.${single.extension}`;
  if (single.kind === "pdf") return [{ path: name, bytes: page.bytes }, { path: ENTRY_FILE, content: pdfPage(name, title) }];
  if (single.kind === "image") return [{ path: name, bytes: page.bytes }, { path: ENTRY_FILE, content: imagePage(name, title) }];
  // WHY: the content host serves text as UTF-8, so text in another encoding is saved as UTF-8.
  const text = decodeText(page.bytes, page.type);
  return [{ path: name, content: text }, { path: ENTRY_FILE, content: textPage(text) }];
}

/** A new artifact's title when none is given: the page's <title>, else its address without the scheme. */
function titleOf(found: string | null, url: URL): string {
  const title = found?.replace(/\s+/g, " ").trim();
  if (title) return title.slice(0, MAX_TITLE);
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // The path as it is written, then.
  }
  return `${url.host}${path.replace(/\/+$/, "")}`.slice(0, MAX_TITLE);
}

/** The address asked for, as provenance keeps it, and as it is fetched: without its fragment, which no server sees. */
function parseImportURL(value: string): { source: string; url: URL } {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw badRequest("url must be an https address");
  }
  if (url.protocol !== "https:") throw badRequest("url must be an https address; an import never fetches http");
  if (url.href.length > MAX_IMPORT_URL) throw badRequest(`url must be at most ${MAX_IMPORT_URL} characters`);
  if (url.username || url.password) throw badRequest("url must not hold a user name or password");
  return { source: url.href, url: withoutFragment(url) };
}

const byteLength = (file: UploadFile) => ("bytes" in file ? file.bytes.byteLength : new TextEncoder().encode(file.content).byteLength);

/**
 * Publishes a copy of the page at a public https address, or with `artifactID` publishes it as that artifact's next
 * version: an HTML page with the files it needs, or a PDF, a picture or a text file beside a page that shows it. Who may
 * publish there is decided before anything is fetched; the caller is the publisher, as for any publish.
 */
export async function importURL(config: Config, caller: Caller, input: ImportInput): Promise<ImportResult> {
  const { source, url } = parseImportURL(input.url);
  const declared = parseProvenance({ ...input.provenance, source_url: source }) ?? {};
  await assertMayPublish(config, caller, input);
  // WHY: a key's call counted against its write limit before it ran; a person in the browser has no key, so their own id counts.
  if (!caller.key && !(await config.rateLimits.key_writes.limit(caller.principal.id))) {
    throw tooManyRequests("Too many publishes and other changes this minute; wait a minute and try again");
  }
  const fetcher = new Fetcher(config.network, config.limits.bytes, Date.now() + IMPORT_MS);
  const fetchedAt = new Date().toISOString();
  let page: Fetched;
  try {
    page = await fetcher.get(url, PAGE_ACCEPT);
  } catch (error) {
    if (!(error instanceof Unfetched)) throw error;
    const message = `Could not import ${source}: ${error.message}`;
    throw error.large ? tooLarge(message) : badRequest(message);
  }
  const kind = pageKind(page);
  if (!kind) {
    throw badRequest(
      `Could not import ${source}: it is ${mediaType(page.type) || "of no stated type"}, and an import takes an HTML page, a PDF, an image, or a Markdown, CSV, JSON or text file`
    );
  }
  const built = kind === "html" ? await importPage(fetcher, page, config.limits.files) : null;
  const title = input.title ?? (input.artifactID ? undefined : titleOf(built?.title ?? null, page.url));
  const files = built?.files ?? importFile(page, kind as Single, input.title ?? titleOf(null, page.url));
  const notImported = built?.notImported ?? [];
  const published = await publishArtifact(config, caller, {
    artifactID: input.artifactID,
    title,
    description: input.description,
    visibility: input.visibility,
    message: input.message,
    expectedVersion: input.expectedVersion,
    projectID: input.projectID,
    provenance: { ...declared, fetched_url: page.url.href, fetched_at: fetchedAt },
    files,
    // WHY: hosts alone, as a webhook's events name its endpoint: an address may carry a token of its own.
    event: { action: IMPORT_EVENT, detail: { host: url.host, fetched_host: page.url.host, files: files.length, not_imported: notImported.length } }
  });
  return {
    ...published,
    import: {
      source_url: source,
      fetched_url: page.url.href,
      fetched_at: fetchedAt,
      content_type: mediaType(page.type),
      files: files.length,
      bytes: files.reduce((sum, file) => sum + byteLength(file), 0),
      requests: fetcher.requests,
      not_imported: notImported.slice(0, MAX_LISTED),
      not_imported_total: notImported.length
    }
  };
}
