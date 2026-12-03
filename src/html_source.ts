import { HIDDEN_TEXT } from "./browser/messages";

/**
 * Character data the parser keeps as one text node: where it sits in the source, and its text with references decoded
 * and line breaks normalized. `exact` is false once it holds a reference this reader does not decode, since its text is
 * then unknown. `leadsPre` marks a run straight after a <pre> or <listing> start tag, where the parser drops a first newline.
 */
export type Run = { start: number; end: number; text: string; exact: boolean; leadsPre: boolean };

export type Markup = { end: number; tag?: { name: string; closing: boolean } };

/** Elements whose content is not in the document as text; template's content is not in it at all. */
export const OPAQUE = new Set(HIDDEN_TEXT.filter((name) => name !== "template"));
const END_TAGS = new Map([...OPAQUE].map((name) => [name, new RegExp(`</${name}[\\t\\n\\f\\r />]`, "gi")]));
/** The parser drops a line break straight after these start tags. */
const DROPS_NEWLINE = new Set(["pre", "listing"]);
const LETTER = /[A-Za-z]/;
export const SPACE = /[\t\n\f\r ]/;
const TAG_NAME = /[A-Za-z][^\t\n\f\r />]*/y;
const COMMENT_END = /--!?>/g;
const SPECIAL = /[<&\r]/g;
const NUMERIC = /&#(?:[xX]([\da-fA-F]+)|(\d+));?/y;
const NAMED = /&([A-Za-z][A-Za-z\d]*)(;?)/y;

// WHY: a reference outside this list leaves its run unknown rather than guessed, so an edit there is refused, never misplaced.
const REFERENCES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", shy: "\u00ad", ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009",
  copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–", minus: "−", lsquo: "‘", rsquo: "’", sbquo: "‚", ldquo: "“",
  rdquo: "”", bdquo: "„", laquo: "«", raquo: "»", bull: "•", middot: "·", deg: "°", times: "×", divide: "÷", plusmn: "±", euro: "€",
  pound: "£", yen: "¥", cent: "¢", sect: "§", para: "¶", larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔", le: "≤", ge: "≥",
  ne: "≠", check: "✓", AMP: "&", LT: "<", GT: ">", QUOT: '"', COPY: "©", REG: "®",
  AElig: "\u00c6", Aacute: "\u00c1", Acirc: "\u00c2", Agrave: "\u00c0", Aring: "\u00c5", Atilde: "\u00c3",
  Auml: "\u00c4", Ccedil: "\u00c7", ETH: "\u00d0", Eacute: "\u00c9", Ecirc: "\u00ca", Egrave: "\u00c8",
  Euml: "\u00cb", Iacute: "\u00cd", Icirc: "\u00ce", Igrave: "\u00cc", Iuml: "\u00cf", Ntilde: "\u00d1",
  Oacute: "\u00d3", Ocirc: "\u00d4", Ograve: "\u00d2", Oslash: "\u00d8", Otilde: "\u00d5", Ouml: "\u00d6",
  THORN: "\u00de", Uacute: "\u00da", Ucirc: "\u00db", Ugrave: "\u00d9", Uuml: "\u00dc", Yacute: "\u00dd",
  aacute: "\u00e1", acirc: "\u00e2", acute: "\u00b4", aelig: "\u00e6", agrave: "\u00e0", aring: "\u00e5",
  atilde: "\u00e3", auml: "\u00e4", brvbar: "\u00a6", ccedil: "\u00e7", cedil: "\u00b8", curren: "\u00a4",
  eacute: "\u00e9", ecirc: "\u00ea", egrave: "\u00e8", eth: "\u00f0", euml: "\u00eb", frac12: "\u00bd",
  frac14: "\u00bc", frac34: "\u00be", iacute: "\u00ed", icirc: "\u00ee", iexcl: "\u00a1", igrave: "\u00ec",
  iquest: "\u00bf", iuml: "\u00ef", macr: "\u00af", micro: "\u00b5", not: "\u00ac", ntilde: "\u00f1",
  oacute: "\u00f3", ocirc: "\u00f4", ograve: "\u00f2", ordf: "\u00aa", ordm: "\u00ba", oslash: "\u00f8",
  otilde: "\u00f5", ouml: "\u00f6", sup1: "\u00b9", sup2: "\u00b2", sup3: "\u00b3", szlig: "\u00df",
  thorn: "\u00fe", uacute: "\u00fa", ucirc: "\u00fb", ugrave: "\u00f9", uml: "\u00a8", uuml: "\u00fc",
  yacute: "\u00fd", yuml: "\u00ff"
};

/** The names the parser also reads without their ";", the longest that begins the name; any other "&" before a name is text. */
const LEGACY = (
  "AElig AMP Aacute Acirc Agrave Aring Atilde Auml COPY Ccedil ETH Eacute Ecirc Egrave Euml GT Iacute Icirc Igrave Iuml LT Ntilde " +
  "Oacute Ocirc Ograve Oslash Otilde Ouml QUOT REG THORN Uacute Ucirc Ugrave Uuml Yacute aacute acirc acute aelig agrave amp aring " +
  "atilde auml brvbar ccedil cedil cent copy curren deg divide eacute ecirc egrave eth euml frac12 frac14 frac34 gt iacute icirc " +
  "iexcl igrave iquest iuml laquo lt macr micro middot nbsp not ntilde oacute ocirc ograve ordf ordm oslash otilde ouml para plusmn " +
  "pound quot raquo reg sect shy sup1 sup2 sup3 szlig thorn times uacute ucirc ugrave uml uuml yacute yen yuml"
).split(" ");

/** Where a tag's attributes end, past any quoted value; the end of the document when it never closes. */
function tagEnd(html: string, at: number): number {
  while (at < html.length) {
    if (html[at] === ">") return at + 1;
    if (html[at++] !== "=") continue;
    while (SPACE.test(html[at] ?? "")) at++;
    const quote = html[at];
    if (quote === '"' || quote === "'") {
      const close = html.indexOf(quote, at + 1);
      if (close === -1) return html.length;
      at = close + 1;
    }
  }
  return html.length;
}

/** The markup a "<" at `at` opens and where it ends, or null when that "<" is text. */
export function markupAt(html: string, at: number): Markup | null {
  if (html.startsWith("<!--", at)) {
    if (html.startsWith(">", at + 4) || html.startsWith("->", at + 4)) return { end: html.indexOf(">", at + 4) + 1 };
    COMMENT_END.lastIndex = at + 4;
    const close = COMMENT_END.exec(html);
    return { end: close ? close.index + close[0].length : html.length };
  }
  if (html.startsWith("<![CDATA[", at)) {
    const close = html.indexOf("]]>", at + 9);
    return { end: close === -1 ? html.length : close + 3 };
  }
  const closing = html[at + 1] === "/";
  const nameAt = at + (closing ? 2 : 1);
  if (LETTER.test(html[nameAt] ?? "")) {
    TAG_NAME.lastIndex = nameAt;
    const name = (TAG_NAME.exec(html) as RegExpExecArray)[0].toLowerCase();
    return { end: tagEnd(html, TAG_NAME.lastIndex), tag: { name, closing } };
  }
  if (closing || html[at + 1] === "!" || html[at + 1] === "?") {
    const close = html.indexOf(">", at + 2);
    return { end: close === -1 ? html.length : close + 1 };
  }
  return null;
}

/** Where an opaque element's content stops: at its end tag, or the end of the document. */
export function opaqueEnd(html: string, name: string, at: number): number {
  const endTag = name === "plaintext" ? undefined : END_TAGS.get(name);
  if (!endTag) return html.length;
  endTag.lastIndex = at;
  return endTag.exec(html)?.index ?? html.length;
}

/** The text the source holds at `at` and where what follows starts; null text for a reference this reader does not know. */
export function characterAt(html: string, at: number): { text: string | null; next: number } {
  const character = html[at];
  if (character === "\r") return { text: "\n", next: html[at + 1] === "\n" ? at + 2 : at + 1 };
  if (character !== "&") return { text: character, next: at + 1 };
  NUMERIC.lastIndex = at;
  const numeric = NUMERIC.exec(html);
  if (numeric) {
    const code = numeric[1] === undefined ? Number(numeric[2]) : parseInt(numeric[1], 16);
    // WHY: the parser reads 0x80 to 0x9F as windows-1252 rather than as code points.
    const text = code >= 0x80 && code <= 0x9f ? null : code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "\ufffd" : String.fromCodePoint(code);
    return { text, next: at + numeric[0].length };
  }
  NAMED.lastIndex = at;
  const named = NAMED.exec(html);
  if (!named) return { text: "&", next: at + 1 };
  const [whole, name, semicolon] = named;
  if (semicolon) return { text: Object.hasOwn(REFERENCES, name) ? REFERENCES[name] : null, next: at + whole.length };
  const legacy = LEGACY.filter((candidate) => name.startsWith(candidate)).sort((a, b) => b.length - a.length)[0];
  if (!legacy) return { text: "&", next: at + 1 };
  return { text: Object.hasOwn(REFERENCES, legacy) ? REFERENCES[legacy] : null, next: at + 1 + legacy.length };
}

const ended = (runs: Run[], run: Run | null, end: number): null => {
  if (run) runs.push({ ...run, end });
  return null;
};

/** A page source's runs of character data, in order, outside markup and outside elements whose content the page never shows. */
export function textRuns(html: string): Run[] {
  const runs: Run[] = [];
  let run: Run | null = null;
  let templates = 0;
  let dropsNewline = -1;
  let at = 0;
  while (at < html.length) {
    const character = html[at];
    const markup = character === "<" ? markupAt(html, at) : null;
    if (markup) {
      run = ended(runs, run, at);
      at = markup.end;
      const { tag } = markup;
      if (tag?.name === "template") templates = Math.max(0, templates + (tag.closing ? -1 : 1));
      else if (tag && !tag.closing && OPAQUE.has(tag.name)) at = opaqueEnd(html, tag.name, at);
      else if (tag && !tag.closing && DROPS_NEWLINE.has(tag.name)) dropsNewline = at;
      continue;
    }
    if (templates > 0) {
      const next = html.indexOf("<", at + 1);
      at = next === -1 ? html.length : next;
      continue;
    }
    if (!run) {
      if (at === dropsNewline && (character === "\n" || character === "\r")) {
        at += html.startsWith("\r\n", at) ? 2 : 1;
        continue;
      }
      run = { start: at, end: at, text: "", exact: true, leadsPre: at === dropsNewline };
    }
    if (character === "&" || character === "\r") {
      const { text, next } = characterAt(html, at);
      if (text === null) run.exact = false;
      else run.text += text;
      at = next;
      continue;
    }
    SPECIAL.lastIndex = at + 1;
    const stop = SPECIAL.exec(html)?.index ?? html.length;
    run.text += html.slice(at, stop);
    at = stop;
  }
  ended(runs, run, at);
  return runs;
}
