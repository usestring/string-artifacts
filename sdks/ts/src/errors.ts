/** What String Artifacts or this client refused, with the HTTP status the server answered: 0 when none did. */
export class ArtifactsError extends Error {
  override name = "ArtifactsError";

  constructor(
    message: string,
    readonly status: number,
    /** The server's machine-readable reason, such as version_conflict. */
    readonly code?: string
  ) {
    super(message);
  }

  /** This client refused before sending anything. */
  get clientSide(): boolean {
    return this.status === 0 && !(this instanceof ConnectionError);
  }
}

/** A request the server or this client found malformed: a bad path, a missing index.html, a field out of range. */
export class BadRequestError extends ArtifactsError {
  override name = "BadRequestError";
}

/** The key or token is missing, unknown, revoked or expired. */
export class AuthenticationError extends ArtifactsError {
  override name = "AuthenticationError";
}

/** The caller may not do this: too low a role, a key that may not call the tool, act-as without delegation. */
export class ForbiddenError extends ArtifactsError {
  override name = "ForbiddenError";
}

/** Missing, or not visible to the caller: the server answers both the same way. */
export class NotFoundError extends ArtifactsError {
  override name = "NotFoundError";
}

/** The change clashes with the artifact's current state, such as a share link that is already live. */
export class ConflictError extends ArtifactsError {
  override name = "ConflictError";
}

/** A publish would have overwritten a version its caller never read. Read the artifact again and retry. */
export class VersionConflictError extends ConflictError {
  override name = "VersionConflictError";

  constructor(
    message: string,
    /** The version the artifact is at, when the server knows it. */
    readonly currentVersion: number | undefined
  ) {
    super(message, 409, "version_conflict");
  }
}

/** Deleted, or a share link that was revoked or expired. */
export class GoneError extends ArtifactsError {
  override name = "GoneError";
}

/** Over a limit: too many files or bytes in one version, or over a quota. */
export class TooLargeError extends ArtifactsError {
  override name = "TooLargeError";
}

/** Over the key's per-minute limit, after the client's retries. */
export class RateLimitError extends ArtifactsError {
  override name = "RateLimitError";

  constructor(
    message: string,
    /** How long the server asked callers to wait, when it said. */
    readonly retryAfterMs: number | undefined
  ) {
    super(message, 429);
  }
}

/** An administrator took the artifact down. */
export class TakenDownError extends ArtifactsError {
  override name = "TakenDownError";
}

/** The server failed, or a feature waits on a migration its operator has not applied. */
export class ServerError extends ArtifactsError {
  override name = "ServerError";
}

/** No answer: the connection failed or the request timed out. */
export class ConnectionError extends ArtifactsError {
  override name = "ConnectionError";

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 0);
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/** The server's error object: message, and for a version conflict code and current_version. */
type ErrorBody = Record<string, unknown>;

/** The typed error for a status and the server's error body, whose retry_after stands in for a missing Retry-After. */
export function errorFor(status: number, body: ErrorBody | undefined, retryAfterMs?: number): ArtifactsError {
  const message = typeof body?.message === "string" && body.message ? body.message : `String Artifacts answered ${status}`;
  const code = typeof body?.code === "string" ? body.code : undefined;
  switch (status) {
    case 400:
      return new BadRequestError(message, status, code);
    case 401:
      return new AuthenticationError(message, status, code);
    case 403:
      return new ForbiddenError(message, status, code);
    case 404:
      return new NotFoundError(message, status, code);
    case 409:
      return code === "version_conflict"
        ? new VersionConflictError(message, typeof body?.current_version === "number" ? body.current_version : undefined)
        : new ConflictError(message, status, code);
    case 410:
      return new GoneError(message, status, code);
    case 413:
      return new TooLargeError(message, status, code);
    case 429:
      return new RateLimitError(message, retryAfterMs ?? (typeof body?.retry_after === "number" ? body.retry_after * 1000 : undefined));
    case 451:
      return new TakenDownError(message, status, code);
    default:
      return status >= 500 ? new ServerError(message, status, code) : new ArtifactsError(message, status, code);
  }
}
