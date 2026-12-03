// One saved-state call from a script in the artifact's page, posted to the viewer page, which makes it as the signed-in
// viewer: what window.stringArtifacts.state and the page's localStorage both send.
import { MAX_DOCUMENT_BYTES, MAX_STATE_MESSAGE, message, readMessage, type StateOp } from "./messages";

const TIMEOUT_MS = 30_000;
// WHY: an answer comes from the viewer page, and a page of documents can be large.
const MAX_ANSWER = 8 * 1024 * 1024;

/** A refused or failed call: status is the server's HTTP status, or 0 when nothing answered. */
export class StateError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "StateError";
  }
}

function json(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/** A call the viewer page or the server would refuse for its size or shape, refused here so it fails at once rather than timing out. */
function refusal(posted: Record<string, unknown>, data?: { value: unknown }): StateError | null {
  const document = data && json(data.value);
  if (data && document === undefined) return new StateError(400, "data must be a JSON value");
  if (document && new TextEncoder().encode(document).length > MAX_DOCUMENT_BYTES) return new StateError(413, `A document is at most ${MAX_DOCUMENT_BYTES / 1024} KB of JSON`);
  const whole = json(posted);
  if (whole === undefined) return new StateError(400, "A saved-state call takes JSON values only");
  return whole.length > MAX_STATE_MESSAGE ? new StateError(413, `A saved-state call is at most ${MAX_STATE_MESSAGE / 1024} KB`) : null;
}

// WHY: the viewer page outlives the page in its frame, so an answer to a call made before a reload must match nothing after it.
const callID = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("");

export function bridgeCall(app: string, key: string, op: StateOp, fields: Record<string, unknown>, data?: { value: unknown }): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const call = callID();
    const posted = message("state", { ...fields, ...(data ? { data: data.value } : {}), call, op, key });
    const refused = refusal(posted, data);
    if (refused) return reject(refused);
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      channel.port1.close();
      reject(new StateError(0, "The viewer page did not answer"));
    }, TIMEOUT_MS);
    channel.port1.onmessage = (event) => {
      const received = readMessage(event.data, MAX_ANSWER);
      if (!received || received.kind !== "state.result" || received.data.call !== call) return;
      clearTimeout(timer);
      channel.port1.close();
      const { ok, result, error } = received.data;
      if (ok === true) return resolve(result);
      const failure = (typeof error === "object" && error !== null ? error : {}) as Record<string, unknown>;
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
