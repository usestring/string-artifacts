// What the viewer page and the script inside the artifact's page say to each other over postMessage.
// Each side treats what it receives as untrusted: the page is someone else's, and its own scripts can
// post anything the injected script can.

export const PREFIX = "string-artifacts.";
const MAX_MESSAGE = 16 * 1024;
export const COMMENT_ID = /^cmt_[\w-]{1,64}$/;
export const STATUSES = ["anchored", "orphaned"] as const;
export type Status = (typeof STATUSES)[number];

/**
 * A saved-state call from the page (`state`), which carries a document of up to 16 KB, and its answer
 * (`state.result`), which names the call by the id the page gave it.
 */
export const MAX_STATE_MESSAGE = 64 * 1024;
/** What one saved document's JSON may hold, which the server checks and the page's script checks first. */
export const MAX_DOCUMENT_BYTES = 16 * 1024;
export const STATE_OPS = ["info", "list", "get", "set", "add", "delete", "changes"] as const;
export type StateOp = (typeof STATE_OPS)[number];
export const CALL_ID = /^[\w-]{1,64}$/;

export type Message = { kind: string; data: Record<string, unknown> };

/** A message's kind once it is one of ours and no larger than `max`, else null. */
export function readMessage(data: unknown, max = MAX_MESSAGE): Message | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const fields = data as Record<string, unknown>;
  if (typeof fields.type !== "string" || !fields.type.startsWith(PREFIX)) return null;
  try {
    if (JSON.stringify(fields).length > max) return null;
  } catch {
    return null;
  }
  return { kind: fields.type.slice(PREFIX.length), data: fields };
}

export function message(kind: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...fields, type: `${PREFIX}${kind}` };
}

/** Whether readMessage takes `data` whole, for a sender to check before posting something large. */
export const fitsMessage = (data: Record<string, unknown>) => JSON.stringify(data).length <= MAX_MESSAGE;

/** The most text a point edit holds before or after, so that both fit in one message. */
export const MAX_EDIT_TEXT = 3000;
/** How much of the texts either side of an edited one locates it among its copies, from the side next to it. */
export const EDIT_CONTEXT = 200;
/** The name the edit script gives a text it changed or a part it deleted, to find it again for an undo or a redo. */
export const EDIT_HANDLE = /^[td]\d{1,9}$/;
export const EDIT_STEPS = ["undo", "redo"] as const;
export type EditStep = (typeof EDIT_STEPS)[number];

/**
 * Elements whose text the page does not show as editable text: the edit script never edits inside them, and the server
 * never reads a point edit's text from them, so both count the same texts.
 */
export const HIDDEN_TEXT = ["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext", "template"];

/** What a delete removes: an element, a table row, or a table column through one of its cells. */
export const DELETE_TARGETS = ["element", "row", "column"] as const;
export type DeleteTarget = (typeof DELETE_TARGETS)[number];
/** A part's text as both sides compare it: SHA-256, in hex, of its shown text with whitespace collapsed. */
export const DIGEST = /^[\da-f]{64}$/;
export const isEditStep = (value: unknown): value is EditStep => EDIT_STEPS.includes(value as EditStep);

/** The step a key press asks for: Ctrl or Cmd with Z undoes, with Shift or with Y redoes. */
export function historyStep(event: KeyboardEvent): EditStep | null {
  const key = event.key.toLowerCase();
  if (!(event.metaKey || event.ctrlKey) || event.altKey || (key !== "z" && key !== "y")) return null;
  return key === "y" || event.shiftKey ? "redo" : "undo";
}
