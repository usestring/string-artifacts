// Built from src/browser/state.ts by `bun run build:browser`; edit that file, not this one.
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

  // src/browser/bridge.ts
  var TIMEOUT_MS = 30000;
  var MAX_ANSWER = 8 * 1024 * 1024;

  class StateError extends Error {
    status;
    constructor(status, message) {
      super(message);
      this.status = status;
      this.name = "StateError";
    }
  }
  function json(value) {
    try {
      return JSON.stringify(value);
    } catch {
      return;
    }
  }
  function refusal(posted, data) {
    const document2 = data && json(data.value);
    if (data && document2 === undefined)
      return new StateError(400, "data must be a JSON value");
    if (document2 && new TextEncoder().encode(document2).length > MAX_DOCUMENT_BYTES)
      return new StateError(413, `A document is at most ${MAX_DOCUMENT_BYTES / 1024} KB of JSON`);
    const whole = json(posted);
    if (whole === undefined)
      return new StateError(400, "A saved-state call takes JSON values only");
    return whole.length > MAX_STATE_MESSAGE ? new StateError(413, `A saved-state call is at most ${MAX_STATE_MESSAGE / 1024} KB`) : null;
  }
  var callID = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  function bridgeCall(app, key, op, fields, data) {
    return new Promise((resolve, reject) => {
      const call = callID();
      const posted = message("state", { ...fields, ...data ? { data: data.value } : {}, call, op, key });
      const refused = refusal(posted, data);
      if (refused)
        return reject(refused);
      const channel = new MessageChannel;
      const timer = setTimeout(() => {
        channel.port1.close();
        reject(new StateError(0, "The viewer page did not answer"));
      }, TIMEOUT_MS);
      channel.port1.onmessage = (event) => {
        const received = readMessage(event.data, MAX_ANSWER);
        if (!received || received.kind !== "state.result" || received.data.call !== call)
          return;
        clearTimeout(timer);
        channel.port1.close();
        const { ok, result, error } = received.data;
        if (ok === true)
          return resolve(result);
        const failure = typeof error === "object" && error !== null ? error : {};
        reject(new StateError(typeof failure.status === "number" ? failure.status : 0, typeof failure.message === "string" ? failure.message : "Saving failed"));
      };
      try {
        window.parent.postMessage(posted, app, [channel.port2]);
      } catch {
        channel.port1.close();
        channel.port2.close();
        clearTimeout(timer);
        reject(new StateError(400, "data must be a JSON value"));
      }
    });
  }

  // src/browser/changes.ts
  var SOON_MS = 2000;
  var IDLE_MS = 1e4;
  var BUSY_MS = 30000;
  function watchChanges(app, key, options = {}) {
    const listeners = new Set;
    const told = new Map;
    let cursor = options.cursor;
    let wait = SOON_MS;
    let timer;
    let polling = false;
    let stopped = false;
    const schedule = (delay = wait) => {
      clearTimeout(timer);
      timer = !stopped && listeners.size > 0 && document.visibilityState !== "hidden" ? setTimeout(poll, delay) : undefined;
    };
    const poll = () => {
      timer = undefined;
      if (polling)
        return;
      polling = true;
      bridgeCall(app, key, "changes", { cursor, collection: options.collection }).then((result) => {
        const answer = result;
        cursor = answer.cursor;
        let changed = false;
        for (const { revision, ...change } of answer.changes) {
          const name = `${change.scope}/${change.collection}/${change.id}`;
          const mark = `${change.document ? change.document.version : "gone"}@${revision}`;
          if (told.get(name) === mark)
            continue;
          told.set(name, mark);
          changed = true;
          for (const listener of listeners) {
            try {
              listener(change);
            } catch (error) {
              setTimeout(() => {
                throw error;
              });
            }
          }
        }
        wait = answer.more ? 0 : changed ? SOON_MS : Math.min(wait * 1.5, IDLE_MS);
      }, (error) => {
        const status = error instanceof StateError ? error.status : 0;
        if (status === 429)
          wait = BUSY_MS;
        else if (status === 0 || status === 400 || status >= 500)
          wait = IDLE_MS;
        else
          stopped = true;
      }).finally(() => {
        polling = false;
        schedule();
      });
    };
    document.addEventListener("visibilitychange", () => {
      wait = SOON_MS;
      schedule(0);
    });
    return {
      subscribe(listener) {
        listeners.add(listener);
        if (listeners.size === 1)
          schedule(cursor === undefined ? 0 : wait);
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0)
            schedule();
        };
      }
    };
  }

  // src/browser/state.ts
  function start(app, key) {
    const send = bridgeCall.bind(null, app, key);
    const scope = (options) => options?.scope ?? "shared";
    let watch;
    const subscribe = (listener, filter = {}) => {
      if (typeof listener !== "function")
        throw new TypeError("subscribe takes a function");
      watch ??= watchChanges(app, key);
      return watch.subscribe((change) => {
        if ((filter.collection === undefined || filter.collection === change.collection) && (filter.scope === undefined || filter.scope === change.scope))
          listener(change);
      });
    };
    const state = Object.freeze({
      info: () => send("info", {}),
      list: (collection, options) => send("list", { collection, scope: scope(options), limit: options?.limit, cursor: options?.cursor }),
      get: (collection, id, options) => send("get", { collection, id, scope: scope(options) }),
      set: (collection, id, data, options) => send("set", { collection, id, scope: scope(options), expected_version: options?.expectedVersion }, { value: data }),
      add: (collection, data, options) => send("add", { collection, scope: scope(options) }, { value: data }),
      delete: (collection, id, options) => send("delete", { collection, id, scope: scope(options), expected_version: options?.expectedVersion }),
      subscribe
    });
    const page = window;
    page.stringArtifacts = { ...page.stringArtifacts, state };
  }
  var script = document.currentScript;
  var app = script?.dataset.app;
  var key = script?.dataset.key;
  if (app && key && window.parent !== window)
    start(app, key);
})();
