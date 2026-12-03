// Where a comment sits on an artifact's page, as W3C Web Annotation selectors: the text it quotes with
// a little text either side, that text's position, the element it is on, and a point on the page. These
// functions work on the page's text alone, so the server, the script the content host injects into the
// page and the viewer page's script share them.

export const MAX_ANCHOR_BYTES = 1024;
/** How much text either side of a quote is kept, to tell repeated quotes apart. */
export const CONTEXT = 32;
const MAX_CSS = 512;
const MAX_CANDIDATES = 1000;

export type TextQuoteSelector = { type: "TextQuoteSelector"; exact: string; prefix?: string; suffix?: string };
export type TextPositionSelector = { type: "TextPositionSelector"; start: number; end: number };
export type CssSelector = { type: "CssSelector"; value: string };
export type Selector = TextQuoteSelector | TextPositionSelector | CssSelector;
/** Fractions of the page's width and height, from its top left corner. */
export type Point = { x: number; y: number };
export type Anchor = { selectors: Selector[]; point?: Point };
export type Span = { start: number; end: number };

type Parsed = { ok: true; anchor: Anchor } | { ok: false; reason: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function onlyKeys(value: Record<string, unknown>, allowed: string[], what: string): string | null {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  return unknown ? `${what} has an unknown field "${unknown}"` : null;
}

function readSelector(value: unknown): Selector | string {
  if (!isObject(value)) return "each of anchor.selectors must be an object";
  if (value.type === "TextQuoteSelector") {
    const unknown = onlyKeys(value, ["type", "exact", "prefix", "suffix"], "a TextQuoteSelector");
    if (unknown) return unknown;
    const { exact, prefix, suffix } = value;
    if (typeof exact !== "string" || exact.trim() === "") return "a TextQuoteSelector needs the exact text it quotes";
    if ((prefix !== undefined && typeof prefix !== "string") || (suffix !== undefined && typeof suffix !== "string")) return "a TextQuoteSelector's prefix and suffix are text";
    return { type: "TextQuoteSelector", exact, ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}) };
  }
  if (value.type === "TextPositionSelector") {
    const unknown = onlyKeys(value, ["type", "start", "end"], "a TextPositionSelector");
    if (unknown) return unknown;
    const { start, end } = value;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || (start as number) < 0 || (end as number) <= (start as number)) {
      return "a TextPositionSelector's start and end are whole numbers, end after start";
    }
    return { type: "TextPositionSelector", start: start as number, end: end as number };
  }
  if (value.type === "CssSelector") {
    const unknown = onlyKeys(value, ["type", "value"], "a CssSelector");
    if (unknown) return unknown;
    const css = value.value;
    if (typeof css !== "string" || css.trim() === "" || css.length > MAX_CSS || /[\u0000-\u001f]/.test(css)) {
      return `a CssSelector's value is a selector of up to ${MAX_CSS} characters`;
    }
    return { type: "CssSelector", value: css };
  }
  return "anchor.selectors takes TextQuoteSelector, TextPositionSelector and CssSelector";
}

function readPoint(value: unknown): Point | string {
  if (!isObject(value)) return "anchor.point must be { x, y }";
  const unknown = onlyKeys(value, ["x", "y"], "anchor.point");
  if (unknown) return unknown;
  const { x, y } = value;
  const fraction = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
  if (!fraction(x) || !fraction(y)) return "anchor.point's x and y are fractions of the page from 0 to 1";
  return { x, y };
}

/** An anchor as a caller, or a page's script, sent it: checked field by field and at most 1 KB, or why not. */
export function parseAnchor(value: unknown): Parsed {
  if (!isObject(value)) return { ok: false, reason: "anchor must be an object: { selectors, point }" };
  const unknown = onlyKeys(value, ["selectors", "point"], "anchor");
  if (unknown) return { ok: false, reason: unknown };
  const listed = value.selectors ?? [];
  if (!Array.isArray(listed) || listed.length > 3) return { ok: false, reason: "anchor.selectors is a list of at most three selectors" };
  const selectors: Selector[] = [];
  for (const entry of listed) {
    const selector = readSelector(entry);
    if (typeof selector === "string") return { ok: false, reason: selector };
    if (selectors.some((seen) => seen.type === selector.type)) return { ok: false, reason: `anchor.selectors has two of ${selector.type}` };
    selectors.push(selector);
  }
  const point = value.point === undefined ? undefined : readPoint(value.point);
  if (typeof point === "string") return { ok: false, reason: point };
  if (selectors.length === 0 && !point) return { ok: false, reason: "anchor needs a selector or a point" };
  const anchor: Anchor = point ? { selectors, point } : { selectors };
  if (new TextEncoder().encode(JSON.stringify(anchor)).length > MAX_ANCHOR_BYTES) {
    return { ok: false, reason: `anchor is larger than ${MAX_ANCHOR_BYTES} bytes; quote less text` };
  }
  return { ok: true, anchor };
}

export function selectorOf<Type extends Selector["type"]>(anchor: Anchor, type: Type): Extract<Selector, { type: Type }> | undefined {
  return anchor.selectors.find((selector): selector is Extract<Selector, { type: Type }> => selector.type === type);
}

/** The quote and position selectors for text[start, end), with up to CONTEXT characters either side. */
export function describeSpan(text: string, span: Span): [TextQuoteSelector, TextPositionSelector] {
  const prefix = text.slice(Math.max(0, span.start - CONTEXT), span.start);
  const suffix = text.slice(span.end, span.end + CONTEXT);
  return [
    { type: "TextQuoteSelector", exact: text.slice(span.start, span.end), ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}) },
    { type: "TextPositionSelector", start: span.start, end: span.end }
  ];
}

/** Text with each run of whitespace made one space, and where each of its characters came from. */
function collapse(text: string): { text: string; from: number[] } {
  let out = "";
  const from: number[] = [];
  for (let index = 0; index < text.length; index++) {
    if (/\s/.test(text[index])) {
      if (out.endsWith(" ")) continue;
      out += " ";
    } else {
      out += text[index];
    }
    from.push(index);
  }
  from.push(text.length);
  return { text: out, from };
}

const collapsed = (text: string) => text.replace(/\s+/g, " ");

function sharedSuffix(a: string, b: string): number {
  let length = 0;
  while (length < a.length && length < b.length && a[a.length - 1 - length] === b[b.length - 1 - length]) length++;
  return length;
}

function sharedPrefix(a: string, b: string): number {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length]) length++;
  return length;
}

/** Each place `exact` occurs in `text`, scored by how much of the prefix and suffix around it match. */
function bestMatch(text: string, quote: TextQuoteSelector, exact: string, near: number | null): number | null {
  let best: { at: number; score: number; distance: number } | null = null;
  for (let at = text.indexOf(exact), seen = 0; at !== -1 && seen < MAX_CANDIDATES; at = text.indexOf(exact, at + 1), seen++) {
    const score =
      sharedSuffix(text.slice(Math.max(0, at - CONTEXT), at), quote.prefix ?? "") + sharedPrefix(text.slice(at + exact.length, at + exact.length + CONTEXT), quote.suffix ?? "");
    const distance = near === null ? 0 : Math.abs(at - near);
    if (!best || score > best.score || (score === best.score && distance < best.distance)) best = { at, score, distance };
  }
  return best?.at ?? null;
}

/**
 * Where an anchor's quote is in `text`: the occurrence whose surroundings match the quote's best, and on
 * a tie the one nearest where it was. Whitespace may change around and inside the quote, as it does when
 * a page is reflowed. Null when the quoted text is gone, or the anchor quotes nothing.
 */
export function locateQuote(text: string, anchor: Anchor): Span | null {
  const quote = selectorOf(anchor, "TextQuoteSelector");
  if (!quote) return null;
  const near = selectorOf(anchor, "TextPositionSelector")?.start ?? null;
  const exact = bestMatch(text, quote, quote.exact, near);
  if (exact !== null) return { start: exact, end: exact + quote.exact.length };
  const loose = collapse(text);
  const wanted = collapsed(quote.exact);
  const nearLoose = near === null ? null : loose.from.findIndex((index) => index >= near);
  const at = bestMatch(loose.text, { ...quote, prefix: quote.prefix && collapsed(quote.prefix), suffix: quote.suffix && collapsed(quote.suffix) }, wanted, nearLoose);
  if (at === null) return null;
  return { start: loose.from[at], end: loose.from[at + wanted.length - 1] + 1 };
}
