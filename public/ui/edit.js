// Built from src/browser/edit_page.ts by `bun run build:browser`; edit that file, not this one.
(() => {
  // src/browser/messages.ts
  var PREFIX = "string-artifacts.";
  var MAX_MESSAGE = 16 * 1024;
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
  var MAX_EDIT_TEXT = 3000;
  var EDIT_CONTEXT = 200;
  var EDIT_HANDLE = /^[td]\d{1,9}$/;
  var EDIT_STEPS = ["undo", "redo"];
  var DELETE_TARGETS = ["element", "row", "column"];
  var DIGEST = /^[\da-f]{64}$/;
  var isEditStep = (value) => EDIT_STEPS.includes(value);
  function historyStep(event) {
    const key = event.key.toLowerCase();
    if (!(event.metaKey || event.ctrlKey) || event.altKey || key !== "z" && key !== "y")
      return null;
    return key === "y" || event.shiftKey ? "redo" : "undo";
  }

  // src/browser/edit_page.ts
  var PICKS = ["column", "row", "wider"];
  var MAX_SAVES_A_MINUTE = 30;
  var HINT = "Click any text to change it";
  var SELECT_HINT = "Click a part of the page to select it";
  var NOTICES = { too_long: "This text is too long to edit here", cant_delete: "This part can't be deleted here" };
  var MAX_LABEL = 80;
  function edit(frame, bar, endpoint, status) {
    const buttons = new Map(EDIT_STEPS.map((step) => [step, bar.querySelector(`[data-edit-step="${step}"]`)]));
    const done = bar.querySelector("[data-edit-done]");
    const selectButton = bar.querySelector("[data-edit-select]");
    const part = bar.querySelector("[data-edit-part]");
    const picks = new Map(PICKS.map((pick) => [pick, bar.querySelector(`[data-edit-pick="${pick}"]`)]));
    const remove = bar.querySelector("[data-edit-delete]");
    const versionLine = document.querySelector("[data-version-line]");
    const saved = [];
    const recent = [];
    let version = Number(bar.dataset.version);
    let applied = 0;
    let local = { open: false, dirty: false, undo: false, redo: false };
    let queue = Promise.resolve();
    let pending = 0;
    let stale = false;
    let leaving = false;
    let said = "";
    let selecting = false;
    let selected = null;
    const send = (kind, fields = {}) => frame.contentWindow?.postMessage(message(kind, fields), "*");
    function say(text, options = {}) {
      const saying = JSON.stringify([text, options]);
      if (saying === said)
        return;
      said = saying;
      status.replaceChildren(text);
      status.classList.toggle("refused", options.refused === true);
      if (!options.link)
        return;
      const link = document.createElement("a");
      link.href = options.link.href;
      link.textContent = options.link.label;
      link.target = "_blank";
      status.append(link);
    }
    const canStep = (step) => step === "undo" ? applied > 0 : applied < saved.length;
    function refresh() {
      const idle = !stale && pending === 0;
      for (const [step, button] of buttons)
        if (button)
          button.disabled = !idle || !(local[step] || !local.dirty && canStep(step));
      if (selectButton)
        selectButton.disabled = stale;
      if (remove)
        remove.disabled = !idle;
    }
    const idleHint = () => local.open ? "Enter saves, Esc cancels" : !selecting ? HINT : selected ? selected.label : SELECT_HINT;
    function showSelected(next) {
      selected = next;
      if (part)
        part.hidden = next === null;
      for (const [pick, button] of picks)
        if (button)
          button.hidden = !next?.[pick];
      if (pending === 0 && !stale)
        say(idleHint());
    }
    const changes = (made) => ({ href: `${location.pathname}?diff=${made - 1}..${made}`, label: "Changes" });
    async function call(fields) {
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...fields, expected_version: version })
        });
        const body = await response.json().catch(() => null);
        const review = body?.pending_review?.url;
        if (response.status === 202 && typeof review === "string")
          return { ok: false, status: 202, message: "Waiting for review", review };
        if (response.ok && Number.isSafeInteger(body?.version)) {
          const { line, text } = body ?? {};
          return { ok: true, version: body?.version, ...typeof line === "string" ? { line } : {}, ...typeof text === "string" ? { text } : {} };
        }
        const reason = body?.error?.message;
        return { ok: false, status: response.status, message: typeof reason === "string" ? reason : `Saving failed (${response.status})` };
      } catch {
        return { ok: false, status: 0, message: "Saving failed: the server did not answer" };
      }
    }
    function arrived(answer) {
      version = answer.version;
      if (answer.line && versionLine)
        versionLine.textContent = answer.line;
    }
    function refused(answer) {
      leaving = false;
      if (answer.review)
        return say(answer.message, { link: { href: answer.review, label: "Open" } });
      if (answer.status !== 409)
        return say(answer.message, { refused: true });
      stale = true;
      say("This page changed elsewhere", { link: { href: `${location.pathname}?edit`, label: "Reload" }, refused: true });
    }
    function enqueue(task) {
      pending++;
      refresh();
      queue = queue.then(task).catch(() => say("Saving failed", { refused: true })).finally(() => {
        pending--;
        refresh();
      });
    }
    function withinRate() {
      const now = Date.now();
      while (recent.length > 0 && now - recent[0] > 60000)
        recent.shift();
      if (recent.length >= MAX_SAVES_A_MINUTE) {
        say("Too many saves; wait a minute", { refused: true });
        return false;
      }
      recent.push(now);
      return true;
    }
    function deletePart(data) {
      const { handle, delete: target, tag, digest, preceding, following, occurrence, count, column, rows } = data;
      if (typeof handle !== "string" || !EDIT_HANDLE.test(handle))
        return;
      const wellFormed = DELETE_TARGETS.includes(target) && typeof tag === "string" && typeof digest === "string" && DIGEST.test(digest) && typeof preceding === "string" && typeof following === "string" && preceding.length <= EDIT_CONTEXT && following.length <= EDIT_CONTEXT && Number.isSafeInteger(occurrence) && Number.isSafeInteger(count) && (target !== "column" || Number.isSafeInteger(column) && Number.isSafeInteger(rows));
      if (!wellFormed || stale || !withinRate()) {
        send("edit.refused", { handle });
        return;
      }
      enqueue(async () => {
        if (stale)
          return void send("edit.refused", { handle });
        say("Deleting…");
        const answer = await call({ delete: target, tag, digest, preceding, following, occurrence, count, ...target === "column" ? { column, rows } : {} });
        if (!answer.ok) {
          send("edit.refused", { handle });
          return refused(answer);
        }
        arrived(answer);
        saved.length = applied;
        applied = saved.push({ handle, version });
        selected = null;
        if (part)
          part.hidden = true;
        send("edit.removed", { handle });
        say(`Deleted as v${version}`, { link: changes(version) });
      });
    }
    function save(data) {
      const { handle, text, replace_with: replaceWith, preceding, following, occurrence, count } = data;
      if (typeof handle !== "string" || !EDIT_HANDLE.test(handle) || typeof text !== "string" || typeof replaceWith !== "string")
        return;
      if (text.length > MAX_EDIT_TEXT || replaceWith.length > MAX_EDIT_TEXT || !Number.isSafeInteger(occurrence) || !Number.isSafeInteger(count))
        return;
      if (typeof preceding !== "string" || typeof following !== "string" || preceding.length > EDIT_CONTEXT || following.length > EDIT_CONTEXT)
        return;
      if (stale || !withinRate()) {
        leaving = false;
        send("edit.refused", { handle });
        return;
      }
      enqueue(async () => {
        if (stale)
          return void send("edit.refused", { handle });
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
    function stepSaved(step) {
      if (stale || pending > 0 || !canStep(step) || !withinRate())
        return;
      const back = step === "undo";
      enqueue(async () => {
        const target = saved[back ? applied - 1 : applied];
        send("edit.hold", { on: true });
        say(back ? "Undoing…" : "Redoing…");
        const answer = await call({ step, edit: target.version });
        send("edit.hold", { on: false });
        if (!answer.ok)
          return refused(answer);
        arrived(answer);
        applied += back ? -1 : 1;
        send("edit.apply", target.text ? { handle: target.handle, text: back ? target.text.before : target.text.after } : { handle: target.handle, present: back });
        say(`${back ? "Undone" : "Redone"} as v${version}`, { link: changes(version) });
      });
    }
    const ask = (step) => send("edit.step", { step });
    window.addEventListener("message", (event) => {
      if (event.source !== frame.contentWindow || event.origin !== "null")
        return;
      const received = readMessage(event.data);
      if (!received)
        return;
      const { kind, data } = received;
      if (kind === "edit.ready") {
        say(idleHint());
        refresh();
      }
      if (kind === "edit.state") {
        local = { open: data.open === true, dirty: data.dirty === true, undo: data.undo === true, redo: data.redo === true };
        if (pending === 0 && !stale)
          say(idleHint());
        refresh();
      }
      if (kind === "edit.selected" && selecting && (data.label !== null || selected !== null)) {
        const label = typeof data.label === "string" ? data.label.slice(0, MAX_LABEL) : null;
        showSelected(label ? { label, column: data.column === true, row: data.row === true, wider: data.wider === true } : null);
      }
      if (kind === "edit.commit")
        save(data);
      if (kind === "edit.remove" && selecting)
        deletePart(data);
      if (kind === "edit.history" && isEditStep(data.step))
        stepSaved(data.step);
      if (kind === "edit.notice" && typeof data.code === "string" && Object.hasOwn(NOTICES, data.code)) {
        leaving = false;
        say(NOTICES[data.code], { refused: true });
      }
      if (kind === "edit.lost")
        location.replace(`${location.pathname}?edit`);
      if (kind === "edit.flushed" && leaving && done) {
        queue.then(() => {
          if (leaving)
            location.assign(done.href);
        });
      }
    });
    const mac = /Mac|iPhone|iPad/.test(navigator.userAgent);
    const keys = { undo: mac ? "⌘Z" : "Ctrl+Z", redo: mac ? "⇧⌘Z" : "Ctrl+Shift+Z" };
    for (const [step, button] of buttons) {
      if (!button)
        continue;
      button.title = `${step === "undo" ? "Undo" : "Redo"} (${keys[step]})`;
      button.addEventListener("click", () => ask(step));
    }
    selectButton?.addEventListener("click", () => {
      selecting = !selecting;
      selectButton.setAttribute("aria-pressed", String(selecting));
      send("edit.mode", { select: selecting });
      showSelected(null);
    });
    for (const [pick, button] of picks)
      button?.addEventListener("click", () => send("edit.select", { to: pick }));
    remove?.addEventListener("click", () => send("edit.delete"));
    document.addEventListener("keydown", (event) => {
      const asked = historyStep(event);
      if (asked) {
        event.preventDefault();
        return ask(asked);
      }
      if (!selected || event.key !== "Delete" && event.key !== "Backspace" && event.key !== "Escape")
        return;
      event.preventDefault();
      if (event.key === "Escape")
        send("edit.select", { to: "none" });
      else
        send("edit.delete");
    });
    done?.addEventListener("click", (event) => {
      if (!local.dirty && pending === 0)
        return;
      event.preventDefault();
      leaving = true;
      send("edit.flush");
    });
    window.addEventListener("beforeunload", (event) => {
      if (!leaving && (local.dirty || pending > 0))
        event.preventDefault();
    });
    say("Loading…");
    send("edit.hello");
    refresh();
  }
  function start() {
    const frame = document.querySelector("iframe.frame");
    const bar = document.querySelector("[data-edit]");
    const endpoint = bar?.dataset.endpoint;
    const status = bar?.querySelector("[data-edit-status]");
    if (frame && bar && endpoint && status)
      edit(frame, bar, endpoint, status);
  }
  start();
})();
