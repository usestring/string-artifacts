import { parseJsonExact } from "./exact_json";
import { jsonResponse } from "./api";
import type { Caller } from "./auth";
import { STATE_OPS } from "./browser/messages";
import type { Config } from "./config";
import { badRequest, HTTPError, oneOf, tooLarge, unauthorized } from "./errors";
import { deleteState, listStateDocuments, parseCollection, parseDocumentID, parseScope, readState, stateChanges, stateInfo, writeState, type StateDocument } from "./state";

const MAX_BODY = 64 * 1024;

/**
 * A document as the page's own scripts get it: the data, and whether the viewer made it, but never who anyone
 * else is, since those scripts are someone else's.
 */
function forPage(caller: Caller, document: StateDocument) {
  const { created_by, updated_by, ...shown } = document;
  return { ...shown, mine: created_by.id === caller.principal.id };
}

function optionalVersion(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw badRequest("expected_version must be a whole number from 0");
  return value;
}

/**
 * POST /a/<id>/state, what the viewer page's script sends for the page in its frame, as the signed-in viewer: one
 * op of the page's script, on the artifact the viewer page shows, which the request's address names and the page
 * never chooses. Every call is checked as any other, so calling it directly gets no more than the page would.
 */
export async function handleStateBridge(config: Config, caller: Caller | null, request: Request, artifactID: string): Promise<Response> {
  try {
    if (!caller) throw unauthorized("Sign in to save");
    const text = await request.text();
    if (text.length > MAX_BODY) throw tooLarge(`A call is at most ${MAX_BODY / 1024} KB`);
    let body: unknown;
    try {
      body = parseJsonExact(text);
    } catch {
      throw badRequest("Body is not JSON");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw badRequest("Body must be a JSON object");
    const call = body as Record<string, unknown>;
    const op = oneOf(STATE_OPS, call.op, "op");
    const scope = parseScope(call.scope);
    if (op === "info") return jsonResponse(await stateInfo(config, caller, artifactID));
    if (op === "changes") {
      if (call.cursor !== undefined && call.cursor !== null && typeof call.cursor !== "string") throw badRequest("cursor must be a string");
      const only = call.collection === undefined || call.collection === null ? undefined : parseCollection(call.collection);
      const found = await stateChanges(config, caller, artifactID, call.cursor ?? undefined, only);
      return jsonResponse({ ...found, changes: found.changes.map((change) => ({ ...change, document: change.document && forPage(caller, change.document) })) });
    }
    const collection = parseCollection(call.collection);
    if (op === "list") {
      const limit = call.limit === undefined || call.limit === null ? 50 : call.limit;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) throw badRequest("limit must be a whole number from 1 to 100");
      if (call.cursor !== undefined && call.cursor !== null && typeof call.cursor !== "string") throw badRequest("cursor must be a string");
      const listing = await listStateDocuments(config, caller, { artifactID, scope, collection, limit, cursor: call.cursor || undefined });
      return jsonResponse({ documents: listing.documents.map((document) => forPage(caller, document)), next_cursor: listing.next_cursor });
    }
    if (op === "add") return jsonResponse(forPage(caller, (await writeState(config, caller, { artifactID, scope, collection, data: call.data })).document));
    const ref = { artifactID, scope, collection, docID: parseDocumentID(call.id) };
    if (op === "get") {
      const { document } = await readState(config, caller, ref);
      return jsonResponse(document && forPage(caller, document));
    }
    const expectedVersion = optionalVersion(call.expected_version);
    if (op === "set") return jsonResponse(forPage(caller, (await writeState(config, caller, { ...ref, data: call.data, expectedVersion })).document));
    return jsonResponse({ deleted: (await deleteState(config, caller, { ...ref, expectedVersion })).deleted });
  } catch (error) {
    if (!(error instanceof HTTPError)) throw error;
    return jsonResponse({ error: { status: error.status, message: error.message } }, error.status);
  }
}
