// The viewer page's script in edit mode, public/ui/edit.js once built. It sends what the edit script in the page's
// frame changed to the server, as the signed-in viewer and one call at a time, and drives Undo, Redo and Done: while a
// text is open they step through its typing in the frame, and after a save they undo or redo saved edits, each as a new
// version. Select mode selects parts of the page instead, which Delete removes, each delete a new version too. Messages
// come only from the page's frame, whose origin is opaque, and are checked like any other input.
import { DELETE_TARGETS, DIGEST, EDIT_CONTEXT, EDIT_HANDLE, EDIT_STEPS, historyStep, isEditStep, MAX_EDIT_TEXT, message, readMessage, type DeleteTarget, type EditStep } from "./messages";

/** A save or a delete made here: the frame's handle for it, the version it made, and a save's text before and after. */
type Saved = { handle: string; version: number; text?: { before: string; after: string } };
/** What the frame has selected, and which of Column, Row and Wider apply to it. */
type Selected = { label: string; column: boolean; row: boolean; wider: boolean };
const PICKS = ["column", "row", "wider"] as const;
type Answer = { ok: true; version: number; line?: string; text?: string } | { ok: false; status: number; message: string; review?: string };

// WHY: the frame's own scripts can post saves too, and each one publishes a version.
const MAX_SAVES_A_MINUTE = 30;
const HINT = "Click any text to change it";
const SELECT_HINT = "Click a part of the page to select it";
const NOTICES: Record<string, string> = { too_long: "This text is too long to edit here", cant_delete: "This part can't be deleted here" };
const MAX_LABEL = 80;

function edit(frame: HTMLIFrameElement, bar: HTMLElement, endpoint: string, status: HTMLElement): void {
  const buttons = new Map(EDIT_STEPS.map((step) => [step, bar.querySelector<HTMLButtonElement>(`[data-edit-step="${step}"]`)]));
  const done = bar.querySelector<HTMLAnchorElement>("[data-edit-done]");
  const selectButton = bar.querySelector<HTMLButtonElement>("[data-edit-select]");
  const part = bar.querySelector<HTMLElement>("[data-edit-part]");
  const picks = new Map(PICKS.map((pick) => [pick, bar.querySelector<HTMLButtonElement>(`[data-edit-pick="${pick}"]`)]));
  const remove = bar.querySelector<HTMLButtonElement>("[data-edit-delete]");
  const versionLine = document.querySelector<HTMLElement>("[data-version-line]");
  const saved: Saved[] = [];
  const recent: number[] = [];
  let version = Number(bar.dataset.version);
  /** How many of `saved` are in effect: undo moves it back, redo forward. */
  let applied = 0;
  let local = { open: false, dirty: false, undo: false, redo: false };
  let queue: Promise<void> = Promise.resolve();
  let pending = 0;
  let stale = false;
  let leaving = false;
  let said = "";
  let selecting = false;
  let selected: Selected | null = null;
  // WHY: a frame sandboxed without allow-same-origin has an opaque origin, which accepts no other target.
  const send = (kind: string, fields: Record<string, unknown> = {}) => frame.contentWindow?.postMessage(message(kind, fields), "*");

  function say(text: string, options: { link?: { href: string; label: string }; refused?: boolean } = {}): void {
    const saying = JSON.stringify([text, options]);
    if (saying === said) return;
    said = saying;
    status.replaceChildren(text);
    status.classList.toggle("refused", options.refused === true);
    if (!options.link) return;
    const link = document.createElement("a");
    link.href = options.link.href;
    link.textContent = options.link.label;
    link.target = "_blank";
    status.append(link);
  }

  /** Whether a saved edit is there to undo, or one undone to redo. */
  const canStep = (step: EditStep) => (step === "undo" ? applied > 0 : applied < saved.length);

  function refresh(): void {
    const idle = !stale && pending === 0;
    for (const [step, button] of buttons) if (button) button.disabled = !idle || !(local[step] || (!local.dirty && canStep(step)));
    if (selectButton) selectButton.disabled = stale;
    if (remove) remove.disabled = !idle;
  }

  /** What the bar says while nothing is under way: how to edit, how to select, or what is selected. */
  const idleHint = () => (local.open ? "Enter saves, Esc cancels" : !selecting ? HINT : selected ? selected.label : SELECT_HINT);

  function showSelected(next: Selected | null): void {
    selected = next;
    if (part) part.hidden = next === null;
    for (const [pick, button] of picks) if (button) button.hidden = !next?.[pick];
    if (pending === 0 && !stale) say(idleHint());
  }

  const changes = (made: number) => ({ href: `${location.pathname}?diff=${made - 1}..${made}`, label: "Changes" });

  async function call(fields: Record<string, unknown>): Promise<Answer> {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...fields, expected_version: version })
      });
      const body = (await response.json().catch(() => null)) as {
        version?: unknown;
        line?: unknown;
        text?: unknown;
        pending_review?: { url?: unknown };
        error?: { message?: unknown };
      } | null;
      const review = body?.pending_review?.url;
      if (response.status === 202 && typeof review === "string") return { ok: false, status: 202, message: "Waiting for review", review };
      if (response.ok && Number.isSafeInteger(body?.version)) {
        const { line, text } = body ?? {};
        return { ok: true, version: body?.version as number, ...(typeof line === "string" ? { line } : {}), ...(typeof text === "string" ? { text } : {}) };
      }
      const reason = body?.error?.message;
      return { ok: false, status: response.status, message: typeof reason === "string" ? reason : `Saving failed (${response.status})` };
    } catch {
      return { ok: false, status: 0, message: "Saving failed: the server did not answer" };
    }
  }

  /** Takes the version a save, an undo or a redo made as the page's own, with its line beside the title. */
  function arrived(answer: Extract<Answer, { ok: true }>): void {
    version = answer.version;
    if (answer.line && versionLine) versionLine.textContent = answer.line;
  }

  function refused(answer: Extract<Answer, { ok: false }>): void {
    leaving = false;
    if (answer.review) return say(answer.message, { link: { href: answer.review, label: "Open" } });
    if (answer.status !== 409) return say(answer.message, { refused: true });
    stale = true;
    say("This page changed elsewhere", { link: { href: `${location.pathname}?edit`, label: "Reload" }, refused: true });
  }

  function enqueue(task: () => Promise<void>): void {
    pending++;
    refresh();
    queue = queue
      .then(task)
      .catch(() => say("Saving failed", { refused: true }))
      .finally(() => {
        pending--;
        refresh();
      });
  }

  function withinRate(): boolean {
    const now = Date.now();
    while (recent.length > 0 && now - recent[0] > 60_000) recent.shift();
    if (recent.length >= MAX_SAVES_A_MINUTE) {
      say("Too many saves; wait a minute", { refused: true });
      return false;
    }
    recent.push(now);
    return true;
  }

  /** Sends a delete the frame described to the server; the frame takes the part out once it is saved. */
  function deletePart(data: Record<string, unknown>): void {
    const { handle, delete: target, tag, digest, preceding, following, occurrence, count, column, rows } = data;
    if (typeof handle !== "string" || !EDIT_HANDLE.test(handle)) return;
    const wellFormed =
      DELETE_TARGETS.includes(target as DeleteTarget) && typeof tag === "string" && typeof digest === "string" && DIGEST.test(digest) &&
      typeof preceding === "string" && typeof following === "string" && preceding.length <= EDIT_CONTEXT && following.length <= EDIT_CONTEXT &&
      Number.isSafeInteger(occurrence) && Number.isSafeInteger(count) && (target !== "column" || (Number.isSafeInteger(column) && Number.isSafeInteger(rows)));
    if (!wellFormed || stale || !withinRate()) {
      send("edit.refused", { handle });
      return;
    }
    enqueue(async () => {
      if (stale) return void send("edit.refused", { handle });
      say("Deleting…");
      const answer = await call({ delete: target, tag, digest, preceding, following, occurrence, count, ...(target === "column" ? { column, rows } : {}) });
      if (!answer.ok) {
        send("edit.refused", { handle });
        return refused(answer);
      }
      arrived(answer);
      saved.length = applied;
      applied = saved.push({ handle, version });
      selected = null;
      if (part) part.hidden = true;
      send("edit.removed", { handle });
      say(`Deleted as v${version}`, { link: changes(version) });
    });
  }

  function save(data: Record<string, unknown>): void {
    const { handle, text, replace_with: replaceWith, preceding, following, occurrence, count } = data;
    if (typeof handle !== "string" || !EDIT_HANDLE.test(handle) || typeof text !== "string" || typeof replaceWith !== "string") return;
    if (text.length > MAX_EDIT_TEXT || replaceWith.length > MAX_EDIT_TEXT || !Number.isSafeInteger(occurrence) || !Number.isSafeInteger(count)) return;
    if (typeof preceding !== "string" || typeof following !== "string" || preceding.length > EDIT_CONTEXT || following.length > EDIT_CONTEXT) return;
    if (stale || !withinRate()) {
      leaving = false;
      send("edit.refused", { handle });
      return;
    }
    enqueue(async () => {
      if (stale) return void send("edit.refused", { handle });
      say("Saving…");
      const answer = await call({ text, replace_with: replaceWith, preceding, following, occurrence, count });
      if (!answer.ok) {
        send("edit.refused", { handle });
        return refused(answer);
      }
      arrived(answer);
      const after = answer.text ?? replaceWith;
      saved.length = applied;
      applied = saved.push({ handle, version, text: { before: text, after } });
      send("edit.saved", { handle, text: after });
      say(`Saved as v${version}`, { link: changes(version) });
    });
  }

  /** Undoes the last saved edit still in effect, or redoes the last one undone, while nothing else is under way. */
  function stepSaved(step: EditStep): void {
    if (stale || pending > 0 || !canStep(step) || !withinRate()) return;
    const back = step === "undo";
    enqueue(async () => {
      const target = saved[back ? applied - 1 : applied];
      send("edit.hold", { on: true });
      say(back ? "Undoing…" : "Redoing…");
      const answer = await call({ step, edit: target.version });
      send("edit.hold", { on: false });
      if (!answer.ok) return refused(answer);
      arrived(answer);
      applied += back ? -1 : 1;
      send("edit.apply", target.text ? { handle: target.handle, text: back ? target.text.before : target.text.after } : { handle: target.handle, present: back });
      say(`${back ? "Undone" : "Redone"} as v${version}`, { link: changes(version) });
    });
  }

  const ask = (step: EditStep) => send("edit.step", { step });

  window.addEventListener("message", (event) => {
    if (event.source !== frame.contentWindow || event.origin !== "null") return;
    const received = readMessage(event.data);
    if (!received) return;
    const { kind, data } = received;
    if (kind === "edit.ready") {
      say(idleHint());
      refresh();
    }
    if (kind === "edit.state") {
      local = { open: data.open === true, dirty: data.dirty === true, undo: data.undo === true, redo: data.redo === true };
      if (pending === 0 && !stale) say(idleHint());
      refresh();
    }
    if (kind === "edit.selected" && selecting && (data.label !== null || selected !== null)) {
      const label = typeof data.label === "string" ? data.label.slice(0, MAX_LABEL) : null;
      showSelected(label ? { label, column: data.column === true, row: data.row === true, wider: data.wider === true } : null);
    }
    if (kind === "edit.commit") save(data);
    if (kind === "edit.remove" && selecting) deletePart(data);
    if (kind === "edit.history" && isEditStep(data.step)) stepSaved(data.step);
    if (kind === "edit.notice" && typeof data.code === "string" && Object.hasOwn(NOTICES, data.code)) {
      leaving = false;
      say(NOTICES[data.code], { refused: true });
    }
    // The text an undo or redo changed is no longer on the page, so show the page as the server has it.
    if (kind === "edit.lost") location.replace(`${location.pathname}?edit`);
    if (kind === "edit.flushed" && leaving && done) {
      void queue.then(() => {
        if (leaving) location.assign(done.href);
      });
    }
  });

  const mac = /Mac|iPhone|iPad/.test(navigator.userAgent);
  const keys: Record<EditStep, string> = { undo: mac ? "⌘Z" : "Ctrl+Z", redo: mac ? "⇧⌘Z" : "Ctrl+Shift+Z" };
  for (const [step, button] of buttons) {
    if (!button) continue;
    button.title = `${step === "undo" ? "Undo" : "Redo"} (${keys[step]})`;
    button.addEventListener("click", () => ask(step));
  }
  selectButton?.addEventListener("click", () => {
    selecting = !selecting;
    selectButton.setAttribute("aria-pressed", String(selecting));
    send("edit.mode", { select: selecting });
    showSelected(null);
  });
  for (const [pick, button] of picks) button?.addEventListener("click", () => send("edit.select", { to: pick }));
  remove?.addEventListener("click", () => send("edit.delete"));
  document.addEventListener("keydown", (event) => {
    const asked = historyStep(event);
    if (asked) {
      event.preventDefault();
      return ask(asked);
    }
    if (!selected || (event.key !== "Delete" && event.key !== "Backspace" && event.key !== "Escape")) return;
    event.preventDefault();
    if (event.key === "Escape") send("edit.select", { to: "none" });
    else send("edit.delete");
  });
  done?.addEventListener("click", (event) => {
    if (!local.dirty && pending === 0) return;
    event.preventDefault();
    leaving = true;
    send("edit.flush");
  });
  window.addEventListener("beforeunload", (event) => {
    if (!leaving && (local.dirty || pending > 0)) event.preventDefault();
  });
  // The frame may have loaded first, its ready message then gone unheard, so ask again.
  say("Loading…");
  send("edit.hello");
  refresh();
}

function start(): void {
  const frame = document.querySelector<HTMLIFrameElement>("iframe.frame");
  const bar = document.querySelector<HTMLElement>("[data-edit]");
  const endpoint = bar?.dataset.endpoint;
  const status = bar?.querySelector<HTMLElement>("[data-edit-status]");
  if (frame && bar && endpoint && status) edit(frame, bar, endpoint, status);
}

start();
