// Built from src/browser/viewer.ts by `bun run build:browser`; edit that file, not this one.
(() => {
  // src/browser/anchor.ts
  var MAX_ANCHOR_BYTES = 1024;
  var MAX_CSS = 512;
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

  // src/browser/messages.ts
  var PREFIX = "string-artifacts.";
  var MAX_MESSAGE = 16 * 1024;
  var COMMENT_ID = /^cmt_[\w-]{1,64}$/;
  var STATUSES = ["anchored", "orphaned"];
  var MAX_STATE_MESSAGE = 64 * 1024;
  var MAX_DOCUMENT_BYTES = 16 * 1024;
  var STATE_OPS = ["info", "list", "get", "set", "add", "delete", "changes"];
  var CALL_ID = /^[\w-]{1,64}$/;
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

  // src/browser/viewer.ts
  var WHERE = { anchored: "On the page", orphaned: "Its text is not on this version" };
  var MAX_CALLS_AT_ONCE = 8;
  function copyButtons() {
    for (const button of document.querySelectorAll("button[data-copy]")) {
      const field = document.getElementById(button.dataset.copy ?? "");
      if (!(field instanceof HTMLInputElement))
        continue;
      button.hidden = false;
      button.addEventListener("click", () => {
        field.select();
        navigator.clipboard?.writeText(field.value).then(() => {
          button.textContent = "Copied";
          setTimeout(() => button.textContent = "Copy", 1500);
        }, () => {
          return;
        });
      });
    }
  }
  var sender = (frame) => (kind, fields = {}) => frame.contentWindow?.postMessage(message(kind, fields), "*");
  function annotate(frame, panel) {
    const field = panel.querySelector("[data-anchor-field]");
    const preview = panel.querySelector(".anchor-preview");
    const previewText = panel.querySelector("[data-anchor-text]");
    const pin = panel.querySelector("[data-pin]");
    const threads = () => [...panel.querySelectorAll("li.thread[data-comment-id]")];
    const thread = (id) => typeof id === "string" && COMMENT_ID.test(id) ? threads().find((item) => item.dataset.commentId === id) : undefined;
    const send = sender(frame);
    const anchors = () => threads().flatMap((item) => {
      try {
        const parsed = parseAnchor(JSON.parse(item.dataset.anchor ?? "null"));
        return parsed.ok ? [{ id: item.dataset.commentId, anchor: parsed.anchor }] : [];
      } catch {
        return [];
      }
    });
    const setAnchor = (value, text) => {
      if (!field || !preview || !previewText)
        return;
      field.value = value;
      previewText.textContent = text;
      preview.hidden = value === "";
    };
    window.addEventListener("message", (event) => {
      if (event.source !== frame.contentWindow || event.origin !== "null")
        return;
      const received = readMessage(event.data);
      if (!received)
        return;
      const { kind, data } = received;
      if (kind === "ready")
        send("anchors", { anchors: anchors() });
      if (kind === "anchor" && field) {
        const parsed = parseAnchor({ selectors: data.selectors, ...data.point === undefined ? {} : { point: data.point } });
        if (!parsed.ok)
          return;
        const quote = selectorOf(parsed.anchor, "TextQuoteSelector")?.exact;
        setAnchor(JSON.stringify(parsed.anchor), quote ? `On “${quote.length > 80 ? `${quote.slice(0, 80)}…` : quote}”` : "On a spot on the page");
        if (pin)
          pin.textContent = "Pin to a spot";
        panel.querySelector(".comment-new textarea")?.focus();
      }
      if (kind === "anchored" && Array.isArray(data.results)) {
        for (const result of data.results.slice(0, 500)) {
          if (typeof result !== "object" || result === null)
            continue;
          const { id, status, number } = result;
          const item = thread(id);
          if (!item || !STATUSES.includes(status))
            continue;
          item.dataset.anchored = status;
          let where = item.querySelector(".where");
          if (!where) {
            where = document.createElement("p");
            where.className = "where";
            item.prepend(where);
          }
          where.textContent = status === "anchored" && Number.isSafeInteger(number) ? `${WHERE.anchored}: pin ${number}` : WHERE[status];
        }
      }
      if (kind === "select") {
        const item = thread(data.id);
        if (!item)
          return;
        item.scrollIntoView({ block: "nearest", behavior: "smooth" });
        item.classList.add("flash");
        setTimeout(() => item.classList.remove("flash"), 1500);
      }
    });
    panel.querySelector("[data-anchor-clear]")?.addEventListener("click", () => setAnchor("", ""));
    if (pin) {
      pin.hidden = false;
      pin.addEventListener("click", () => {
        pin.textContent = "Click a spot on the page…";
        send("pin");
      });
    }
    panel.addEventListener("click", (event) => {
      const target = event.target;
      if (!target?.closest("blockquote, .where"))
        return;
      const item = target.closest("li.thread[data-anchor]");
      if (item)
        send("focus", { id: item.dataset.commentId });
    });
    send("anchors", { anchors: anchors() });
  }
  function bridgeState(frame, endpoint, key) {
    let calls = 0;
    window.addEventListener("message", (event) => {
      if (event.source !== frame.contentWindow || event.origin !== "null")
        return;
      const posted = typeof event.data === "object" && event.data !== null ? event.data : {};
      const call = posted.call;
      if (posted.type !== `${PREFIX}state` || posted.key !== key || typeof call !== "string" || !CALL_ID.test(call) || event.ports.length !== 1)
        return;
      const port = event.ports[0];
      const answer = (call, fields) => {
        port.postMessage(message("state.result", { ...fields, call }));
        port.close();
      };
      const failed = (call, status, text) => answer(call, { ok: false, error: { status, message: text } });
      const received = readMessage(posted, MAX_STATE_MESSAGE);
      if (!received)
        return failed(call, 413, `A saved-state call is at most ${MAX_STATE_MESSAGE / 1024} KB`);
      const { op, scope, collection, id, data, expected_version, limit, cursor } = received.data;
      if (!STATE_OPS.includes(op))
        return failed(call, 400, `op must be one of ${STATE_OPS.join(", ")}`);
      if (calls >= MAX_CALLS_AT_ONCE)
        return failed(call, 429, "Too many saved-state calls at once; wait for one to finish");
      calls++;
      fetch(endpoint, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op, scope, collection, id, data, expected_version, limit, cursor })
      }).then(async (response) => {
        const body = await response.json().catch(() => null);
        if (response.ok)
          return answer(call, { ok: true, result: body });
        failed(call, response.status, typeof body?.error?.message === "string" ? body.error.message : `Saving failed (${response.status})`);
      }).catch(() => failed(call, 0, "Saving failed: the server did not answer")).finally(() => calls--);
    });
  }
  async function copyFrom(href) {
    const text = fetch(href, { credentials: "same-origin", redirect: "error" }).then((response) => {
      if (!response.ok)
        throw new Error(`Copying failed (${response.status})`);
      return response.text();
    });
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((value) => new Blob([value], { type: "text/plain" })) })]);
    } catch {
      await navigator.clipboard.writeText(await text);
    }
  }
  function copySource(link) {
    const label = link.dataset.tip ?? "";
    const status = document.createElement("span");
    status.className = "sr";
    status.setAttribute("aria-live", "polite");
    document.body.append(status);
    let reset;
    const say = (text) => {
      link.dataset.tip = text;
      status.textContent = text;
      link.setAttribute("data-tip-on", "");
      clearTimeout(reset);
      reset = setTimeout(() => {
        link.dataset.tip = label;
        status.textContent = "";
        link.removeAttribute("data-tip-on");
      }, 1500);
    };
    link.addEventListener("click", (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
        return;
      event.preventDefault();
      copyFrom(link.href).then(() => say("Copied"), () => say("Couldn't copy"));
    });
  }
  function start() {
    const copy = document.querySelector("a[data-copy-source]");
    if (copy)
      copySource(copy);
    const frame = document.querySelector("iframe.frame");
    if (!frame)
      return;
    const panel = document.getElementById("comments");
    if (panel)
      annotate(frame, panel);
    if (frame.dataset.state && frame.dataset.stateKey)
      bridgeState(frame, frame.dataset.state, frame.dataset.stateKey);
  }
  copyButtons();
  start();
})();
