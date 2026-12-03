import { EDIT_CONTEXT, type DeleteTarget } from "./browser/messages";
import { BLOCK_TAGS, collapsed, columnOf, HOLDS_UNSEEN, NOT_DELETABLE, partName, quoted, tableGrid, times, type CellSpans } from "./browser/page_parts";
import { sha256Hex } from "./crypto_helpers";
import { badRequest } from "./errors";
import { characterAt, markupAt, OPAQUE, opaqueEnd, SPACE, textRuns, type Run } from "./html_source";

/**
 * A part of the page the person picked, as the edit script described it: its tag, the digest of its shown text, the ends
 * of the texts shown before and after it (EDIT_CONTEXT characters each), and which of the page's elements with that tag,
 * text and neighbours it was, of how many. A column is picked through one of its cells, with the cell's column from 1 and
 * the number of rows in its table.
 */
export type PointDelete = {
  target: DeleteTarget;
  tag: string;
  digest: string;
  preceding: string;
  following: string;
  occurrence: number;
  count: number;
  column?: number;
  rows?: number;
};

/**
 * An element as the parser builds it from the source: from the "<" of its start tag (`start`) past that tag (`open`) to
 * the end of its end tag or where its end is implied (`end`). An implied element has no tags in the source.
 */
type Part = {
  name: string;
  start: number;
  open: number;
  end: number;
  implied: boolean;
  parent: Part | null;
  children: Part[];
  attributes: Map<string, string>;
  inBody: boolean;
  namespace: "html" | "svg" | "math";
};

/** A page's source read as the parser builds it: its elements and text, or the first thing it builds that the source doesn't say. */
type Page = { root: Part; parts: Part[]; runs: Run[]; anomaly: { at: number; what: string } | null };

const words = (list: string) => new Set(list.split(" "));

/** SVG and MathML elements whose content the parser reads as HTML again; lower case, as tags are read. */
const INTEGRATION = words("foreignobject desc mi mo mn ms mtext annotation-xml");
const VOID = words("area base basefont bgsound br col embed frame hr img input keygen link meta param source track wbr");
const HEAD_CONTENT = words("base basefont bgsound link meta noframes noscript script style template title");
const FORMATTING = words("a b big code em font i nobr s small strike strong tt u");
const MARKED = words("applet caption marquee object td th");
const HEADINGS = words("h1 h2 h3 h4 h5 h6");
const BLOCKS = words(
  "address article aside blockquote button center details dialog dir div dl fieldset figcaption figure footer header hgroup listing main menu nav ol pre search section summary ul"
);
const CLOSES_P = new Set([...BLOCKS, ...HEADINGS, "p", "form", "hr", "plaintext", "xmp"].filter((name) => name !== "button"));
/** Start tags before which the parser does not open again the formatting elements left open. */
const QUIET = new Set([...CLOSES_P, ...words("table hr param source track textarea iframe noembed rb rtc rp rt")].filter((name) => name !== "xmp"));
const IMPLIED_ENDS = words("dd dt li optgroup option p rb rp rt rtc");
const SPECIAL = new Set([
  ...words(
    "address applet area article aside base basefont bgsound blockquote body br button caption center col colgroup dd details dir div dl dt embed " +
      "fieldset figcaption figure footer form frame frameset head header hgroup hr html iframe img input keygen li link listing main marquee menu meta " +
      "nav noembed noframes noscript object ol p param plaintext pre script search section select source style summary table tbody td template textarea " +
      "tfoot th thead title tr track ul wbr xmp"
  ),
  ...HEADINGS,
  ...INTEGRATION
]);
const SCOPE = new Set([...words("applet caption html table td th marquee object template"), ...INTEGRATION]);
const BUTTON_SCOPE = new Set([...SCOPE, "button"]);
const LIST_SCOPE = new Set([...SCOPE, "ol", "ul"]);
const TABLE_SCOPE = words("html table template");
const TABLE_PARTS = words("caption col colgroup tbody td tfoot th thead tr");
const IN_TABLE = words("table tbody thead tfoot tr");
const SECTIONS = words("thead tbody tfoot");
const CELLS = words("td th");
const BLOCK_NAMES = new Set(BLOCK_TAGS);
const ROW = words("tr");
const COLGROUP = words("colgroup");
const COL = words("col");
const CAPTION = words("caption");
const FIGCAPTION = words("figcaption");
const LIST_ITEMS = words("li");
const DEFINITIONS = words("dd dt");
const BREAKOUT = new Set([
  ...words("b big blockquote body br center code dd div dl dt em embed head hr i img li listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var"),
  ...HEADINGS
]);
/** Elements where the parser keeps every space and line break, so a cut never takes a line with it there. */
const PREFORMATTED = words("pre listing textarea plaintext");
const CUT_LINE = /[\t ]*\r?\n/y;
const SPAN = /^[\t\n\f\r ]*\+?(\d+)/;

const CANT = "That part can't be deleted exactly here; ask an agent to change the page";


/** An attribute's value with its character references decoded where this reader knows them. */
function decoded(value: string): string {
  let text = "";
  for (let at = 0; at < value.length; ) {
    const { text: character, next } = characterAt(value, at);
    text += character ?? value.slice(at, next);
    at = next;
  }
  return text;
}

/** A start tag's attributes, the first of each name, and whether it ends "/>", from the end of its name to its end. */
function attributesAt(html: string, at: number, end: number): { attributes: Map<string, string>; selfClosing: boolean } {
  const attributes = new Map<string, string>();
  const stop = html[end - 1] === ">" ? end - 1 : end;
  let selfClosing = false;
  while (at < stop) {
    if (SPACE.test(html[at])) {
      at++;
      continue;
    }
    if (html[at] === "/") {
      selfClosing = ++at === stop;
      continue;
    }
    selfClosing = false;
    let nameEnd = at + 1;
    while (nameEnd < stop && !SPACE.test(html[nameEnd]) && html[nameEnd] !== "/" && html[nameEnd] !== "=") nameEnd++;
    const name = html.slice(at, nameEnd).toLowerCase();
    at = nameEnd;
    while (at < stop && SPACE.test(html[at])) at++;
    let value = "";
    if (html[at] === "=") {
      at++;
      while (at < stop && SPACE.test(html[at])) at++;
      const quote = html[at];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, at + 1);
        const valueEnd = close === -1 ? stop : close;
        value = html.slice(at + 1, valueEnd);
        at = valueEnd + 1;
      } else {
        const valueStart = at;
        while (at < stop && !SPACE.test(html[at])) at++;
        value = html.slice(valueStart, at);
      }
    }
    if (!attributes.has(name)) attributes.set(name, decoded(value));
  }
  return { attributes, selfClosing };
}

/** Where the next "<" that opens markup is, from `at`, or the end of the document. */
function nextMarkup(html: string, at: number): number {
  for (let open = html.indexOf("<", at); open !== -1; open = html.indexOf("<", open + 1)) if (markupAt(html, open)) return open;
  return html.length;
}

/**
 * The page's elements as the parser builds them from its source, for the implied ends and implied elements of ordinary
 * pages: unclosed p, li, dt, dd, td, th, tr, table sections, option and ruby text, and the head, body and tbody the
 * source leaves out. Where the parser would build something the source doesn't say (an element it opens again, moves out
 * of a table or adds, or markup it ignores), the page has an anomaly and nothing in it is placed.
 */
function readPage(html: string): Page {
  const root: Part = { name: "html", start: 0, open: 0, end: html.length, implied: true, parent: null, children: [], attributes: new Map(), inBody: false, namespace: "html" };
  const parts: Part[] = [];
  const stack: Part[] = [root];
  const formatting: (Part | null)[] = [];
  let anomaly: Page["anomaly"] = null;
  let head: Part | null = null;
  let inBody = false;
  let doctype: "standard" | "quirks" | "other" = "quirks";
  let seenMarkup = false;
  let templates = 0;
  let template: Part | null = null;

  const fail = (at: number, what: string) => {
    anomaly ??= { at, what };
  };
  const current = () => stack[stack.length - 1];

  function insert(name: string, start: number, open: number, attributes: Map<string, string>, implied = false, parent = current()): Part {
    const namespace = parent.namespace !== "html" && !INTEGRATION.has(parent.name) ? parent.namespace : name === "svg" ? "svg" : name === "math" ? "math" : "html";
    const part: Part = { name, start, open, end: open, implied, parent, children: [], attributes, inBody, namespace };
    parent.children.push(part);
    parts.push(part);
    if (namespace === "html" && VOID.has(name)) return part;
    stack.push(part);
    if (namespace === "html" && name === "template") {
      templates = 1;
      template = part;
    }
    return part;
  }

  function clearToMarker(): void {
    while (formatting.length > 0 && formatting.pop() !== null);
  }

  function pop(at: number): void {
    const part = stack.pop() as Part;
    part.end = at;
    if (part.namespace === "html" && MARKED.has(part.name)) clearToMarker();
  }

  function popTo(part: Part, at: number, end: number): void {
    while (current() !== part) pop(at);
    pop(end);
  }

  function inScope(names: Set<string> | string, boundaries: Set<string>): Part | null {
    for (let index = stack.length - 1; index >= 0; index--) {
      const open = stack[index];
      if (open.namespace === "html" && (typeof names === "string" ? open.name === names : names.has(open.name))) return open;
      if (boundaries.has(open.name)) return null;
    }
    return null;
  }

  function impliedEnds(at: number, except?: string): void {
    while (IMPLIED_ENDS.has(current().name) && current().name !== except) pop(at);
  }

  function closeP(at: number): void {
    const p = inScope("p", BUTTON_SCOPE);
    if (!p) return;
    impliedEnds(at, "p");
    popTo(p, at, at);
  }

  function closeIn(names: Set<string> | string, at: number): void {
    const open = inScope(names, TABLE_SCOPE) as Part;
    impliedEnds(at);
    popTo(open, at, at);
  }

  /** The parser opens again any formatting element left open across other elements: a copy the source doesn't hold. */
  function reconstruct(at: number): void {
    for (let index = formatting.length - 1; index >= 0; index--) {
      const entry = formatting[index];
      if (entry === null) return;
      if (!stack.includes(entry)) return fail(at, `a <${entry.name}> left open across other elements, which the browser opens again`);
    }
  }

  function startBody(at: number, end = at, attributes = new Map<string, string>()): void {
    if (inBody) return;
    if (head && stack.includes(head)) popTo(head, at, at);
    inBody = true;
    insert("body", at, end, attributes, end === at);
  }

  function text(start: number, end: number): void {
    if (templates > 0) return;
    const blank = !/[^\t\n\f\r ]/.test(html.slice(start, end));
    if (!inBody) {
      if (blank) return;
      startBody(start);
    }
    const node = current();
    if (node.namespace !== "html") return;
    if (IN_TABLE.has(node.name) || node.name === "colgroup") {
      if (!blank) fail(start, "text the browser moves out of its table");
      return;
    }
    if (inSelect()) return;
    reconstruct(start);
  }

  const inSelect = () => ["select", "option", "optgroup"].includes(current().name) && stack.some((open) => open.name === "select");

  function startTag(name: string, at: number, end: number): void {
    let nameEnd = at + 1;
    while (nameEnd < end && !/[\t\n\f\r />]/.test(html[nameEnd])) nameEnd++;
    const { attributes, selfClosing } = attributesAt(html, nameEnd, end);
    if (!inBody) {
      if (name === "html") return;
      if (name === "head") {
        head ??= insert("head", at, end, attributes);
        return;
      }
      if (name === "body") return startBody(at, end, attributes);
      if (HEAD_CONTENT.has(name)) {
        head ??= insert("head", at, at, new Map(), true);
        insert(name, at, end, attributes, false, head);
        return;
      }
      startBody(at);
    }
    const node = current();
    if (node.namespace !== "html" && !INTEGRATION.has(node.name)) {
      if (BREAKOUT.has(name) || (name === "font" && ["color", "face", "size"].some((attribute) => attributes.has(attribute)))) {
        return fail(at, `a <${name}> inside SVG or MathML`);
      }
      insert(name, at, end, attributes);
      if (selfClosing) pop(end);
      return;
    }
    if (inSelect()) return selectStart(name, at, end, attributes);
    for (;;) {
      const open = current();
      if (TABLE_PARTS.has(name)) {
        if (inScope(CELLS, TABLE_SCOPE)) {
          closeIn(CELLS, at);
          continue;
        }
        if (inScope("caption", TABLE_SCOPE)) {
          closeIn(CAPTION, at);
          continue;
        }
        if (open.name === "table") {
          if (name === "caption" || name === "colgroup" || SECTIONS.has(name)) {
            insert(name, at, end, attributes);
            if (name === "caption") formatting.push(null);
            return;
          }
          insert(name === "col" ? "colgroup" : "tbody", at, at, new Map(), true);
          continue;
        }
        if (SECTIONS.has(open.name)) {
          if (name === "tr") return void insert(name, at, end, attributes);
          if (CELLS.has(name)) insert("tr", at, at, new Map(), true);
          else pop(at);
          continue;
        }
        if (open.name === "tr") {
          if (!CELLS.has(name)) {
            pop(at);
            continue;
          }
          insert(name, at, end, attributes);
          formatting.push(null);
          return;
        }
        if (open.name === "colgroup") {
          if (name === "col") return void insert(name, at, end, attributes);
          pop(at);
          continue;
        }
        return fail(at, `a <${name}> outside a table, which the browser leaves out`);
      }
      if (IN_TABLE.has(open.name)) {
        if (name === "script" || name === "style" || name === "template") return void insert(name, at, end, attributes);
        if (name === "input" && attributes.get("type")?.toLowerCase() === "hidden") return void insert(name, at, end, attributes);
        return fail(at, `a <${name}> the browser moves out of its table`);
      }
      if (open.name === "colgroup" && name !== "template") {
        pop(at);
        continue;
      }
      break;
    }
    bodyStart(name, at, end, attributes, selfClosing);
  }

  function selectStart(name: string, at: number, end: number, attributes: Map<string, string>): void {
    if (name === "option" || name === "optgroup" || name === "hr") {
      if (current().name === "option") pop(at);
      if (name !== "option" && current().name === "optgroup") pop(at);
      insert(name, at, end, attributes);
      return;
    }
    if (name === "script" || name === "style" || name === "template") return void insert(name, at, end, attributes);
    fail(at, `a <${name}> inside a <select>`);
  }

  function bodyStart(name: string, at: number, end: number, attributes: Map<string, string>, selfClosing: boolean): void {
    if (name === "html" || name === "body" || name === "head") return;
    if (name === "frameset" || name === "image") return fail(at, `a <${name}>, which the browser reads differently`);
    if (HEAD_CONTENT.has(name)) return void insert(name, at, end, attributes);
    if (name === "li" || name === "dd" || name === "dt") {
      const same = name === "li" ? LIST_ITEMS : DEFINITIONS;
      for (let index = stack.length - 1; index > 0; index--) {
        const open = stack[index];
        if (same.has(open.name)) {
          impliedEnds(at, open.name);
          popTo(open, at, at);
          break;
        }
        if (SPECIAL.has(open.name) && !["address", "div", "p"].includes(open.name)) break;
      }
      closeP(at);
      return void insert(name, at, end, attributes);
    }
    if (name === "form" && stack.some((open) => open.name === "form")) return fail(at, "a <form> inside another form, which the browser leaves out");
    if (name === "table" && inScope("p", BUTTON_SCOPE)) {
      if (doctype === "other") return fail(at, "a <table> inside a paragraph, which this page's doctype may keep there");
      if (doctype === "standard") closeP(at);
    }
    if (CLOSES_P.has(name)) closeP(at);
    if (HEADINGS.has(name) && HEADINGS.has(current().name)) pop(at);
    if (name === "button") {
      const button = inScope("button", SCOPE);
      if (button) {
        impliedEnds(at);
        popTo(button, at, at);
      }
    }
    if ((name === "option" || name === "optgroup") && current().name === "option") pop(at);
    if (name === "rb" || name === "rtc" || name === "rp" || name === "rt") {
      if (inScope("ruby", SCOPE)) impliedEnds(at, name === "rp" || name === "rt" ? "rtc" : undefined);
    }
    const lastFormatting = (tag: string) => {
      for (let index = formatting.length - 1; index >= 0 && formatting[index] !== null; index--) if (formatting[index]?.name === tag) return formatting[index];
      return null;
    };
    if (name === "a" && lastFormatting("a")) return fail(at, "an <a> inside another link, which the browser closes");
    if (name === "nobr" && inScope("nobr", SCOPE)) return fail(at, "a <nobr> inside another, which the browser closes");
    if (!QUIET.has(name)) reconstruct(at);
    if (anomaly) return;
    const part = insert(name, at, end, attributes);
    if (FORMATTING.has(name)) formatting.push(part);
    if (name === "applet" || name === "marquee" || name === "object") formatting.push(null);
    if (part.namespace !== "html" && selfClosing) pop(end);
  }

  function endTag(name: string, at: number, end: number): void {
    if (!inBody) {
      if (name === "head" && head && stack.includes(head)) return popTo(head, at, end);
      if (name === "body" || name === "html" || name === "br") startBody(at);
      else {
        if (current().name === name) pop(end);
        return;
      }
    }
    if (current().namespace !== "html") {
      if (name === "br" || name === "p") return fail(at, `a </${name}> inside SVG or MathML`);
      for (let index = stack.length - 1; stack[index].namespace !== "html"; index--) {
        if (stack[index].name.toLowerCase() === name) return popTo(stack[index], at, end);
      }
    }
    if (inSelect()) {
      if (name === "option" && current().name === "option") pop(end);
      if (name === "optgroup") {
        if (current().name === "option" && current().parent?.name === "optgroup") pop(at);
        if (current().name === "optgroup") pop(end);
      }
      if (name === "select") popTo(stack[stack.map((open) => open.name).lastIndexOf("select")], at, end);
      return;
    }
    if (CELLS.has(name) || name === "caption" || name === "tr" || SECTIONS.has(name) || name === "table") {
      const open = inScope(name, TABLE_SCOPE);
      if (!open) return;
      if (CELLS.has(name) || name === "caption") impliedEnds(at);
      return popTo(open, at, end);
    }
    if (name === "colgroup") {
      if (current().name === "colgroup") pop(end);
      return;
    }
    if (name === "col" || name === "body" || name === "html" || name === "template") return;
    if (name === "br") return fail(at, "a </br>, which the browser reads as <br>");
    if (name === "p") {
      const p = inScope("p", BUTTON_SCOPE);
      if (!p) return fail(at, "a </p> with no paragraph open, where the browser adds one");
      impliedEnds(at, "p");
      return popTo(p, at, end);
    }
    if (name === "li" || name === "dd" || name === "dt" || HEADINGS.has(name) || BLOCKS.has(name) || name === "form" || MARKED.has(name)) {
      const open = inScope(HEADINGS.has(name) ? HEADINGS : name, name === "li" ? LIST_SCOPE : SCOPE);
      if (!open) return;
      impliedEnds(at, IMPLIED_ENDS.has(name) ? name : undefined);
      if (name === "form" && current() !== open) return fail(at, "a </form> around elements still open, which the browser keeps open");
      return popTo(open, at, end);
    }
    if (FORMATTING.has(name)) {
      let index = formatting.length - 1;
      while (index >= 0 && formatting[index] !== null && formatting[index]?.name !== name) index--;
      const entry = index >= 0 ? formatting[index] : null;
      if (entry) {
        if (!stack.includes(entry)) return void formatting.splice(index, 1);
        if (!inScope(name, SCOPE)) return;
        if (current() !== entry) return fail(at, `a </${name}> that closes other elements, which the browser rebuilds`);
        formatting.splice(index, 1);
        return pop(end);
      }
    }
    for (let index = stack.length - 1; index > 0; index--) {
      const open = stack[index];
      if (open.namespace === "html" && open.name === name) {
        impliedEnds(at, name);
        return popTo(open, at, end);
      }
      if (SPECIAL.has(open.name)) return;
    }
  }

  for (let at = 0; at < html.length && !anomaly; ) {
    const next = nextMarkup(html, at);
    if (next > at) text(at, next);
    if (next === html.length || anomaly) break;
    const markup = markupAt(html, next) as NonNullable<ReturnType<typeof markupAt>>;
    const { tag } = markup;
    let after = markup.end;
    if (!tag) {
      if (!seenMarkup && /^<!doctype/i.test(html.slice(next, next + 9))) {
        doctype = /^<!doctype[\t\n\f\r ]+html[\t\n\f\r ]*(system[\t\n\f\r ]+["']about:legacy-compat["'][\t\n\f\r ]*)?>$/i.test(html.slice(next, markup.end)) ? "standard" : "other";
      }
    } else if (templates > 0) {
      if (tag.name === "template") templates += tag.closing ? -1 : 1;
      if (templates === 0 && template) popTo(template, next, markup.end);
      else if (!tag.closing && OPAQUE.has(tag.name)) after = opaqueEnd(html, tag.name, markup.end);
    } else if (tag.closing) {
      endTag(tag.name, next, markup.end);
    } else {
      startTag(tag.name, next, markup.end);
      if (OPAQUE.has(tag.name)) after = opaqueEnd(html, tag.name, markup.end);
    }
    seenMarkup = true;
    at = after;
  }
  if (!inBody) startBody(html.length);
  while (stack.length > 0) pop(html.length);
  return { root, parts, runs: textRuns(html), anomaly };
}

const lineOf = (html: string, at: number) => html.slice(0, at).split("\n").length;
const below = (part: Part): Part[] => part.children.flatMap((child) => [child, ...below(child)]);
const childrenNamed = (part: Part, names: Set<string>) => part.children.filter((child) => names.has(child.name));

/** An element the page shows as a part of its body: written in the source or a row it implies, and not inside SVG or MathML unless it is one. */
const isPart = (part: Part) => (!part.implied || part.name === "tr") && part.inBody && part.name !== "body" && (part.namespace === "html" || part.parent?.namespace === "html");

/** The first run that starts at or after `at`. */
function firstRunFrom(runs: Run[], at: number): number {
  let low = 0;
  let high = runs.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (runs[middle].start < at) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The part's shown text with whitespace collapsed, or null when it holds a reference this reader does not decode. */
function textOf(page: Page, part: Part): string | null {
  const inside: Run[] = [];
  for (let index = firstRunFrom(page.runs, part.start); index < page.runs.length && page.runs[index].start < part.end; index++) inside.push(page.runs[index]);
  return inside.every((run) => run.exact) ? collapsed(inside.map((run) => run.text).join("")) : null;
}

/** The texts shown either side of a part, as the edit script reports them; null for one this reader cannot read. */
function around(shown: Run[], part: Part): [string | null, string | null] {
  const text = (run: Run | undefined) => (run === undefined ? "" : run.exact ? run.text : null);
  return [text(shown[firstRunFrom(shown, part.start) - 1])?.slice(-EDIT_CONTEXT) ?? null, text(shown[firstRunFrom(shown, part.end)])?.slice(0, EDIT_CONTEXT) ?? null];
}

/** The element the description names: the one with its tag, text and neighbours, by its place among them when the source holds as many as the page. */
async function locate(page: Page, request: PointDelete): Promise<Part> {
  const texts = new Map<Part, string>();
  for (const part of page.parts) {
    const text = part.name === request.tag && isPart(part) ? textOf(page, part) : null;
    if (text !== null) texts.set(part, text);
  }
  const distinct = [...new Set(texts.values())];
  const digests = new Map((await Promise.all(distinct.map((text) => sha256Hex(text)))).map((digest, index) => [distinct[index], digest]));
  const named = [...texts].filter(([, text]) => digests.get(text) === request.digest).map(([part]) => part);
  if (named.length === 0) throw badRequest("That part isn't in the page's source; a script may write it");
  const shown = page.runs.filter((run) => !run.exact || /\S/.test(run.text));
  const matching = named.filter((part) => {
    const [preceding, following] = around(shown, part);
    return preceding === request.preceding && following === request.following;
  });
  if (matching.length === 0) throw badRequest("The text beside this part doesn't match the page's source; a script may change it");
  if (matching.length !== request.count) throw badRequest(`That part is on the page ${times(request.count)} but in its source ${times(matching.length)}`);
  return matching[request.occurrence - 1];
}

/** A colspan, rowspan or a col's span as the parser reads it; a rowspan of 0 runs to the end of its section. */
function spanOf(part: Part, attribute: "colspan" | "rowspan" | "span"): number {
  const match = SPAN.exec(part.attributes.get(attribute) ?? "");
  if (attribute === "rowspan") return match ? Math.min(Number(match[1]), 65534) : 1;
  return match && Number(match[1]) > 0 ? Math.min(Number(match[1]), 1000) : 1;
}

function tableAround(part: Part): Part {
  let table = part.parent;
  while (table && table.name !== "table") table = table.parent;
  if (!table) throw badRequest(CANT);
  return table;
}

/** A table's rows in source order, and which cell holds each of their columns. */
function tableOf(table: Part): { rows: Part[]; grid: [number, number][][] } {
  const sections = childrenNamed(table, SECTIONS).map((section) => childrenNamed(section, ROW));
  const spans = sections.map((rows) => rows.map((row) => childrenNamed(row, CELLS).map((cell): CellSpans => ({ colspan: spanOf(cell, "colspan"), rowspan: spanOf(cell, "rowspan") }))));
  return { rows: sections.flat(), grid: tableGrid(spans) };
}

function tableName(page: Page, table: Part): string {
  const [caption] = childrenNamed(table, CAPTION);
  const text = caption ? spacedText(page, caption) : "";
  return text ? `table ${quoted(text)}` : "a table";
}

/** A part's shown text with the text of each block inside it kept apart by a space, as its name and its record read. */
function spacedText(page: Page, part: Part): string {
  const blocks = [part, ...below(part).filter((inside) => BLOCK_NAMES.has(inside.name))];
  let text = "";
  let last: Part | null = null;
  for (let index = firstRunFrom(page.runs, part.start); index < page.runs.length && page.runs[index].start < part.end; index++) {
    const run = page.runs[index];
    let block = part;
    for (const candidate of blocks) if (candidate.start <= run.start && run.start < candidate.end) block = candidate;
    if (run.exact) text += `${last && block !== last ? " " : ""}${run.text}`;
    last = block;
  }
  return collapsed(text);
}

/** What a delete took out as people read it: a table's or a row's caption and cells, apart; any other part's text. */
function readable(page: Page, parts: Part[]): string {
  const pieces = parts.flatMap((part) =>
    part.name === "table" || part.name === "tr" ? below(part).filter((inside) => CELLS.has(inside.name) || inside.name === "caption") : [part]
  );
  return pieces.map((piece) => spacedText(page, piece)).filter(Boolean).join(" · ");
}

/** What names a part in its version's message: an image's alt text, a caption, a table's first row, or its text. */
function labelOf(page: Page, part: Part): string {
  if (part.name === "img") return collapsed(part.attributes.get("alt") ?? "");
  const caption = part.name === "table" ? childrenNamed(part, CAPTION)[0] : part.name === "figure" ? childrenNamed(part, FIGCAPTION)[0] : undefined;
  const captionText = caption ? spacedText(page, caption) : "";
  if (captionText) return captionText;
  if (part.name === "table") return readable(page, tableOf(part).rows.slice(0, 1));
  const image = part.name === "figure" ? below(part).find((inside) => inside.name === "img") : undefined;
  return spacedText(page, part) || (image ? collapsed(image.attributes.get("alt") ?? "") : "");
}

const rowCount = (count: number) => (count === 1 ? "1 row" : `${count} rows`);

/** The parts a delete takes out, and the message naming it. */
function planned(page: Page, part: Part, request: PointDelete): { cut: Part[]; message: string } {
  if (request.target === "element") {
    const label = labelOf(page, part);
    return { cut: [part], message: `Deleted ${partName(part.name)}${label ? ` ${quoted(label)}` : ""}` };
  }
  const table = tableAround(part);
  const { rows, grid } = tableOf(table);
  const cellsOf = (row: Part) => childrenNamed(row, CELLS);
  if (request.target === "row") {
    const index = rows.indexOf(part);
    if (rows.length === 1) throw badRequest("That's the table's only row; delete the table instead");
    if (Array.from(grid[index], (slot) => slot && (slot[0] !== index || spanOf(cellsOf(rows[slot[0]])[slot[1]], "rowspan") !== 1)).some(Boolean)) {
      throw badRequest(`A cell spans row ${index + 1} and the one beside it; ask an agent to change the table`);
    }
    return { cut: [part], message: `Deleted row ${index + 1} of ${tableName(page, table)}` };
  }
  const row = part.parent as Part;
  const at = rows.indexOf(row);
  const column = columnOf(grid, at, cellsOf(row).indexOf(part));
  if (at === -1 || column === -1) throw badRequest(CANT);
  if (request.rows !== rows.length) throw badRequest(`That table has ${rowCount(request.rows ?? 0)} on the page but ${rowCount(rows.length)} in its source`);
  if (request.column !== column + 1) throw badRequest(`That cell is in column ${request.column} on the page but ${column + 1} in its source`);
  const width = grid[0].length;
  if (grid.some((slots) => slots.length !== width || Array.from(slots).some((slot) => !slot))) throw badRequest("The table's rows have different numbers of cells; ask an agent to change it");
  if (width === 1) throw badRequest("That's the table's only column; delete the table instead");
  const cut = grid.map((slots, index) => {
    const [holder, cell] = slots[column];
    const spanning = cellsOf(rows[holder])[cell];
    if (holder !== index || spanOf(spanning, "colspan") !== 1 || spanOf(spanning, "rowspan") !== 1) {
      throw badRequest(`A cell in row ${index + 1} spans column ${column + 1}; ask an agent to change the table`);
    }
    return spanning;
  });
  let position = 0;
  for (const colgroup of childrenNamed(table, COLGROUP)) {
    const cols = childrenNamed(colgroup, COL);
    for (const col of cols.length > 0 ? cols : [colgroup]) {
      const span = spanOf(col, "span");
      if (position <= column && column < position + span) {
        if (span !== 1 || col === colgroup) throw badRequest(`A <${col.name}> spans column ${column + 1}; ask an agent to change the table`);
        cut.push(cols.length === 1 && !colgroup.implied ? colgroup : col);
      }
      position += span;
    }
  }
  return { cut, message: `Deleted column ${column + 1} of ${tableName(page, table)}` };
}

/** Where a part's cut runs: its tags and what is between them, and the lines it sits alone on, outside preformatted text. */
function rangeOf(html: string, part: Part): [number, number] {
  let preformatted = false;
  for (let parent = part.parent; parent; parent = parent.parent) preformatted ||= PREFORMATTED.has(parent.name);
  const lineStart = html.lastIndexOf("\n", part.start - 1) + 1;
  CUT_LINE.lastIndex = part.end;
  const line = CUT_LINE.exec(html);
  if (preformatted || !line || /[^\t ]/.test(html.slice(lineStart, part.start))) return [part.start, part.end];
  return [lineStart, CUT_LINE.lastIndex];
}

/** Implied elements the parser makes only for an element inside them, so they go once nothing is left in them. */
const IMPLIED_FOR_CHILDREN = words("tbody tr colgroup");

/**
 * The page as a sequence of start tags as written, end tags and text as shown, with `removed` and what is in them left
 * out and the text in `cuts` taken out, so that two pages read the same exactly when their sequences are equal. Text of
 * spaces and line breaks alone is left out, since where the parser keeps it between elements changes with what precedes it.
 */
function sequence(page: Page, html: string, removed: Set<Part>, cuts: [number, number][]): string[] {
  const items: string[] = [];
  const add = (item: string) => {
    if (item.startsWith("t") && items.at(-1)?.startsWith("t")) items[items.length - 1] += item.slice(1);
    else items.push(item);
  };
  const read = (run: Run) => {
    let text = "";
    let at = run.start;
    for (const [start, end] of [...cuts.filter(([start, end]) => start < run.end && end > run.start), [run.end, run.end] as [number, number]]) {
      for (; at < Math.min(start, run.end); ) {
        const { text: character, next } = characterAt(html, at);
        text += run.exact ? (character ?? "") : html.slice(at, next);
        at = next;
      }
      at = Math.max(at, end);
    }
    return run.exact ? text : text && `\u0000${text}`;
  };
  let next = 0;
  const textUntil = (at: number) => {
    for (; next < page.runs.length && page.runs[next].start < at; next++) {
      const text = read(page.runs[next]);
      if (/[^\t\n\f\r ]/.test(text)) add(`t${text}`);
    }
  };
  const walk = (part: Part) => {
    if (removed.has(part)) {
      while (next < page.runs.length && page.runs[next].start < part.end) next++;
      return;
    }
    const shows = !(part.implied && IMPLIED_FOR_CHILDREN.has(part.name) && part.children.every((child) => removed.has(child)));
    if (shows) add(part.implied ? `+${part.name}` : `<${html.slice(part.start, part.open)}`);
    for (const child of part.children) {
      textUntil(child.start);
      walk(child);
    }
    textUntil(part.end);
    if (shows) add(`/${part.name}`);
  };
  walk(page.root);
  return items;
}

/**
 * The page with the part `request` describes deleted. The part is the one whose tag, text and neighbours the page
 * reported, picked by its place among those that match; a row or a column goes from its table, and the page must read
 * back as exactly that removal, so nothing else in it changes.
 */
export async function planPointDelete(html: string, request: PointDelete): Promise<{ content: string; message: string; removed: string }> {
  if (NOT_DELETABLE.includes(request.tag)) throw badRequest(`A <${request.tag}> can't be deleted here; ask an agent to remove it`);
  const page = readPage(html);
  if (page.anomaly) {
    throw badRequest(`Line ${lineOf(html, page.anomaly.at)} has ${page.anomaly.what}, so this page's parts can't be placed exactly; ask an agent to change it`);
  }
  const part = await locate(page, request);
  const { cut, message } = planned(page, part, request);
  for (const each of cut) {
    const unseen = [each, ...below(each)].find((inside) => HOLDS_UNSEEN.includes(inside.name));
    if (unseen) throw badRequest(`That part holds a <${unseen.name}>, which the page doesn't show; ask an agent to remove it`);
  }
  const cuts = cut.map((each) => rangeOf(html, each)).sort(([a], [b]) => a - b);
  if (cuts.some(([start], index) => index > 0 && start < cuts[index - 1][1])) throw badRequest(CANT);
  let content = "";
  let at = 0;
  for (const [start, end] of cuts) {
    content += html.slice(at, start);
    at = end;
  }
  content += html.slice(at);
  const reread = readPage(content);
  if (reread.anomaly || sequence(reread, content, new Set(), []).join("\u0001") !== sequence(page, html, new Set(cut), cuts).join("\u0001")) throw badRequest(CANT);
  const removed = readable(page, cut);
  return { content, message, removed };
}
