// The script the content host puts first in every HTML page a person's view token serves, inline so that it runs before
// the page's own. A sandboxed page has an opaque origin, where touching localStorage or sessionStorage throws, so a page
// written for another artifact host would stop at its first line. This gives the page both. sessionStorage, and
// localStorage wherever saved state is out of reach, last while the page is open. On the artifact's page, for a
// signed-in viewer while its saved state is on, localStorage starts from what was saved there and saves each change
// through the viewer page, as window.stringArtifacts.state does: into the viewer's own area, or the shared collections
// when the artifact's state.local_storage says so. What other viewers, the viewer's other tabs and agents save there
// reaches it while it is open, as a storage event, once the page has used its localStorage.
import { bridgeCall, StateError } from "./bridge";
import { watchChanges, type Change } from "./changes";
import { MAX_DOCUMENT_BYTES } from "./messages";
import { STORAGE_COLLECTION, storageDocumentID, storageItem } from "./storage_ids";

type Scope = "private" | "shared";
type Saving = { app: string; key: string; scope: Scope; items: [string, string][]; writable: boolean; cursor: string };
type Changed = (key: string) => void;

/** How long a change waits for others to go with it, and the longest a failing save waits before it tries again. */
const SETTLE_MS = 250;
const MAX_BACKOFF_MS = 60_000;
// WHY: viewer.js carries 8 calls at once for the page, which window.stringArtifacts.state shares.
const MAX_AT_ONCE = 4;
const MAX_ON_LEAVING = 8;

/** A Storage over `values`, item names read as properties too, which calls `changed` with each key a call changes and `used` on every use. */
function createStorage(values: Map<string, string>, changed: Changed, used: () => void = () => {}): Storage {
  const methods: Record<string, unknown> = {
    key: (index: unknown) => (used(), [...values.keys()][Number(index) >>> 0] ?? null),
    getItem: (key: unknown) => (used(), values.get(String(key)) ?? null),
    setItem: (key: unknown, value: unknown) => {
      used();
      const name = String(key);
      const text = String(value);
      if (values.get(name) === text) return;
      values.set(name, text);
      changed(name);
    },
    removeItem: (key: unknown) => {
      used();
      const name = String(key);
      if (values.delete(name)) changed(name);
    },
    clear: () => {
      used();
      const keys = [...values.keys()];
      values.clear();
      keys.forEach(changed);
    }
  };
  const setItem = methods.setItem as (key: unknown, value: unknown) => void;
  const item = (property: string | symbol): property is string => typeof property === "string" && values.has(property);
  // WHY: Storage.prototype keeps instanceof Storage and its methods' names working as a browser's own storage does.
  const target = Object.create(typeof Storage === "function" ? Storage.prototype : Object.prototype) as object;
  return new Proxy(target, {
    get(target, property) {
      if (property === "length") return (used(), values.size);
      if (typeof property === "string" && Object.hasOwn(methods, property)) return methods[property];
      if (item(property) && !(property in target)) return (used(), values.get(property));
      return Reflect.get(target, property);
    },
    set(target, property, value) {
      if (typeof property !== "string") return Reflect.set(target, property, value);
      setItem(property, value);
      return true;
    },
    defineProperty(_, property, descriptor) {
      if (typeof property !== "string") return false;
      setItem(property, descriptor.value);
      return true;
    },
    deleteProperty(_, property) {
      if (typeof property === "string") (methods.removeItem as (key: string) => void)(property);
      return true;
    },
    has: (target, property) => item(property) || property in target,
    ownKeys: () => (used(), [...values.keys()]),
    getOwnPropertyDescriptor: (_, property) => (item(property) ? { value: values.get(property), writable: true, enumerable: true, configurable: true } : undefined)
  }) as Storage;
}

/**
 * Saves each key `changed` names, a few at a time and each in the order it changed, until a refusal says it never will;
 * `keeps` says whether a key holds a value of this page's that a change saved elsewhere must not replace: one still to
 * land, or one no save will keep.
 */
function saver(saving: Saving, values: Map<string, string>): { changed: Changed; keeps: (key: string) => boolean } {
  const send = bridgeCall.bind(null, saving.app, saving.key);
  const waiting = new Set<string>();
  /** How many saves of each key wait for their answer, and of all keys together. */
  const sending = new Map<string, number>();
  /** Keys whose value here no save will keep, too large or refused by the limits. */
  const local = new Set<string>();
  let calls = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let backoff = 0;
  let stopped = false;
  const warned = new Set<string>();
  const warn = (text: string) => {
    if (warned.has(text)) return;
    warned.add(text);
    console.warn(`String Artifacts: ${text}`);
  };

  const save = (key: string) => {
    const value = values.get(key);
    const id = storageDocumentID(key);
    const data = { key, value };
    const fits = value === undefined || new TextEncoder().encode(JSON.stringify(data)).length <= MAX_DOCUMENT_BYTES;
    if (!fits) {
      warn(`a localStorage item over ${MAX_DOCUMENT_BYTES / 1024} KB lasts only while the page is open`);
      local.add(key);
    }
    const fields = { collection: STORAGE_COLLECTION, id, scope: saving.scope };
    sending.set(key, (sending.get(key) ?? 0) + 1);
    calls++;
    // WHY: an item too large to save is deleted rather than left as it was, so a reload never brings back an older value.
    (value !== undefined && fits ? send("set", fields, { value: data }) : send("delete", fields))
      .then(
        () => {
          backoff = 0;
        },
        (error: unknown) => {
          const status = error instanceof StateError ? error.status : 0;
          if (status === 0 || status === 409 || status === 429 || status >= 500) {
            waiting.add(key);
            backoff = Math.min(Math.max(backoff * 2, 1000), MAX_BACKOFF_MS);
          } else if (status === 413) {
            warn("this page's saved data is full, so new localStorage items last only while the page is open");
            // WHY: the answer can come after the page changed the key again, to a value that may yet be saved.
            if (values.get(key) === value) local.add(key);
          } else {
            stopped = true;
            waiting.clear();
            warn(`localStorage is no longer saved: ${error instanceof Error ? error.message : "saving failed"}`);
          }
        }
      )
      .finally(() => {
        const left = (sending.get(key) ?? 1) - 1;
        if (left > 0) sending.set(key, left);
        else sending.delete(key);
        calls--;
        schedule();
      });
  };

  /** Sends what waits, up to `most` calls at once; `overtaking` also sends a key whose earlier save has not been answered yet. */
  const flush = (most: number, overtaking = false) => {
    clearTimeout(timer);
    timer = undefined;
    if (stopped) return;
    for (const key of waiting) {
      if (calls >= most) break;
      if (sending.has(key) && !overtaking) continue;
      waiting.delete(key);
      save(key);
    }
    schedule();
  };
  const schedule = () => {
    if (timer === undefined && !stopped && [...waiting].some((key) => !sending.has(key))) timer = setTimeout(() => flush(MAX_AT_ONCE), Math.max(SETTLE_MS, backoff));
  };
  // WHY: the viewer page outlives a reload of the frame, so a call posted while the page goes away is still made. A key
  // still being saved is sent again too: the earlier call landing last loses no more than not sending would.
  const leaving = () => flush(MAX_ON_LEAVING, true);
  addEventListener("pagehide", leaving);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") leaving();
  });

  return {
    changed: (key) => {
      if (!saving.writable) return warn("this viewer cannot save this page's shared data, so localStorage changes last only while the page is open");
      if (stopped) return;
      local.delete(key);
      waiting.add(key);
      schedule();
    },
    keeps: (key) => waiting.has(key) || sending.has(key) || local.has(key)
  };
}

/**
 * A change saved elsewhere, into `values` and told to the page as the storage event a browser fires for another tab's
 * write. A key that `keeps` this page's value is left as it is: a change still to land lands after it, and a value no
 * save will keep, whose saved copy may even be deleted, lasts while the page is open.
 */
function apply(change: Change, scope: Scope, values: Map<string, string>, keeps: (key: string) => boolean, storage: Storage): void {
  if (change.scope !== scope) return;
  const item = change.document ? storageItem(change.id, change.document.data) : null;
  const key = item?.[0] ?? [...values.keys()].find((name) => storageDocumentID(name) === change.id);
  if (key === undefined || keeps(key)) return;
  const oldValue = values.get(key) ?? null;
  const newValue = item?.[1] ?? null;
  if (oldValue === newValue) return;
  if (newValue === null) values.delete(key);
  else values.set(key, newValue);
  const event = new StorageEvent("storage", { key, oldValue, newValue, url: location.href });
  // WHY: StorageEvent's constructor takes only a browser's own Storage, which this is not.
  Object.defineProperty(event, "storageArea", { value: storage });
  dispatchEvent(event);
}

/** Whether the browser's own storage works here, as it does nowhere the content host serves a page from. */
function works(name: "localStorage" | "sessionStorage"): boolean {
  try {
    const storage = window[name];
    storage.setItem("__string_artifacts__", "1");
    storage.removeItem("__string_artifacts__");
    return true;
  } catch {
    return false;
  }
}

function install(name: "localStorage" | "sessionStorage", storage: Storage): void {
  try {
    Object.defineProperty(window, name, { configurable: true, enumerable: true, get: () => storage });
  } catch {
    // A browser whose storage cannot be replaced keeps its own.
  }
}

const isItem = (item: unknown): item is [string, string] => Array.isArray(item) && item.length === 2 && typeof item[0] === "string" && typeof item[1] === "string";

/** What the content host wrote on this script for a page that saves its localStorage; null for every other page. */
function savingOf(script: HTMLScriptElement | null): Saving | null {
  const { app, key, scope, snapshot } = script?.dataset ?? {};
  if (!app || !key || (scope !== "private" && scope !== "shared") || !snapshot) return null;
  try {
    const parsed = JSON.parse(snapshot) as { items?: unknown; writable?: unknown; cursor?: unknown };
    const items = Array.isArray(parsed.items) ? parsed.items.filter(isItem) : [];
    return { app, key, scope, items, writable: parsed.writable === true, cursor: typeof parsed.cursor === "string" ? parsed.cursor : "0" };
  } catch {
    return null;
  }
}

const script = document.currentScript as HTMLScriptElement | null;
const saving = savingOf(script);
// WHY: a page that saves or prints its own DOM must not carry what the viewer saved, or this script, with it.
script?.remove();
const values = new Map(saving?.items ?? []);
// Opened as a full page there is no viewer to save through, so what was saved shows and changes last while it is open.
if (saving && window.parent !== window) {
  const { changed, keeps } = saver(saving, values);
  let following = false;
  const storage: Storage = createStorage(values, changed, () => {
    if (following) return;
    following = true;
    const watch = watchChanges(saving.app, saving.key, { collection: STORAGE_COLLECTION, cursor: saving.cursor });
    watch.subscribe((change) => apply(change, saving.scope, values, keeps, storage));
  });
  install("localStorage", storage);
} else if (saving || !works("localStorage")) {
  install("localStorage", createStorage(values, () => {}));
}
if (!works("sessionStorage")) install("sessionStorage", createStorage(new Map(), () => {}));
