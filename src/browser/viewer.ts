// The viewer page's one script, public/ui/viewer.js once built. The comments panel works without it;
// with it, a selection or a pinned spot in the page fills the new comment's anchor, and each thread says
// where it sits on the version in view. It also carries the page's saved-state calls to the server, as the
// signed-in viewer, and makes Copy contents copy rather than open the source. Messages come only from the
// page's frame, whose origin is opaque. It also shows the Copy buttons beside the Links panel's addresses and passwords.
import { parseAnchor, selectorOf } from "./anchor";
import { CALL_ID, COMMENT_ID, MAX_STATE_MESSAGE, message, PREFIX, readMessage, STATE_OPS, STATUSES, type StateOp, type Status } from "./messages";

const WHERE: Record<Status, string> = { anchored: "On the page", orphaned: "Its text is not on this version" };
// WHY: a page can post as fast as it likes, and every call it makes is the viewer's.
const MAX_CALLS_AT_ONCE = 8;

/** Each button names the field it copies; without the script the fields stay there to copy by hand. */
function copyButtons(): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-copy]")) {
    const field = document.getElementById(button.dataset.copy ?? "");
    if (!(field instanceof HTMLInputElement)) continue;
    button.hidden = false;
    button.addEventListener("click", () => {
      field.select();
      navigator.clipboard?.writeText(field.value).then(
        () => {
          button.textContent = "Copied";
          setTimeout(() => (button.textContent = "Copy"), 1500);
        },
        () => undefined
      );
    });
  }
}

// WHY: a frame sandboxed without allow-same-origin has an opaque origin, which accepts no other target.
const sender = (frame: HTMLIFrameElement) => (kind: string, fields: Record<string, unknown> = {}) => frame.contentWindow?.postMessage(message(kind, fields), "*");

function annotate(frame: HTMLIFrameElement, panel: HTMLElement): void {
  const field = panel.querySelector<HTMLInputElement>("[data-anchor-field]");
  const preview = panel.querySelector<HTMLElement>(".anchor-preview");
  const previewText = panel.querySelector<HTMLElement>("[data-anchor-text]");
  const pin = panel.querySelector<HTMLButtonElement>("[data-pin]");
  const threads = () => [...panel.querySelectorAll<HTMLElement>("li.thread[data-comment-id]")];
  const thread = (id: unknown) => (typeof id === "string" && COMMENT_ID.test(id) ? threads().find((item) => item.dataset.commentId === id) : undefined);
  const send = sender(frame);

  const anchors = () =>
    threads().flatMap((item) => {
      try {
        const parsed = parseAnchor(JSON.parse(item.dataset.anchor ?? "null"));
        return parsed.ok ? [{ id: item.dataset.commentId, anchor: parsed.anchor }] : [];
      } catch {
        return [];
      }
    });

  const setAnchor = (value: string, text: string) => {
    if (!field || !preview || !previewText) return;
    field.value = value;
    previewText.textContent = text;
    preview.hidden = value === "";
  };

  window.addEventListener("message", (event) => {
    if (event.source !== frame.contentWindow || event.origin !== "null") return;
    const received = readMessage(event.data);
    if (!received) return;
    const { kind, data } = received;
    if (kind === "ready") send("anchors", { anchors: anchors() });
    if (kind === "anchor" && field) {
      const parsed = parseAnchor({ selectors: data.selectors, ...(data.point === undefined ? {} : { point: data.point }) });
      if (!parsed.ok) return;
      const quote = selectorOf(parsed.anchor, "TextQuoteSelector")?.exact;
      setAnchor(JSON.stringify(parsed.anchor), quote ? `On “${quote.length > 80 ? `${quote.slice(0, 80)}…` : quote}”` : "On a spot on the page");
      if (pin) pin.textContent = "Pin to a spot";
      panel.querySelector<HTMLTextAreaElement>(".comment-new textarea")?.focus();
    }
    if (kind === "anchored" && Array.isArray(data.results)) {
      for (const result of data.results.slice(0, 500)) {
        if (typeof result !== "object" || result === null) continue;
        const { id, status, number } = result as Record<string, unknown>;
        const item = thread(id);
        if (!item || !STATUSES.includes(status as Status)) continue;
        item.dataset.anchored = status as Status;
        let where = item.querySelector<HTMLElement>(".where");
        if (!where) {
          where = document.createElement("p");
          where.className = "where";
          item.prepend(where);
        }
        where.textContent = status === "anchored" && Number.isSafeInteger(number) ? `${WHERE.anchored}: pin ${number}` : WHERE[status as Status];
      }
    }
    if (kind === "select") {
      const item = thread(data.id);
      if (!item) return;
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
    const target = event.target as Element | null;
    if (!target?.closest("blockquote, .where")) return;
    const item = target.closest<HTMLElement>("li.thread[data-anchor]");
    if (item) send("focus", { id: item.dataset.commentId });
  });
  // The frame may have loaded first; its ready message then went unheard, so offer the anchors now too.
  send("anchors", { anchors: anchors() });
}

/**
 * Carries each saved-state call the page posts to `endpoint`, the address the server gave this page for the
 * artifact it shows, and posts the answer back under the call's id. The server decides every call; nothing here
 * widens what the page may do, and the page never picks the artifact.
 */
function bridgeState(frame: HTMLIFrameElement, endpoint: string, key: string): void {
  let calls = 0;

  window.addEventListener("message", (event) => {
    if (event.source !== frame.contentWindow || event.origin !== "null") return;
    const posted = (typeof event.data === "object" && event.data !== null ? event.data : {}) as Record<string, unknown>;
    const call = posted.call;
    if (posted.type !== `${PREFIX}state` || posted.key !== key || typeof call !== "string" || !CALL_ID.test(call) || event.ports.length !== 1) return;
    // WHY: a transferred port belongs to the calling document; navigating the frame cannot receive its pending reply.
    const port = event.ports[0];
    const answer = (call: string, fields: Record<string, unknown>) => {
      port.postMessage(message("state.result", { ...fields, call }));
      port.close();
    };
    const failed = (call: string, status: number, text: string) => answer(call, { ok: false, error: { status, message: text } });
    // A call this page cannot carry is answered at once, so the page's promise never waits out its timeout.
    const received = readMessage(posted, MAX_STATE_MESSAGE);
    if (!received) return failed(call, 413, `A saved-state call is at most ${MAX_STATE_MESSAGE / 1024} KB`);
    const { op, scope, collection, id, data, expected_version, limit, cursor } = received.data;
    if (!STATE_OPS.includes(op as StateOp)) return failed(call, 400, `op must be one of ${STATE_OPS.join(", ")}`);
    if (calls >= MAX_CALLS_AT_ONCE) return failed(call, 429, "Too many saved-state calls at once; wait for one to finish");
    calls++;
    fetch(endpoint, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op, scope, collection, id, data, expected_version, limit, cursor })
    })
      .then(async (response) => {
        const body = (await response.json().catch(() => null)) as { error?: { message?: unknown } } | null;
        if (response.ok) return answer(call, { ok: true, result: body });
        failed(call, response.status, typeof body?.error?.message === "string" ? body.error.message : `Saving failed (${response.status})`);
      })
      .catch(() => failed(call, 0, "Saving failed: the server did not answer"))
      .finally(() => calls--);
  });
}

/** The text at `href`, onto the clipboard. Safari writes only within the click, so the text goes in as a promise where ClipboardItem takes one. */
async function copyFrom(href: string): Promise<void> {
  const text = fetch(href, { credentials: "same-origin", redirect: "error" }).then((response) => {
    if (!response.ok) throw new Error(`Copying failed (${response.status})`);
    return response.text();
  });
  try {
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((value) => new Blob([value], { type: "text/plain" })) })]);
  } catch {
    await navigator.clipboard.writeText(await text);
  }
}

/** Copy contents opens the source in a new tab without this script; with it a plain click copies, and the tip says how that went. */
function copySource(link: HTMLAnchorElement): void {
  const label = link.dataset.tip ?? "";
  const status = document.createElement("span");
  status.className = "sr";
  status.setAttribute("aria-live", "polite");
  document.body.append(status);
  let reset: ReturnType<typeof setTimeout> | undefined;
  const say = (text: string) => {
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
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    copyFrom(link.href).then(
      () => say("Copied"),
      () => say("Couldn't copy")
    );
  });
}

function start(): void {
  const copy = document.querySelector<HTMLAnchorElement>("a[data-copy-source]");
  if (copy) copySource(copy);
  const frame = document.querySelector<HTMLIFrameElement>("iframe.frame");
  if (!frame) return;
  const panel = document.getElementById("comments");
  if (panel) annotate(frame, panel);
  if (frame.dataset.state && frame.dataset.stateKey) bridgeState(frame, frame.dataset.state, frame.dataset.stateKey);
}

copyButtons();
start();
