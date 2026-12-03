import { ENTRY_FILE, type FileEntry } from "./artifacts";

export const MAX_INDEXED_FILE_BYTES = 1024 * 1024;
export const MAX_TEXT_BYTES = 200 * 1024;

/** Pages and Markdown, whose tags are stripped, and plain text and CSV, read as they are. */
const MARKUP = /^text\/(?:html|markdown)\b/;
const PLAIN = /^text\/(?:plain|csv)\b/;

const COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
// WHY: no part of a tag pattern reads past the next "<", so markup that never closes costs one pass, not one per "<".
const SCRIPT_OR_STYLE = /<(script|style)(?=[\s/>])[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const TAG = /<\/?[A-Za-z](?:[^<>"']|"[^"<]*"|'[^'<]*')*>|<[!?][^<>]*>/g;
const ENTITY = /&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([A-Za-z][A-Za-z\d]{1,31}));?/g;
// WHY: icon fonts draw with private-use characters, which mean nothing to a reader, and search marks matches with two of them.
const SPACE = /[\s\u0000-\u001f\u007f-\u009f\ue000-\uf8ff]+/g;

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", shy: "",
  copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–", minus: "−",
  lsquo: "‘", rsquo: "’", sbquo: "‚", ldquo: "“", rdquo: "”", bdquo: "„", laquo: "«", raquo: "»",
  bull: "•", middot: "·", deg: "°", plusmn: "±", times: "×", divide: "÷", micro: "µ", para: "¶", sect: "§",
  euro: "€", pound: "£", yen: "¥", cent: "¢", larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔",
  le: "≤", ge: "≥", ne: "≠", asymp: "≈", infin: "∞", frac12: "½", frac14: "¼", frac34: "¾", sup2: "²", sup3: "³",
  szlig: "ß", aelig: "æ", AElig: "Æ", oslash: "ø", Oslash: "Ø"
};

const ACCENTS: Record<string, string> = { grave: "̀", acute: "́", circ: "̂", tilde: "̃", uml: "̈", ring: "̊", cedil: "̧" };
const ACCENTED = /^([A-Za-z])(grave|acute|circ|tilde|uml|ring|cedil)$/;

function decodeEntity(match: string, decimal: string | undefined, hex: string | undefined, name: string | undefined): string {
  if (name !== undefined) {
    const accented = ACCENTED.exec(name);
    return NAMED[name] ?? (accented ? (accented[1] + ACCENTS[accented[2]]).normalize("NFC") : match);
  }
  const code = decimal !== undefined ? Number(decimal) : parseInt(hex ?? "", 16);
  return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : "\ufffd";
}

/** Whether search reads a file: a page, Markdown, plain text or CSV of up to 1 MB. */
export function isIndexed(file: Pick<FileEntry, "content_type" | "bytes">): boolean {
  return file.bytes <= MAX_INDEXED_FILE_BYTES && (MARKUP.test(file.content_type) || PLAIN.test(file.content_type));
}

const collapsed = (text: string) => text.replace(SPACE, " ").trim();

/** Text read as markup: without its scripts, styles, comments and tags, entities decoded, whitespace collapsed. */
const markupText = (text: string) => collapsed(text.replace(COMMENT, " ").replace(SCRIPT_OR_STYLE, " ").replace(TAG, " ").replace(ENTITY, decodeEntity));

/** What a reader sees of a file: a page or Markdown read as markup, plain text and CSV as they are. */
export function fileText(contentType: string, bytes: Uint8Array): string {
  const text = new TextDecoder().decode(bytes);
  return MARKUP.test(contentType) ? markupText(text) : collapsed(text);
}

/**
 * The text search keeps for a version: its index.html's, then every other file isIndexed takes, by
 * path, up to 200 KB of UTF-8, each text once, so a knowledge entry's source beside the page that
 * shows it counts once. `read` returns a file's bytes, or null for one that is missing.
 */
export async function versionText(files: FileEntry[], read: (path: string) => Promise<Uint8Array | null>): Promise<string> {
  const indexed = files
    .filter(isIndexed)
    .sort((a, b) => Number(b.path === ENTRY_FILE) - Number(a.path === ENTRY_FILE) || (a.path < b.path ? -1 : 1));
  const encoder = new TextEncoder();
  const seen = new Set<string>();
  let text = "";
  let room = MAX_TEXT_BYTES;
  for (const file of indexed) {
    const bytes = await read(file.path);
    const piece = bytes && fileText(file.content_type, bytes);
    if (!piece || seen.has(piece)) continue;
    // WHY: an entry's page shows its source as text, and the source read as Markdown loses what looks like a tag, so a kept text's markup reading is seen too.
    seen.add(piece).add(markupText(piece));
    const next = text ? ` ${piece}` : piece;
    const { read: kept, written } = encoder.encodeInto(next, new Uint8Array(room));
    text += next.slice(0, kept);
    room -= written;
    if (kept < next.length || room === 0) break;
  }
  return text;
}
