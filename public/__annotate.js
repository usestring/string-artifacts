// Built from src/browser/annotate.ts by `bun run build:browser`; edit that file, not this one.
(() => {
  // src/browser/anchor.ts
  var MAX_ANCHOR_BYTES = 1024;
  var CONTEXT = 32;
  var MAX_CSS = 512;
  var MAX_CANDIDATES = 1000;
  var isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
  function onlyKeys(value, allowed, what) {
    const unknown = Object.keys(value).find((key) => !allowed.includes(key));
    return unknown ? `${what} has an unknown field "${unknown}"` : null;
  }
  function readSelector(value) {
    if (!isObject(value))
      return "each of anchor.selectors must be an object";
    if (value.type === "TextQuoteSelector") {
      const unknown = onlyKeys(value, ["type", "exact", "prefix", "suffix"], "a TextQuoteSelector");
      if (unknown)
        return unknown;
      const { exact, prefix, suffix } = value;
      if (typeof exact !== "string" || exact.trim() === "")
        return "a TextQuoteSelector needs the exact text it quotes";
      if (prefix !== undefined && typeof prefix !== "string" || suffix !== undefined && typeof suffix !== "string")
        return "a TextQuoteSelector's prefix and suffix are text";
      return { type: "TextQuoteSelector", exact, ...prefix ? { prefix } : {}, ...suffix ? { suffix } : {} };
    }
    if (value.type === "TextPositionSelector") {
      const unknown = onlyKeys(value, ["type", "start", "end"], "a TextPositionSelector");
      if (unknown)
        return unknown;
      const { start, end } = value;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
        return "a TextPositionSelector's start and end are whole numbers, end after start";
      }
      return { type: "TextPositionSelector", start, end };
    }
    if (value.type === "CssSelector") {
      const unknown = onlyKeys(value, ["type", "value"], "a CssSelector");
      if (unknown)
        return unknown;
      const css = value.value;
      if (typeof css !== "string" || css.trim() === "" || css.length > MAX_CSS || /[\u0000-\u001f]/.test(css)) {
        return `a CssSelector's value is a selector of up to ${MAX_CSS} characters`;
      }
      return { type: "CssSelector", value: css };
    }
    return "anchor.selectors takes TextQuoteSelector, TextPositionSelector and CssSelector";
  }
  function readPoint(value) {
    if (!isObject(value))
      return "anchor.point must be { x, y }";
    const unknown = onlyKeys(value, ["x", "y"], "anchor.point");
    if (unknown)
      return unknown;
    const { x, y } = value;
    const fraction = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
    if (!fraction(x) || !fraction(y))
      return "anchor.point's x and y are fractions of the page from 0 to 1";
    return { x, y };
  }
  function parseAnchor(value) {
    if (!isObject(value))
      return { ok: false, reason: "anchor must be an object: { selectors, point }" };
    const unknown = onlyKeys(value, ["selectors", "point"], "anchor");
    if (unknown)
      return { ok: false, reason: unknown };
    const listed = value.selectors ?? [];
    if (!Array.isArray(listed) || listed.length > 3)
      return { ok: false, reason: "anchor.selectors is a list of at most three selectors" };
    const selectors = [];
    for (const entry of listed) {
      const selector = readSelector(entry);
      if (typeof selector === "string")
        return { ok: false, reason: selector };
      if (selectors.some((seen) => seen.type === selector.type))
        return { ok: false, reason: `anchor.selectors has two of ${selector.type}` };
      selectors.push(selector);
    }
    const point = value.point === undefined ? undefined : readPoint(value.point);
    if (typeof point === "string")
      return { ok: false, reason: point };
    if (selectors.length === 0 && !point)
      return { ok: false, reason: "anchor needs a selector or a point" };
    const anchor = point ? { selectors, point } : { selectors };
    if (new TextEncoder().encode(JSON.stringify(anchor)).length > MAX_ANCHOR_BYTES) {
      return { ok: false, reason: `anchor is larger than ${MAX_ANCHOR_BYTES} bytes; quote less text` };
    }
    return { ok: true, anchor };
  }
  function selectorOf(anchor, type) {
    return anchor.selectors.find((selector) => selector.type === type);
  }
  function describeSpan(text, span) {
    const prefix = text.slice(Math.max(0, span.start - CONTEXT), span.start);
    const suffix = text.slice(span.end, span.end + CONTEXT);
    return [
      { type: "TextQuoteSelector", exact: text.slice(span.start, span.end), ...prefix ? { prefix } : {}, ...suffix ? { suffix } : {} },
      { type: "TextPositionSelector", start: span.start, end: span.end }
    ];
  }
  function collapse(text) {
    let out = "";
    const from = [];
    for (let index = 0;index < text.length; index++) {
      if (/\s/.test(text[index])) {
        if (out.endsWith(" "))
          continue;
        out += " ";
      } else {
        out += text[index];
      }
      from.push(index);
    }
    from.push(text.length);
    return { text: out, from };
  }
  var collapsed = (text) => text.replace(/\s+/g, " ");
  function sharedSuffix(a, b) {
    let length = 0;
    while (length < a.length && length < b.length && a[a.length - 1 - length] === b[b.length - 1 - length])
      length++;
    return length;
  }
  function sharedPrefix(a, b) {
    let length = 0;
    while (length < a.length && length < b.length && a[length] === b[length])
      length++;
    return length;
  }
  function bestMatch(text, quote, exact, near) {
    let best = null;
    for (let at = text.indexOf(exact), seen = 0;at !== -1 && seen < MAX_CANDIDATES; at = text.indexOf(exact, at + 1), seen++) {
      const score = sharedSuffix(text.slice(Math.max(0, at - CONTEXT), at), quote.prefix ?? "") + sharedPrefix(text.slice(at + exact.length, at + exact.length + CONTEXT), quote.suffix ?? "");
      const distance = near === null ? 0 : Math.abs(at - near);
      if (!best || score > best.score || score === best.score && distance < best.distance)
        best = { at, score, distance };
    }
    return best?.at ?? null;
  }
  function locateQuote(text, anchor) {
    const quote = selectorOf(anchor, "TextQuoteSelector");
    if (!quote)
      return null;
    const near = selectorOf(anchor, "TextPositionSelector")?.start ?? null;
    const exact = bestMatch(text, quote, quote.exact, near);
    if (exact !== null)
      return { start: exact, end: exact + quote.exact.length };
    const loose = collapse(text);
    const wanted = collapsed(quote.exact);
    const nearLoose = near === null ? null : loose.from.findIndex((index) => index >= near);
    const at = bestMatch(loose.text, { ...quote, prefix: quote.prefix && collapsed(quote.prefix), suffix: quote.suffix && collapsed(quote.suffix) }, wanted, nearLoose);
    if (at === null)
      return null;
    return { start: loose.from[at], end: loose.from[at + wanted.length - 1] + 1 };
  }

  // src/browser/messages.ts
  var PREFIX = "string-artifacts.";
  var MAX_MESSAGE = 16 * 1024;
  var COMMENT_ID = /^cmt_[\w-]{1,64}$/;
  var MAX_STATE_MESSAGE = 64 * 1024;
  var MAX_DOCUMENT_BYTES = 16 * 1024;
  function readMessage(data, max = MAX_MESSAGE) {
    if (typeof data !== "object" || data === null || Array.isArray(data))
      return null;
    const fields = data;
    if (typeof fields.type !== "string" || !fields.type.startsWith(PREFIX))
      return null;
    try {
      if (JSON.stringify(fields).length > max)
        return null;
    } catch {
      return null;
    }
    return { kind: fields.type.slice(PREFIX.length), data: fields };
  }
  function message(kind, fields = {}) {
    return { ...fields, type: `${PREFIX}${kind}` };
  }

  // src/browser/annotate.ts
  var MAX_QUOTE = 300;
  var MAX_ANCHORS = 500;
  var HIGHLIGHT = "string-artifacts-comment";
  var SKIPPED = "script, style, noscript, template, textarea";
  function indexText() {
    const nodes = [];
    let text = "";
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => node.parentElement?.closest(SKIPPED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
    });
    for (let node = walker.nextNode();node; node = walker.nextNode()) {
      nodes.push({ node, start: text.length });
      text += node.data;
    }
    return { text, nodes };
  }
  function offsetOf(index, container, offset) {
    const direct = index.nodes.find((entry) => entry.node === container);
    if (direct)
      return direct.start + offset;
    const point = document.createRange();
    point.setStart(container, offset);
    return index.nodes.find((entry) => point.comparePoint(entry.node, 0) >= 0)?.start ?? index.text.length;
  }
  function rangeOf(index, span) {
    const length = (entry) => entry.node.data.length;
    const first = index.nodes.find((entry) => span.start >= entry.start && span.start < entry.start + length(entry));
    const last = index.nodes.find((entry) => span.end > entry.start && span.end <= entry.start + length(entry));
    if (!first || !last)
      return null;
    const range = document.createRange();
    range.setStart(first.node, span.start - first.start);
    range.setEnd(last.node, span.end - last.start);
    return range;
  }
  function cssPath(element) {
    const steps = [];
    for (let current = element;current && current !== document.documentElement; current = current.parentElement) {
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
  var onPage = (box) => ({ x: box.left + scrollX, y: box.top + scrollY, width: box.width, height: box.height });
  var pageSize = () => ({ width: Math.max(document.documentElement.scrollWidth, 1), height: Math.max(document.documentElement.scrollHeight, 1) });
  var round = (value) => Math.round(Math.min(Math.max(value, 0), 1) * 1e4) / 1e4;
  function pointAt(x, y) {
    const { width, height } = pageSize();
    return { x: round(x / width), y: round(y / height) };
  }
  function fitting(selectors, point) {
    let candidate = { selectors, point };
    for (let attempt = 0;attempt < 8; attempt++) {
      const parsed = parseAnchor(candidate);
      if (parsed.ok)
        return parsed.anchor;
      const kept = candidate.selectors.filter((selector) => selector.type !== "CssSelector");
      candidate = {
        point,
        selectors: kept.length < candidate.selectors.length ? kept : kept.map((selector) => selector.type === "TextQuoteSelector" ? { ...selector, exact: selector.exact.slice(0, Math.ceil(selector.exact.length / 2)), prefix: selector.prefix?.slice(-16), suffix: undefined } : selector.type === "TextPositionSelector" ? { ...selector, end: selector.start + Math.ceil((selector.end - selector.start) / 2) } : selector)
      };
    }
    return null;
  }
  function start(app) {
    const post = (kind, fields = {}) => window.parent.postMessage(message(kind, fields), app);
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
    let stored = [];
    let placed = [];
    let pinning = false;
    const setPinning = (on) => {
      pinning = on;
      document.documentElement.style.cursor = on ? "crosshair" : "";
    };
    function place(index, id, anchor) {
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
      let element = null;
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
    function draw() {
      const index = indexText();
      placed = stored.map(({ id, anchor }) => place(index, id, anchor));
      for (const old of layer.querySelectorAll(".pin"))
        old.remove();
      placed.forEach((entry, position) => {
        if (!entry.at)
          return;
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
      const registry = CSS.highlights;
      if (registry && typeof Highlight === "function") {
        const ranges = placed.flatMap((entry) => entry.range ? [entry.range] : []);
        registry.set(HIGHLIGHT, new Highlight(...ranges));
      }
      post("anchored", { results: placed.map((entry, position) => ({ id: entry.id, status: entry.status, number: position + 1, rect: entry.rect })) });
    }
    let pending;
    const redraw = () => {
      clearTimeout(pending);
      pending = setTimeout(draw, 150);
    };
    function reportSelection() {
      const selection = getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0)
        return;
      const range = selection.getRangeAt(0);
      if (!document.body.contains(range.commonAncestorContainer))
        return;
      const index = indexText();
      const start = offsetOf(index, range.startContainer, range.startOffset);
      const end = Math.min(offsetOf(index, range.endContainer, range.endOffset), start + MAX_QUOTE);
      if (end <= start || index.text.slice(start, end).trim() === "")
        return;
      const common = range.commonAncestorContainer;
      const element = common instanceof Element ? common : common.parentElement;
      const css = element && cssPath(element);
      const box = onPage(range.getBoundingClientRect());
      const anchor = fitting([...describeSpan(index.text, { start, end }), ...css ? [{ type: "CssSelector", value: css }] : []], pointAt(box.x, box.y));
      if (anchor)
        post("anchor", anchor);
    }
    document.addEventListener("mouseup", () => setTimeout(reportSelection, 0));
    document.addEventListener("keyup", (event) => {
      if (event.shiftKey)
        reportSelection();
    });
    document.addEventListener("click", (event) => {
      if (!pinning || event.composedPath().includes(host))
        return;
      event.preventDefault();
      event.stopPropagation();
      setPinning(false);
      const target = event.target instanceof Element ? event.target : document.body;
      const css = cssPath(target);
      const anchor = fitting(css ? [{ type: "CssSelector", value: css }] : [], pointAt(event.pageX, event.pageY));
      if (anchor)
        post("anchor", anchor);
    }, true);
    document.addEventListener("keydown", (event) => {
      if (pinning && event.key === "Escape")
        setPinning(false);
    });
    window.addEventListener("message", (event) => {
      if (event.source !== window.parent || event.origin !== app)
        return;
      const received = readMessage(event.data);
      if (!received)
        return;
      const { kind, data } = received;
      if (kind === "anchors" && Array.isArray(data.anchors)) {
        stored = data.anchors.slice(0, MAX_ANCHORS).flatMap((entry) => {
          const { id, anchor } = typeof entry === "object" && entry !== null ? entry : {};
          const parsed = parseAnchor(anchor);
          return typeof id === "string" && COMMENT_ID.test(id) && parsed.ok ? [{ id, anchor: parsed.anchor }] : [];
        });
        draw();
      }
      if (kind === "pin")
        setPinning(true);
      if (kind === "focus") {
        const entry = placed.find((candidate) => candidate.id === data.id);
        if (!entry?.at)
          return;
        scrollTo({ top: Math.max(entry.at.y - innerHeight / 3, 0), behavior: "smooth" });
        const pin = [...layer.querySelectorAll(".pin")].find((candidate) => candidate.dataset.id === entry.id);
        pin?.classList.add("flash");
        setTimeout(() => pin?.classList.remove("flash"), 1500);
      }
    });
    addEventListener("resize", redraw);
    addEventListener("load", redraw);
    new ResizeObserver(redraw).observe(document.body);
    post("ready");
  }
  var app = document.currentScript?.dataset.app;
  if (app && window.parent !== window)
    start(app);
})();
