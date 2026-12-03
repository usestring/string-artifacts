import { base64URLEncode, getBase64Decoded } from "./crypto_helpers";
import { badRequest } from "./errors";

/** An opaque page cursor holding the sort key and id of the last row returned, and the order they were read in unless it is the default. */
function encodeCursor(position: [string, string], order?: string): string {
  return base64URLEncode(new TextEncoder().encode(JSON.stringify(order === undefined ? position : [...position, order])));
}

/** An order by `column` then `id`, both one way, and what comes after a cursor's row in it: the key, the key again, then the id. */
export function keyset(column: string, id: string, direction: "ASC" | "DESC"): { by: string; after: string } {
  const past = direction === "DESC" ? "<" : ">";
  return { by: `${column} ${direction}, ${id} ${direction}`, after: `(${column} ${past} ? OR (${column} = ? AND ${id} ${past} ?))` };
}

/** Rows fetched with LIMIT limit + 1: the page, and the cursor after it when there is more. */
export function pageOf<T>(rows: T[], limit: number, position: (row: T) => [string, string], order?: string): { page: T[]; next_cursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { page, next_cursor: rows.length > limit && last ? encodeCursor(position(last), order) : null };
}

/** A cursor `pageOf` made for rows read in `order`, the default when undefined; one from another order is refused. */
export function decodeCursor(cursor: string, order?: string): [string, string] {
  const bytes = getBase64Decoded(cursor);
  const parsed: unknown = bytes ? parseJSON(new TextDecoder().decode(bytes)) : null;
  const valid =
    Array.isArray(parsed) &&
    typeof parsed[0] === "string" &&
    typeof parsed[1] === "string" &&
    (parsed.length === 2 || (parsed.length === 3 && typeof parsed[2] === "string"));
  if (!valid) throw badRequest("cursor is not one this server returned");
  if (parsed[2] !== order) {
    throw badRequest("cursor is from a listing in another order: send the sort it came with, or leave cursor out to start again");
  }
  return [parsed[0], parsed[1]];
}

/** A cursor for results in ranked order, which has no sort key to resume from: how many came before. */
export function offsetCursor(offset: number): string {
  return encodeCursor(["offset", String(offset)]);
}

export function decodeOffset(cursor: string): number {
  return decodeCount(cursor, "offset", 6);
}

/** A cursor for the event log, read in id order: the last event id it covers. */
export function eventCursor(id: number): string {
  return encodeCursor(["event", String(id)]);
}

export function decodeEventCursor(cursor: string): number {
  return decodeCount(cursor, "event", 15);
}

/** The count a cursor of `kind` holds, at most `digits` long. */
function decodeCount(cursor: string, kind: string, digits: number): number {
  const [found, count] = decodeCursor(cursor);
  if (found !== kind || count.length > digits || !/^\d+$/.test(count)) throw badRequest("cursor is not one this server returned");
  return Number(count);
}

function parseJSON(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
