// Asks the server, through the viewer page, what changed in the saved state this viewer reads, so that what other
// viewers and agents save reaches a page while it is open. A poll on a cursor rather than a push, which works on every
// store with nothing more to run.
import { bridgeCall, StateError } from "./bridge";

export type ChangedDocument = { data: unknown; version: number } & Record<string, unknown>;
export type Change = { collection: string; id: string; scope: "shared" | "private"; document: ChangedDocument | null };
type Answer = { changes: (Change & { revision: number })[]; cursor: string; more: boolean };

/** How long an open page waits between polls: soon after a change, longer the longer nothing changes, and never while hidden. */
const SOON_MS = 2000;
const IDLE_MS = 10_000;
const BUSY_MS = 30_000;

export type Watch = { subscribe(listener: (change: Change) => void): () => void };

/** Changes in `collection`, or in every collection, from `cursor` on, or from the first poll when there is none. */
export function watchChanges(app: string, key: string, options: { collection?: string; cursor?: string } = {}): Watch {
  const listeners = new Set<(change: Change) => void>();
  // WHY: a change made in the last few seconds comes again on the next poll, so each is told once. The version alone
  // would hide a document deleted and written again, which starts at version 1 again, so the newest event behind the
  // change counts too.
  const told = new Map<string, string>();
  let cursor = options.cursor;
  let wait = SOON_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polling = false;
  let stopped = false;

  const schedule = (delay = wait) => {
    clearTimeout(timer);
    timer = !stopped && listeners.size > 0 && document.visibilityState !== "hidden" ? setTimeout(poll, delay) : undefined;
  };
  const poll = () => {
    timer = undefined;
    if (polling) return;
    polling = true;
    bridgeCall(app, key, "changes", { cursor, collection: options.collection })
      .then(
        (result) => {
          const answer = result as Answer;
          cursor = answer.cursor;
          let changed = false;
          for (const { revision, ...change } of answer.changes) {
            const name = `${change.scope}/${change.collection}/${change.id}`;
            const mark = `${change.document ? change.document.version : "gone"}@${revision}`;
            if (told.get(name) === mark) continue;
            told.set(name, mark);
            changed = true;
            for (const listener of listeners) {
              try {
                listener(change);
              } catch (error) {
                // A listener that throws reports it as an uncaught error, and the others still hear the change.
                setTimeout(() => {
                  throw error;
                });
              }
            }
          }
          wait = answer.more ? 0 : changed ? SOON_MS : Math.min(wait * 1.5, IDLE_MS);
        },
        (error: unknown) => {
          const status = error instanceof StateError ? error.status : 0;
          if (status === 429) wait = BUSY_MS;
          // WHY: while a deploy rolls out or back, a server from before this call refuses it with a 400 that a later poll
          // gets past; a refusal of the viewer still stops the polls.
          else if (status === 0 || status === 400 || status >= 500) wait = IDLE_MS;
          else stopped = true;
        }
      )
      .finally(() => {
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
      if (listeners.size === 1) schedule(cursor === undefined ? 0 : wait);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) schedule();
      };
    }
  };
}
