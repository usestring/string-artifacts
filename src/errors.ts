/**
 * An error whose message is safe to show the caller, with the HTTP status it maps to and any fields a client acts
 * on, which REST and MCP send beside the message.
 */
export class HTTPError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 429 | 451 | 503,
    message: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message);
  }
}

export const badRequest = (message: string) => new HTTPError(400, message);
export const unauthorized = (message: string) => new HTTPError(401, message);
export const forbidden = (message: string) => new HTTPError(403, message);
// WHY: one message for "missing" and "not yours", so ids cannot be probed.
export const notFound = (
  thing: "artifact" | "project" | "team" | "agent" | "principal" | "link" | "comment" | "export" | "import" | "webhook" | "delivery" | "review request" | "key" = "artifact"
) =>
  new HTTPError(404, `No such ${thing}, or you cannot see it`);
export const conflict = (message: string) => new HTTPError(409, message);
/** A publish that would overwrite a version its caller never read, with the version it found when that is known. */
export const versionConflict = (message: string, currentVersion?: number) =>
  new HTTPError(409, message, { code: "version_conflict", ...(currentVersion === undefined ? {} : { current_version: currentVersion }) });
export const gone = (message: string) => new HTTPError(410, message);
export const tooLarge = (message: string) => new HTTPError(413, message);
/** A feature whose migration a person has not applied to this database yet: no retry changes it. */
export const notEnabled = (message: string) => new HTTPError(503, message, { code: "not_enabled" });
/** Every limit is per minute, so a minute is how long to wait, which MCP has no header to say. */
export const RETRY_AFTER_SECONDS = 60;
export const tooManyRequests = (message: string) => new HTTPError(429, message, { retry_after: RETRY_AFTER_SECONDS });
export const takenDown = (message: string) => new HTTPError(451, message);

export function oneOf<T extends string>(values: readonly T[], value: unknown, field: string): T {
  if (typeof value === "string" && (values as readonly string[]).includes(value)) return value as T;
  throw badRequest(`${field} must be one of ${values.join(", ")}`);
}
