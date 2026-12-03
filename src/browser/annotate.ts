// The script the content host adds to an artifact's entry page for a viewer who may comment,
// public/__annotate.js once built. Inside the sandbox it turns a selection, or a click while pinning,
// into an anchor for the viewer page, and draws the stored anchors it is sent as highlights and pins.
// It never edits the page's own elements, but it adds nodes of its own: a pin layer (a closed shadow
// root) at the end of the document, one style rule for the highlights (the CSS Custom Highlight API,
// where the browser has it) and, while pinning, a crosshair cursor on the root.
import { describeSpan, locateQuote, parseAnchor, selectorOf, type Anchor, type Point, type Selector, type Span } from "./anchor";
import { COMMENT_ID, message, readMessage, type Status } from "./messages";

const MAX_QUOTE = 300;
const MAX_ANCHORS = 500;
const HIGHLIGHT = "string-artifacts-comment";
const SKIPPED = "script, style, noscript, template, textarea";

type TextIndex = { text: string; nodes: { node: Text; start: number }[] };
type Placed = { id: string; status: Status; at: { x: number; y: number } | null; range: Range | null; rect: { x: number; y: number; width: number; height: number } | null };

/** The page's text as one string, with where each text node starts in it: what the quote selectors index. */
function indexText(): TextIndex {
  const nodes: TextIndex["nodes"] = [];
  let text = "";
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => (node.parentElement?.closest(SKIPPED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push({ node: node as Text, start: text.length });
    text += (node as Text).data;
  }
  return { text, nodes };
}

function offsetOf(index: TextIndex, container: Node, offset: number): number {
  const direct = index.nodes.find((entry) => entry.node === container);
  if (direct) return direct.start + offset;
  const point = document.createRange();
  point.setStart(container, offset);
  return index.nodes.find((entry) => point.comparePoint(entry.node, 0) >= 0)?.start ?? index.text.length;
}

function rangeOf(index: TextIndex, span: Span): Range | null {
  const length = (entry: TextIndex["nodes"][number]) => entry.node.data.length;
  const first = index.nodes.find((entry) => span.start >= entry.start && span.start < entry.start + length(entry));
  const last = index.nodes.find((entry) => span.end > entry.start && span.end <= entry.start + length(entry));
  if (!first || !last) return null;
  const range = document.createRange();
  range.setStart(first.node, span.start - first.start);
  range.setEnd(last.node, span.end - last.start);
  return range;
}

/** A selector naming `element`: tag and position up from the nearest unique id, or the body. */
function cssPath(element: Element): string | null {
  const steps: string[] = [];
  for (let current: Element | null = element; current && current !== document.documentElement; current = current.parentElement) {
    if (current.id && document.querySelectorAll(`#${CSS.escape(current.id)}`).length === 1) {
      steps.unshift(`#${CSS.escape(current.id)}`);
      break;
    }
    if (current === document.body) {
      steps.unshift("body");
      break;
    }
    const tag = current.tagName.toLowerCase();
    const same = current.parentElement ? [...current.parentElement.children].filter((sibling) => sibling.tagName === current?.tagName) : [];
    steps.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(current) + 1})` : tag);
  }
  const path = steps.join(" > ");
  return path && path.length <= 512 ? path : null;
}

/** A viewport rectangle in page coordinates, which stay put as the page scrolls. */
const onPage = (box: DOMRect) => ({ x: box.left + scrollX, y: box.top + scrollY, width: box.width, height: box.height });

const pageSize = () => ({ width: Math.max(document.documentElement.scrollWidth, 1), height: Math.max(document.documentElement.scrollHeight, 1) });
const round = (value: number) => Math.round(Math.min(Math.max(value, 0), 1) * 10_000) / 10_000;

function pointAt(x: number, y: number): Point {
  const { width, height } = pageSize();
  return { x: round(x / width), y: round(y / height) };
}

/** The anchor, cut down until it fits: first without the element, then with less of the quote. */
function fitting(selectors: Selector[], point: Point): Anchor | null {
  let candidate: Anchor = { selectors, point };
  for (let attempt = 0; attempt < 8; attempt++) {
    const parsed = parseAnchor(candidate);
    if (parsed.ok) return parsed.anchor;
    const kept = candidate.selectors.filter((selector) => selector.type !== "CssSelector");
    candidate = {
      point,
      selectors:
        kept.length < candidate.selectors.length
          ? kept
          : kept.map((selector) =>
              selector.type === "TextQuoteSelector"
                ? { ...selector, exact: selector.exact.slice(0, Math.ceil(selector.exact.length / 2)), prefix: selector.prefix?.slice(-16), suffix: undefined }
                : selector.type === "TextPositionSelector"
                  ? { ...selector, end: selector.start + Math.ceil((selector.end - selector.start) / 2) }
                  : selector
            )
    };
  }
  return null;
}

function start(app: string): void {
  const post = (kind: string, fields: Record<string, unknown> = {}) => window.parent.postMessage(message(kind, fields), app);
  const host = document.createElement("div");
  host.style.cssText = "position:absolute;left:0;top:0;width:0;height:0;margin:0;padding:0;border:0;z-index:2147483647";
  const layer = host.attachShadow({ mode: "closed" });
  layer.innerHTML = `<style>
.pin { position: absolute; width: 22px; height: 22px; margin: -20px 0 0 -16px; border: 2px solid #fff; border-radius: 50%; padding: 0;
  background: #0647d4; color: #fff; font: 600 11px/18px system-ui, sans-serif; text-align: center; cursor: pointer; box-shadow: 0 2px 6px rgba(10, 14, 26, 0.3); }
.pin.orphaned { background: #8a91a3; } .pin.flash { box-shadow: 0 0 0 4px rgba(6, 71, 212, 0.35); }
</style>`;
  document.documentElement.appendChild(host);
  const highlightStyle = document.createElement("style");
  highlightStyle.textContent = `::highlight(${HIGHLIGHT}) { background-color: rgba(6, 71, 212, 0.18); }`;
  (document.head ?? document.documentElement).appendChild(highlightStyle);

  let stored: { id: string; anchor: Anchor }[] = [];
  let placed: Placed[] = [];
  let pinning = false;
  const setPinning = (on: boolean) => {
    pinning = on;
    document.documentElement.style.cursor = on ? "crosshair" : "";
  };

  function place(index: TextIndex, id: string, anchor: Anchor): Placed {
    const quoted = selectorOf(anchor, "TextQuoteSelector");
    if (quoted) {
      const span = locateQuote(index.text, anchor);
      const range = span && rangeOf(index, span);
      if (range) {
        const first = onPage(range.getClientRects()[0] ?? range.getBoundingClientRect());
        return { id, status: "anchored", range, at: { x: first.x, y: first.y }, rect: onPage(range.getBoundingClientRect()) };
      }
    }
    const css = selectorOf(anchor, "CssSelector");
    let element: Element | null = null;
    try {
      element = css ? document.querySelector(css.value) : null;
    } catch {
      element = null;
    }
    const { width, height } = pageSize();
    const point = anchor.point ? { x: anchor.point.x * width, y: anchor.point.y * height } : null;
    if (element) {
      const rect = onPage(element.getBoundingClientRect());
      const inside = point && point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
      return { id, status: quoted ? "orphaned" : "anchored", range: null, at: inside ? point : { x: rect.x, y: rect.y }, rect };
    }
    return { id, status: quoted || css ? "orphaned" : "anchored", range: null, at: point, rect: point ? { ...point, width: 0, height: 0 } : null };
  }

  function draw(): void {
    const index = indexText();
    placed = stored.map(({ id, anchor }) => place(index, id, anchor));
    for (const old of layer.querySelectorAll(".pin")) old.remove();
    placed.forEach((entry, position) => {
      if (!entry.at) return;
      const pin = document.createElement("button");
      pin.className = `pin${entry.status === "orphaned" ? " orphaned" : ""}`;
      pin.textContent = String(position + 1);
      pin.title = entry.status === "orphaned" ? "Comment: its text is not on this version" : "Comment";
      pin.style.left = `${entry.at.x}px`;
      pin.style.top = `${entry.at.y}px`;
      pin.dataset.id = entry.id;
      pin.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        post("select", { id: entry.id });
      });
      layer.appendChild(pin);
    });
    const registry = (CSS as { highlights?: Map<string, unknown> }).highlights;
    if (registry && typeof Highlight === "function") {
      const ranges = placed.flatMap((entry) => (entry.range ? [entry.range] : []));
      registry.set(HIGHLIGHT, new Highlight(...ranges));
    }
    post("anchored", { results: placed.map((entry, position) => ({ id: entry.id, status: entry.status, number: position + 1, rect: entry.rect })) });
  }

  let pending: ReturnType<typeof setTimeout> | undefined;
  const redraw = () => {
    clearTimeout(pending);
    pending = setTimeout(draw, 150);
  };

  function reportSelection(): void {
    const selection = getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    if (!document.body.contains(range.commonAncestorContainer)) return;
    const index = indexText();
    const start = offsetOf(index, range.startContainer, range.startOffset);
    const end = Math.min(offsetOf(index, range.endContainer, range.endOffset), start + MAX_QUOTE);
    if (end <= start || index.text.slice(start, end).trim() === "") return;
    const common = range.commonAncestorContainer;
    const element = common instanceof Element ? common : common.parentElement;
    const css = element && cssPath(element);
    const box = onPage(range.getBoundingClientRect());
    const anchor = fitting([...describeSpan(index.text, { start, end }), ...(css ? [{ type: "CssSelector" as const, value: css }] : [])], pointAt(box.x, box.y));
    if (anchor) post("anchor", anchor);
  }

  document.addEventListener("mouseup", () => setTimeout(reportSelection, 0));
  document.addEventListener("keyup", (event) => {
    if (event.shiftKey) reportSelection();
  });
  document.addEventListener(
    "click",
    (event) => {
      if (!pinning || event.composedPath().includes(host)) return;
      event.preventDefault();
      event.stopPropagation();
      setPinning(false);
      const target = event.target instanceof Element ? event.target : document.body;
      const css = cssPath(target);
      const anchor = fitting(css ? [{ type: "CssSelector", value: css }] : [], pointAt(event.pageX, event.pageY));
      if (anchor) post("anchor", anchor);
    },
    true
  );
  document.addEventListener("keydown", (event) => {
    if (pinning && event.key === "Escape") setPinning(false);
  });

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || event.origin !== app) return;
    const received = readMessage(event.data);
    if (!received) return;
    const { kind, data } = received;
    if (kind === "anchors" && Array.isArray(data.anchors)) {
      stored = data.anchors.slice(0, MAX_ANCHORS).flatMap((entry: unknown) => {
        const { id, anchor } = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
        const parsed = parseAnchor(anchor);
        return typeof id === "string" && COMMENT_ID.test(id) && parsed.ok ? [{ id, anchor: parsed.anchor }] : [];
      });
      draw();
    }
    if (kind === "pin") setPinning(true);
    if (kind === "focus") {
      const entry = placed.find((candidate) => candidate.id === data.id);
      if (!entry?.at) return;
      scrollTo({ top: Math.max(entry.at.y - innerHeight / 3, 0), behavior: "smooth" });
      const pin = [...layer.querySelectorAll<HTMLElement>(".pin")].find((candidate) => candidate.dataset.id === entry.id);
      pin?.classList.add("flash");
      setTimeout(() => pin?.classList.remove("flash"), 1500);
    }
  });

  addEventListener("resize", redraw);
  addEventListener("load", redraw);
  new ResizeObserver(redraw).observe(document.body);
  post("ready");
}

const app = (document.currentScript as HTMLScriptElement | null)?.dataset.app;
// Opened as a full page there is no viewer to talk to.
if (app && window.parent !== window) start(app);
