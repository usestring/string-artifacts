// The script the content host adds to an artifact's entry page for a signed-in viewer while its saved state is
// on, public/__state.js once built. It gives the page window.stringArtifacts.state, whose calls it posts to the
// viewer page, which makes them as the viewer: the page never holds a credential, and its own scripts reach
// nothing they could not post themselves.
import { bridgeCall } from "./bridge";
import { watchChanges, type Change, type Watch } from "./changes";

type Scope = "shared" | "private";
type Options = { scope?: Scope; expectedVersion?: number; limit?: number; cursor?: string };
type Filter = { collection?: string; scope?: Scope };

function start(app: string, key: string): void {
  const send = bridgeCall.bind(null, app, key);
  const scope = (options?: Options): Scope => options?.scope ?? "shared";
  // WHY: one poll for the whole page however many subscribe, each hearing only what its filter asks for.
  let watch: Watch | undefined;
  const subscribe = (listener: (change: Change) => void, filter: Filter = {}) => {
    if (typeof listener !== "function") throw new TypeError("subscribe takes a function");
    watch ??= watchChanges(app, key);
    return watch.subscribe((change) => {
      if ((filter.collection === undefined || filter.collection === change.collection) && (filter.scope === undefined || filter.scope === change.scope)) listener(change);
    });
  };

  const state = Object.freeze({
    info: () => send("info", {}),
    list: (collection: string, options?: Options) => send("list", { collection, scope: scope(options), limit: options?.limit, cursor: options?.cursor }),
    get: (collection: string, id: string, options?: Options) => send("get", { collection, id, scope: scope(options) }),
    set: (collection: string, id: string, data: unknown, options?: Options) =>
      send("set", { collection, id, scope: scope(options), expected_version: options?.expectedVersion }, { value: data }),
    add: (collection: string, data: unknown, options?: Options) => send("add", { collection, scope: scope(options) }, { value: data }),
    delete: (collection: string, id: string, options?: Options) => send("delete", { collection, id, scope: scope(options), expected_version: options?.expectedVersion }),
    subscribe
  });
  const page = window as unknown as { stringArtifacts?: Record<string, unknown> };
  page.stringArtifacts = { ...page.stringArtifacts, state };
}

const script = document.currentScript as HTMLScriptElement | null;
const app = script?.dataset.app;
const key = script?.dataset.key;
// Opened as a full page there is no viewer to save through.
if (app && key && window.parent !== window) start(app, key);
