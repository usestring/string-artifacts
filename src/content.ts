import { refuse } from "./access";
import { MAX_INJECTED_BYTES, optsOutOfTracking, readBeacon, recordBeacon, withBeacon } from "./analytics";
import { artifactVersion, authorizeView, ENTRY_FILE, isEntryPage, isHTMLPage, readView, recordRead, type FileEntry } from "./artifacts";
import { actsForItself, buildCaller, forRequest, viewTokenCaller, type Caller } from "./auth";
import { cacheError, manifestKey, MAX_CACHED_FILE_BYTES, type Manifest } from "./cache";
import type { ExecutionContext } from "./cloudflare.types";
import type { Config } from "./config";
import { hmacSign, hmacVerify, readToken, signToken } from "./crypto_helpers";
import { isDataPath, servedDataFile } from "./data_files";
import { forbidden, HTTPError } from "./errors";
import { escapeHTML, plain } from "./html";
import { getPrincipal } from "./identity";
import { LINK_ID } from "./links";
import { handleExportDownload } from "./org_export";
import { errorReporter, pageErrorsEnabled, readPageError, recordPageError } from "./page_errors";
import { previewUpload } from "./review_requests";
import { savedState, storageSnapshot, type StorageSnapshot } from "./state";
import STORAGE_SCRIPT from "./storage_script";
import { unclaimedFile } from "./unclaimed";

const VIEW_TOKEN_SECONDS = 24 * 3600;
/** A tool's token sits in a conversation, so it lasts an hour where the viewer page's lasts a day. */
const KEY_VIEW_TOKEN_SECONDS = 3600;
const ANONYMOUS = "anon";

/** Where an artifact's page may load scripts and fetch data from besides the content origin. */
export const CDN_ORIGINS = ["https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net"];
const CDNS = CDN_ORIGINS.join(" ");
const FONT_STYLES = "https://fonts.googleapis.com";
const FONT_FILES = "https://fonts.gstatic.com";
export const FONT_ORIGINS = [FONT_STYLES, FONT_FILES];

/** Who may frame the content host: the app, and the chat hosts UI_FRAME_ANCESTORS names. */
export function frameAncestors(config: Config): string[] {
  return [config.appOrigin, ...config.uiFrameAncestors];
}

/**
 * Artifact HTML is untrusted. `sandbox` without allow-same-origin gives it an opaque origin, so its
 * scripts cannot read cookies or storage, and requests it makes are cross-site to every host, the
 * app's included, which keeps SameSite session cookies off them.
 */
function contentSecurityPolicy(config: Config, ancestors: string[]): string {
  const self = config.contentOrigin;
  return [
    "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads",
    `default-src ${self} data: blob: ${CDNS}`,
    `script-src ${self} 'unsafe-inline' 'unsafe-eval' blob: ${CDNS}`,
    `style-src ${self} 'unsafe-inline' ${CDNS} ${FONT_STYLES}`,
    `font-src ${self} data: ${CDNS} ${FONT_FILES}`,
    `img-src ${self} data: blob: https:`,
    `media-src ${self} data: blob:`,
    `connect-src ${self} ${CDNS}`,
    `frame-ancestors ${ancestors.join(" ")}`,
    "form-action 'none'",
    `base-uri ${self}`
  ].join("; ");
}

/**
 * What a view token may also grant, each a first-party script in public/ that the content host adds to the end of the
 * entry page: `annotate` anchors comments, for a viewer the viewer page found may comment, and `edit` makes its text
 * editable, for a viewer the viewer page found may edit who opened edit mode; `state` reaches saved data for a signed-in
 * viewer of a page whose saved state is on. A token writes their letters in this order.
 * viewID is the views row the page's beacon adds to; null for a view nothing recorded, and in tokens minted before views were.
 * `linkID` is the share link whose page minted it for whoever holds that link, in place of a viewer.
 * `keyID` is the API key an MCP call minted the token for, which reads as that key while it is live, and never annotates, edits, saves state or records a view.
 * `download` marks a key's download link, which serves the version's files alone, as the manifest it came with lists
 * them, never a data file in place of one.
 * `embed` is an anonymous embed's, which the sites allowed to embed the artifact may frame, minted through the share
 * link `embed.linkID` or, when that is null, by the artifact's id; it never grants a flag or records a view either.
 * `render` is the thumbnail renderer's, as the artifact's owner reads it: for minutes, with none of the scripts but storage, and
 * framed only by the content host's own /shot/ page.
 */
const FLAGS = [
  { grant: "annotate", letter: "a", script: "/__annotate.js" },
  { grant: "edit", letter: "e", script: "/__edit.js" },
  { grant: "state", letter: "s", script: "/__state.js" }
] as const;
type Flag = (typeof FLAGS)[number]["grant"];

type ViewGrant = {
  artifactID: string;
  version: number;
  viewerID: string | null;
  viewID?: string | null;
  linkID?: string;
  keyID?: string;
  download?: boolean;
  embed?: { linkID: string | null };
  render?: boolean;
} & Partial<Record<Flag, boolean>>;

const flagsOf = (grant: Partial<Record<Flag, boolean>>) => FLAGS.filter((flag) => grant[flag.grant]);

/** What a view token holds for an embed by the artifact's id: a word, which no run of flag letters spells. */
const EMBED_BY_ID = "embed";
/** What a download link's token holds after its key's id. */
const DOWNLOAD = "d";
/** What a view token holds for the thumbnail renderer. */
const RENDER = "r";
/** Long enough for a render job's run to picture the page, and no longer. */
const RENDER_TOKEN_SECONDS = 600;

/** What randomID("vw") makes, which a token's last optional segment holds. */
const VIEW_ID = /^vw_[\w-]{22}$/;
const KEY_ID = /^key_[\w-]+$/;

/** When a token minted at `now` stops reading, in seconds. */
const expiresAt = (grant: ViewGrant, now: number) =>
  Math.floor(now / 1000) + (grant.keyID ? KEY_VIEW_TOKEN_SECONDS : grant.render ? RENDER_TOKEN_SECONDS : VIEW_TOKEN_SECONDS);

/**
 * The token lives in the URL path, so relative links inside an artifact keep it and no cookie is
 * needed on the content host. It only reads one version, and access is checked again on every request.
 * Optional segments follow the expiry: the flags (`a` for comments, `e` for point edits, `s` for saved state), then a
 * recorded view's id; a key's token has the key's id, then `d` for a download link, an embed's its link's id or `embed`, and the renderer's `r`. Tokens are read
 * segment by segment, so ones minted without either stay valid until they expire.
 */
export async function mintViewToken(config: Config, grant: ViewGrant, now = Date.now()): Promise<string> {
  const expires = expiresAt(grant, now);
  const letters = flagsOf(grant).map((flag) => flag.letter).join("");
  const optional = grant.keyID
    ? [grant.keyID, ...(grant.download ? [DOWNLOAD] : [])]
    : grant.embed
      ? [grant.embed.linkID ?? EMBED_BY_ID]
      : grant.render
        ? [RENDER]
        : [...(letters ? [letters] : []), ...(grant.viewID ? [grant.viewID] : [])];
  const payload = [grant.artifactID, grant.version, grant.linkID ?? grant.viewerID ?? ANONYMOUS, expires, ...optional].join(".");
  return `${payload}.${await hmacSign(config.signingKey, `view:${payload}`)}`;
}

async function getViewGrant(config: Config, token: string): Promise<ViewGrant | null> {
  const parts = token.split(".");
  const [artifactID, version, viewer, expires] = parts;
  const optional = parts.slice(4, -1);
  const letters = FLAGS.filter((flag) => optional[0]?.includes(flag.letter)).map((flag) => flag.letter).join("");
  const flags = optional[0] === letters ? letters : "";
  const download = optional.length === 2 && KEY_ID.test(optional[0]) && optional[1] === DOWNLOAD;
  const keyID = (optional.length === 1 || download) && KEY_ID.test(optional[0]) ? optional[0] : undefined;
  const embed = optional.length === 1 && (optional[0] === EMBED_BY_ID || LINK_ID.test(optional[0])) ? { linkID: optional[0] === EMBED_BY_ID ? null : optional[0] } : undefined;
  const render = optional.length === 1 && optional[0] === RENDER;
  const last = optional.at(-1);
  const viewID = last !== undefined && VIEW_ID.test(last) ? last : null;
  const expected = Number(flags !== "") + Number(viewID !== null) + Number(keyID !== undefined || embed !== undefined || render) + Number(download);
  if (parts.length < 5 || optional.length !== expected) return null;
  const signature = parts[parts.length - 1];
  if (!(await hmacVerify(config.signingKey, `view:${parts.slice(0, -1).join(".")}`, signature))) return null;
  if (Number(expires) * 1000 < Date.now()) return null;
  if ((embed && viewer !== ANONYMOUS) || (render && (viewer === ANONYMOUS || LINK_ID.test(viewer)))) return null;
  const granted: Partial<Record<Flag, boolean>> = {};
  for (const flag of FLAGS.filter((flag) => flags.includes(flag.letter))) granted[flag.grant] = true;
  const identity = LINK_ID.test(viewer) ? { viewerID: null, linkID: viewer } : { viewerID: viewer === ANONYMOUS ? null : viewer };
  return { artifactID, version: Number(version), ...identity, ...granted, viewID, keyID, download, embed, render };
}

/** The page the thumbnail renderer opens for one version, read as its owner reads it while they still may. */
export async function renderURL(config: Config, artifactID: string, version: number, ownerID: string): Promise<string> {
  return `${config.contentOrigin}/shot/${await mintViewToken(config, { artifactID, version, viewerID: ownerID, render: true })}`;
}

/** A link that shows one version inline in a host that renders MCP Apps, and when it stops working. */
export type KeyView = { url: string; expiresAt: string };

/**
 * The content-origin link to `path` of one version that reads as the key `keyID` of `principalID`: revoking the key
 * or narrowing what it reaches stops it on the next request.
 */
async function keyLink(config: Config, keyID: string, principalID: string, artifactID: string, version: number, path: string, now: number, download = false): Promise<KeyView> {
  const grant = { artifactID, version, viewerID: principalID, keyID, download };
  return { url: contentURL(config, await mintViewToken(config, grant, now), path), expiresAt: new Date(expiresAt(grant, now) * 1000).toISOString() };
}

/**
 * The link an MCP Apps host shows a version through, for an MCP call whose key acts as its own holder; null for any
 * other call.
 */
export async function keyView(config: Config, caller: Caller, artifactID: string, version: number, now = Date.now()): Promise<KeyView | null> {
  return caller.surface === "mcp" && caller.key && actsForItself(caller) ? keyLink(config, caller.key.id, caller.principal.id, artifactID, version, ENTRY_FILE, now) : null;
}

/**
 * A link that downloads every file of one version, the current one unless `version` says otherwise: each file is the
 * link followed by its path, with the bytes, size and sha256 its manifest lists, never a data file in place of one. It
 * reads as the key that asked for it, so a service acting for someone gets none. With `includeState`, for the
 * artifact's editors, it carries the artifact's shared saved data too, and its data files with their bytes.
 */
export async function downloadLink(config: Config, caller: Caller, artifactID: string, version?: number, includeState = false) {
  const key = caller.key;
  if (!key || !actsForItself(caller)) {
    return refuse(config, caller, "artifact.download", forbidden("A download link reads as the key that asked for it, so a service acting for someone reads files with read_artifact"), {}, artifactID);
  }
  const detail = await artifactVersion(config, caller, artifactID, version);
  const state = includeState ? await savedState(config, caller, detail.artifact.id) : null;
  const link = await keyLink(config, key.id, caller.principal.id, detail.artifact.id, detail.version.version, "", Date.now(), true);
  await recordRead(config, caller, detail.artifact.id, { version: detail.version.version, download: true, ...(state ? { state: true } : {}) });
  return {
    id: detail.artifact.id,
    version: detail.version.version,
    title: detail.artifact.title,
    files: detail.files,
    url: link.url,
    expires_at: link.expiresAt,
    ...(state ? { state } : {})
  };
}

const scriptTag = (config: Config, src: string) => `<script defer src="${src}" data-app="${config.appOrigin}"></script>`;

/**
 * On every HTML page a person's token serves, and every page of a review's or an unclaimed page's preview: a framed
 * page's link that would take the frame off the content host, which the viewer's frame-src and the sandbox both block,
 * opens a new tab instead. A key's files stay as published, and the renderer's page has only its storage script.
 */
export const LINKS_TAG = `<script defer src="/__links.js"></script>`;

export const STATE_SCRIPT = "/__state.js";

export const stateBridgeKey = (config: Config, token: string): Promise<string> => hmacSign(config.signingKey, `state-bridge:${token}`);

export function stateTag(config: Config, key: string): string {
  return `<script defer src="${STATE_SCRIPT}" data-app="${config.appOrigin}" data-key="${key}"></script>`;
}

// WHY: the build ends the script with a newline, which would move each line after a page's opening down one, so its
// errors would name the wrong lines.
const STORAGE = STORAGE_SCRIPT.trimEnd();

/** The storage tag of a page that saves nothing: every page but a signed-in viewer's entry page while saved state is on. */
export const STORAGE_TAG = `<script data-string-artifacts="storage">${STORAGE}</script>`;

/**
 * First in every HTML page the content host serves but a key's: the page's localStorage and sessionStorage, which its
 * opaque origin would refuse. `saving` is the entry page's for a signed-in viewer of a page whose saved state is on:
 * what that viewer's localStorage holds and the bridge key its changes are saved with.
 */
function storageTag(config: Config, saving: { key: string; snapshot: StorageSnapshot } | null = null): string {
  if (!saving) return STORAGE_TAG;
  const { scope, items, writable, cursor } = saving.snapshot;
  const data = `data-app="${escapeHTML(config.appOrigin)}" data-key="${escapeHTML(saving.key)}" data-scope="${scope}" data-snapshot="${escapeHTML(JSON.stringify({ items, writable, cursor }))}"`;
  return `<script data-string-artifacts="storage" ${data}>${STORAGE}</script>`;
}

/** The storage tag of a page a view token serves, and whether it holds saved data, which no cache may keep. */
async function storageFor(config: Config, request: Request, grant: ViewGrant, token: string, entryPage: boolean): Promise<{ tag: string; live: boolean }> {
  // WHY: the viewer saves through their session, which writes, so the snapshot answers whether that session may.
  const caller = entryPage && grant.state && grant.viewerID ? await viewerOf(config, request, grant.viewerID, "write") : null;
  const snapshot = caller && (await storageSnapshot(config, caller, grant.artifactID));
  return snapshot ? { tag: storageTag(config, { key: await stateBridgeKey(config, token), snapshot }), live: true } : { tag: storageTag(config), live: false };
}

const ATTRIBUTES = `(?:[^>"']|"[^"]*"|'[^']*')*`;
const SPACE = "(?:\\s|<!--[\\s\\S]*?-->)*";
/** What opens a page and comes before anything that runs: a byte-order mark, then a doctype, <html> and <head>, each if there. */
const OPENING = new RegExp(`^(?:\\xEF\\xBB\\xBF)?${SPACE}(?:<!doctype${ATTRIBUTES}>)?${SPACE}(?:<html(?:\\s${ATTRIBUTES})?>)?${SPACE}(?:<head(?:\\s${ATTRIBUTES})?>)?`, "i");
/** How far into a page its opening is looked for. */
const OPENING_BYTES = 64 * 1024;

/** How many characters of `text` open its page: a script inserted there runs first, and the doctype still keeps the page out of quirks mode. */
export const openingLength = (text: string): number => OPENING.exec(text.slice(0, OPENING_BYTES))?.[0].length ?? 0;

/** Where a page's opening ends: on which line, after how many characters of it, as a browser counts them. */
function openingPlace(page: Uint8Array): { line: number; column: number } {
  const at = openingLength(new TextDecoder("latin1").decode(page.subarray(0, OPENING_BYTES)));
  // WHY: as the HTML parser reads a page, a carriage return ends a line too, and a byte order mark is no character.
  const lines = new TextDecoder().decode(page.subarray(0, at)).split(/\r\n?|\n/);
  return { line: lines.length, column: lines[lines.length - 1].length };
}

/** The page with `tag` after its opening. */
function withOpeningTag(page: Uint8Array<ArrayBuffer>, tag: Uint8Array): Uint8Array<ArrayBuffer> {
  if (tag.length === 0) return page;
  // WHY: latin1 decodes each byte to one character, so the opening's length in characters is its length in bytes.
  const at = openingLength(new TextDecoder("latin1").decode(page.subarray(0, OPENING_BYTES)));
  const tagged = new Uint8Array(page.length + tag.length);
  tagged.set(page.subarray(0, at));
  tagged.set(tag, at);
  tagged.set(page.subarray(at), at + tag.length);
  return tagged;
}

/**
 * A page's bytes as they stream with `opening` after its opening and `closing` at its end: appended rather than matched to
 * a </body> that may sit in a script.
 */
function withTags(body: ReadableStream<Uint8Array>, opening: Uint8Array, closing: Uint8Array): ReadableStream<Uint8Array> {
  let held: Uint8Array[] | null = opening.length ? [] : null;
  let size = 0;
  const release = (controller: TransformStreamDefaultController<Uint8Array>) => {
    const start = new Uint8Array(size);
    (held ?? []).reduce((offset, chunk) => (start.set(chunk, offset), offset + chunk.length), 0);
    held = null;
    controller.enqueue(withOpeningTag(start, opening));
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (!held) return controller.enqueue(chunk);
        held.push(chunk);
        size += chunk.length;
        if (size >= OPENING_BYTES) release(controller);
      },
      flush(controller) {
        if (held) release(controller);
        if (closing.length) controller.enqueue(closing);
      }
    })
  );
}

export function contentURL(config: Config, token: string, path = ENTRY_FILE): string {
  return `${config.contentOrigin}/t/${token}/${path}`;
}

/**
 * A token for the preview of the files a review request holds, for one viewer who may see the request. Its files
 * are not a version yet, so it names the request, and every request checks again that it is still waiting.
 */
export function mintReviewToken(config: Config, requestID: string, viewerID: string, now = Date.now()): Promise<string> {
  return signToken(config.signingKey, "review", [requestID, viewerID], VIEW_TOKEN_SECONDS, now);
}

export function reviewContentURL(config: Config, token: string, path = ENTRY_FILE): string {
  return `${config.contentOrigin}/r/${token}/${path}`;
}

const NOT_FOUND = () => plain(404, "Not found");
const DELETED = () => plain(410, "Deleted");

/**
 * A GET's bytes: kept ones for a file small enough to keep, or storage's stream, which the response reads as it comes
 * and `ctx` copies into the cache after it. A header-only read lets go of what storage opened.
 */
async function fileBody(
  config: Config,
  ctx: ExecutionContext,
  key: string,
  file: FileEntry,
  head: boolean
): Promise<Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array> | null> {
  const keeps = !head && file.bytes <= MAX_CACHED_FILE_BYTES;
  const kept = keeps ? await config.cache.file(key) : null;
  if (kept) return kept;
  const object = await config.blobs.get(key);
  if (!object) throw new Error(`blob ${key} is in the manifest but not in storage`);
  if (head) {
    // WHY: an S3 store's body is an open connection, which a HEAD that never reads it would keep checked out.
    await object.body.cancel();
    return null;
  }
  if (!keeps) return object.body;
  const [body, copy] = object.body.tee();
  ctx.waitUntil(
    new Response(copy).arrayBuffer().then(
      (bytes) => config.cache.keepFile(key, new Uint8Array(bytes)),
      (error) => cacheError("write", error)
    )
  );
  return body;
}

/** What a view token may read: the version it names, while whoever it was minted for may still open it. */
async function readable(config: Config, request: Request, grant: ViewGrant, known: Manifest | null = null): Promise<(Manifest & { embedSites: string[] }) | Response> {
  try {
    if (grant.keyID) {
      // WHY: a key's token reads as that key, its restrictions and an agent's sponsor included, so authorize() reads
      // its holder's grants in full rather than the ones the view query would read for a person.
      const caller = grant.viewerID ? await viewTokenCaller(config, grant.keyID, grant.viewerID, request) : null;
      if (!caller) return NOT_FOUND();
      return await authorizeView(config, caller, await readView(config, grant.artifactID, grant.version, null, known), grant.version);
    }
    const view = await readView(config, grant.artifactID, grant.version, grant.viewerID, known);
    const { viewer } = view;
    if (grant.viewerID && (!viewer || viewer.disabled_at)) return NOT_FOUND();
    // Tokens are minted for browser sessions, so the organization is the one from the person's last sign-in.
    const caller = viewer && (await forRequest(config, buildCaller(config, viewer, viewer, "read", "browser", viewer.organization_id), request));
    return await authorizeView(config, caller, view, grant.version, { linkID: grant.linkID, embed: grant.embed });
  } catch (error) {
    if (!(error instanceof HTTPError)) throw error;
    if (error.status === 451) return plain(451, error.message);
    return error.status === 410 ? DELETED() : NOT_FOUND();
  }
}

/** The viewer a token names, as their browser session would be, reading only unless `scope` says otherwise; null for one gone or disabled. */
async function viewerOf(config: Config, request: Request, viewerID: string, scope: "read" | "write" = "read"): Promise<Caller | null> {
  const principal = await getPrincipal(config.store, viewerID);
  if (!principal || principal.disabled_at) return null;
  // Tokens are minted for browser sessions, so the organization is the one from the person's last sign-in.
  return forRequest(config, buildCaller(config, principal, principal, scope, "browser", principal.organization_id), request);
}

/** The file a path names, the entry page for a folder; null for one that cannot be. */
function filePath(requested: string): string | null {
  // Paths are restricted to unreserved characters at publish time, so a %-escape here is never a real file.
  if (requested.includes("%")) return null;
  return requested === "" || requested.endsWith("/") ? `${requested}${ENTRY_FILE}` : requested;
}

/**
 * What every file the content host serves carries: the sandbox, and nothing that lets it reach the app but the sites an
 * embed names; the renderer's page alone frames what it pictures. `unclaimed` is a file of an unclaimed page's preview.
 */
function fileHeaders(
  config: Config,
  file: FileEntry,
  length: number,
  view: Pick<ViewGrant, "keyID" | "embed" | "render"> & { embedSites?: string[]; unclaimed?: boolean; live?: boolean } = {}
): Record<string, string> {
  return {
    "content-type": file.content_type,
    "content-length": String(length),
    "content-security-policy": contentSecurityPolicy(config, view.render ? [config.contentOrigin] : [...frameAncestors(config), ...(view.embedSites ?? [])]),
    // WHY: an opaque-origin page loading its own module scripts, fonts or fetch() data makes CORS requests.
    "access-control-allow-origin": "*",
    // WHY: a key's view is revoked with the key, an embed's sites change or stop, a preview ends with its page's claim,
    // the renderer's token lasts minutes, a page holding saved data changes with it and a data file changes without a new
    // version, all of which a cached copy would outlive.
    "cache-control": view.keyID || view.embed || view.unclaimed || view.render || view.live ? "no-store" : "private, max-age=3600",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff"
  };
}

/** A file of a review request's preview, for a viewer who may still see the request while it waits. */
async function reviewFile(config: Config, request: Request, token: string, requested: string): Promise<Response> {
  const [requestID, viewerID] = (await readToken(config.signingKey, "review", token, 2)) ?? [];
  const path = filePath(requested);
  if (!requestID || !viewerID || !path) return NOT_FOUND();
  const caller = await viewerOf(config, request, viewerID);
  const upload = caller && (await previewUpload(config, caller, requestID));
  const file = upload?.files.find((entry) => entry.path === path);
  if (!upload || !file) return NOT_FOUND();
  return storedFile(config, request, upload.prefix, file);
}

/**
 * A file of an unclaimed page, for its preview or claim page's frame, while nobody has claimed or removed it and it has
 * not expired. Never as a page of its own: nobody vouches for it, so it shows only below the preview's Unclaimed bar.
 */
async function unclaimedPreviewFile(config: Config, request: Request, token: string, requested: string): Promise<Response> {
  if (request.headers.get("sec-fetch-dest") === "document") return NOT_FOUND();
  const path = filePath(requested);
  const found = path && (await unclaimedFile(config, token, path));
  if (!found) return NOT_FOUND();
  return storedFile(config, request, found.prefix, found.file, { unclaimed: true });
}

/** A preview's file straight from storage, since files that are not a version yet are never cached. */
async function storedFile(config: Config, request: Request, prefix: string, file: FileEntry, view: { unclaimed?: boolean } = {}): Promise<Response> {
  const object = await config.blobs.get(`${prefix}/${file.path}`);
  if (!object) throw new Error(`blob ${prefix}/${file.path} is in the manifest but not in storage`);
  // WHY: an S3 store's body is an open connection, which a HEAD that never reads it would keep checked out.
  if (request.method === "HEAD") await object.body.cancel();
  const encoder = new TextEncoder();
  const [opening, closing] = isHTMLPage(file) ? [encoder.encode(storageTag(config)), encoder.encode(LINKS_TAG)] : [new Uint8Array(), new Uint8Array()];
  const body = request.method === "HEAD" ? null : opening.length ? withTags(object.body, opening, closing) : object.body;
  return new Response(body, { headers: fileHeaders(config, file, file.bytes + opening.length + closing.length, view) });
}

/**
 * The renderer's page frames the entry page sandboxed to scripts alone: no top-level navigation, popup, form or
 * dialog, and frame-src keeps the frame on the content host, so a page cannot send the browser anywhere else.
 */
const SHOT_POLICY = (config: Config) =>
  `default-src 'none'; style-src 'unsafe-inline'; frame-src ${config.contentOrigin}; frame-ancestors 'none'; form-action 'none'; base-uri 'none'`;

const shotPage = (frame: string) => `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden;background:#fff}iframe{display:block;border:0;width:100%;height:100%}</style></head>
<body><iframe src="${escapeHTML(frame)}" sandbox="allow-scripts"></iframe></body></html>`;

async function handleShot(config: Config, request: Request, token: string): Promise<Response> {
  const grant = await getViewGrant(config, token);
  if (!grant?.render) return NOT_FOUND();
  const detail = await readable(config, request, grant);
  if (detail instanceof Response) return detail;
  return new Response(request.method === "HEAD" ? null : shotPage(contentURL(config, token)), {
    headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": SHOT_POLICY(config), "cache-control": "no-store", "referrer-policy": "no-referrer" }
  });
}

/** A page's beacon: what its visit added since the last one, for the view its token names. */
async function handleBeacon(config: Config, request: Request, token: string): Promise<Response> {
  const grant = await getViewGrant(config, token);
  if (!grant?.viewID) return NOT_FOUND();
  const detail = await readable(config, request, grant);
  if (detail instanceof Response) return detail;
  if (!optsOutOfTracking(request)) {
    try {
      await recordBeacon(config, grant.viewID, grant.artifactID, await readBeacon(request));
    } catch (error) {
      if (error instanceof HTTPError) return plain(error.status, error.message);
      throw error;
    }
  }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

/** What a page's error reporter sends: one error a view saw, recorded for the version its token names. */
async function handlePageError(config: Config, request: Request, token: string): Promise<Response> {
  const grant = await getViewGrant(config, token);
  if (!grant?.viewID || !(await pageErrorsEnabled(config))) return NOT_FOUND();
  const detail = await readable(config, request, grant);
  if (detail instanceof Response) return detail;
  if (!optsOutOfTracking(request)) {
    try {
      const at = new URL(request.url).searchParams.get("at");
      await recordPageError(config, { artifactID: grant.artifactID, version: grant.version, token, at }, await readPageError(request));
    } catch (error) {
      if (error instanceof HTTPError) return plain(error.status, error.message);
      throw error;
    }
  }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

/**
 * The content host serves artifact files, the files of a review request's or an unclaimed page's preview, export
 * downloads, the beacon and error reports artifact pages send, and the page the thumbnail renderer opens, and nothing else: no sign-in,
 * API or MCP routes live here.
 */
export async function handleContent(config: Config, request: Request, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const beacon = url.pathname.match(/^\/__beacon\/([^/]+)$/);
  if (beacon) return request.method === "POST" ? handleBeacon(config, request, beacon[1]) : plain(405, "Method not allowed", { allow: "POST" });
  const reported = url.pathname.match(/^\/__errors\/([^/]+)$/);
  if (reported) return request.method === "POST" ? handlePageError(config, request, reported[1]) : plain(405, "Method not allowed", { allow: "POST" });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return plain(405, "Method not allowed", { allow: "GET, HEAD" });
  }
  const download = url.pathname.match(/^\/x\/([^/]+)\/(.+)$/);
  if (download) return handleExportDownload(config, request, download[1], download[2]);
  const review = url.pathname.match(/^\/r\/([^/]+)\/(.*)$/);
  if (review) return reviewFile(config, request, review[1], review[2]);
  const unclaimed = url.pathname.match(/^\/u\/([^/]+)\/(.*)$/);
  if (unclaimed) return unclaimedPreviewFile(config, request, unclaimed[1], unclaimed[2]);
  const shot = url.pathname.match(/^\/shot\/([^/]+)$/);
  if (shot) return handleShot(config, request, shot[1]);
  const match = url.pathname.match(/^\/t\/([^/]+)\/(.*)$/);
  if (!match) return NOT_FOUND();
  const grant = await getViewGrant(config, match[1]);
  const path = filePath(match[2]);
  if (!grant || !path) return NOT_FOUND();
  const key = manifestKey(grant.artifactID, grant.version);
  const known = await config.cache.manifest(key);
  const detail = await readable(config, request, grant, known);
  if (detail instanceof Response) return detail;
  // WHY: the manifest alone, which never changes; the sites that may frame an embed are read on every request.
  if (!known) ctx.waitUntil(config.cache.keepManifest(key, { files: detail.files, blobPrefix: detail.blobPrefix }));
  const view = { keyID: grant.keyID, embed: grant.embed, render: grant.render, embedSites: detail.embedSites };
  // WHY: a data file takes the place of the version's file at its path, under the same check of the token as every file;
  // a download link keeps to the version's files, which the manifest it came with lists.
  const data = isDataPath(path) && !grant.download ? await servedDataFile(config, grant.artifactID, path) : undefined;
  if (data) {
    if (request.method === "HEAD") await data.object.body.cancel();
    return new Response(request.method === "HEAD" ? null : data.object.body, { headers: fileHeaders(config, data.file, data.file.bytes, { ...view, live: true }) });
  }
  const file = detail.files.find((entry) => entry.path === path);
  if (!file) return NOT_FOUND();
  const entryPage = isEntryPage(file);
  const page = isHTMLPage(file) && !grant.keyID;
  let tags = page && !grant.render ? LINKS_TAG : "";
  if (entryPage) {
    for (const flag of flagsOf(grant)) {
      tags += flag.grant === "state" ? stateTag(config, await stateBridgeKey(config, match[1])) : scriptTag(config, flag.script);
    }
  }
  const storage = page ? await storageFor(config, request, grant, match[1], entryPage) : { tag: "", live: false };
  const encoder = new TextEncoder();
  const [opening, closing] = [encoder.encode(storage.tag), encoder.encode(tags)];
  const injecting = Boolean(grant.viewID && entryPage && file.bytes <= MAX_INJECTED_BYTES && !optsOutOfTracking(request));
  const stored = await fileBody(config, ctx, `${detail.blobPrefix}/${file.path}`, file, request.method === "HEAD" && !injecting);
  let body: ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer> | Blob | null;
  if (injecting && stored !== null) {
    const bytes = stored instanceof Uint8Array ? stored : new Uint8Array(await new Response(stored).arrayBuffer());
    const reporter = (await pageErrorsEnabled(config)) ? errorReporter(config, match[1], bytes, { ...openingPlace(bytes), besides: storage.tag.length }) : "";
    const tagged = withOpeningTag(withBeacon(bytes, `${config.contentOrigin}/__beacon/${match[1]}`, url.host) ?? bytes, encoder.encode(reporter + storage.tag));
    body = new Uint8Array(tagged.length + closing.length);
    body.set(tagged);
    body.set(closing, tagged.length);
  } else if (stored === null || (!opening.length && !closing.length)) {
    body = stored;
  } else {
    body = stored instanceof Uint8Array ? new Blob([withOpeningTag(stored, opening), closing]) : withTags(stored, opening, closing);
  }

  // WHY: where a data file may come to sit, a copy of the version's file kept now would hide it until the copy expired.
  return new Response(request.method === "HEAD" ? null : body, {
    headers: fileHeaders(config, file, body instanceof Uint8Array ? body.length : file.bytes + opening.length + closing.length, { ...view, live: storage.live || data === null })
  });
}
