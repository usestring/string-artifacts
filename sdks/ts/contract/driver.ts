// The contract suite's driver for this SDK: one JSON request per line on stdin, one JSON reply per line on stdout.
// sdks/contract/README.md describes the protocol every SDK's driver speaks.
import { createInterface } from "node:readline";

import {
  ArtifactsClient,
  ArtifactsError,
  AuthenticationError,
  BadRequestError,
  ConflictError,
  ConnectionError,
  fileBytes,
  ForbiddenError,
  GoneError,
  NotFoundError,
  RateLimitError,
  ServerError,
  TakenDownError,
  TooLargeError,
  VersionConflictError,
  type ListedArtifact,
  type ResourceRef
} from "../src/index.js";
import { filesFromPath } from "../src/node.js";

type Config = {
  base_url: string;
  api_key?: string;
  access_token?: string;
  transport?: "rest" | "mcp";
  act_as?: { email: string };
  oauth?: { client_id: string; refresh_token: string };
  max_retries?: number;
  limits?: { files?: number; bytes?: number };
};

// Subclasses before the classes they extend.
const KINDS: [new (...args: never[]) => ArtifactsError, string][] = [
  [VersionConflictError, "version_conflict"],
  [ConflictError, "conflict"],
  [BadRequestError, "bad_request"],
  [AuthenticationError, "unauthorized"],
  [ForbiddenError, "forbidden"],
  [NotFoundError, "not_found"],
  [GoneError, "gone"],
  [TooLargeError, "too_large"],
  [RateLimitError, "rate_limited"],
  [TakenDownError, "taken_down"],
  [ServerError, "server"],
  [ConnectionError, "connection"]
];

function described(error: unknown) {
  if (!(error instanceof ArtifactsError)) return { kind: "unexpected", status: 0, message: String(error), client_side: false };
  return {
    kind: KINDS.find(([type]) => error instanceof type)?.[1] ?? "unexpected",
    status: error.status,
    message: error.message,
    current_version: error instanceof VersionConflictError ? (error.currentVersion ?? null) : null,
    client_side: error.clientSide
  };
}

function client(config: Config): ArtifactsClient {
  return new ArtifactsClient({
    baseURL: config.base_url,
    apiKey: config.api_key,
    accessToken: config.access_token,
    oauth: config.oauth && { clientId: config.oauth.client_id, refreshToken: config.oauth.refresh_token },
    transport: config.transport,
    actAs: config.act_as,
    maxRetries: config.max_retries,
    retryDelayMs: 1,
    limits: config.limits
  });
}

type Args = Record<string, any>;

async function run(c: ArtifactsClient, op: string, args: Args): Promise<unknown> {
  const resource = args.resource as ResourceRef;
  switch (op) {
    case "whoami":
      return c.whoami();
    case "list":
      return c.listArtifacts(args.params);
    case "list_all": {
      const ids: string[] = [];
      for await (const artifact of c.iterateArtifacts(args.params) as AsyncGenerator<ListedArtifact>) ids.push(artifact.id);
      return { ids };
    }
    case "publish":
      return c.publishArtifact(args.request);
    case "publish_version":
      return c.publishVersion(args.artifact_id, args.request);
    case "publish_path":
      return c.publishArtifact({ ...args.request, files: await filesFromPath(args.path, { ...c.limits }) });
    case "read": {
      const read = await c.readArtifact(args.artifact_id, args.params);
      const bytes = fileBytes(read.file);
      return { ...read, data_base64: bytes === null ? null : Buffer.from(bytes).toString("base64") };
    }
    case "update_settings":
      return c.updateArtifactSettings(args.artifact_id, args.request);
    case "list_versions":
      return c.listVersions(args.artifact_id);
    case "delete":
      return c.deleteArtifact(args.artifact_id);
    case "purge":
      return c.purgeArtifact(args.artifact_id);
    case "restore":
      return c.restoreArtifact(args.artifact_id);
    case "list_links":
      return c.listShareLinks(args.artifact_id);
    case "create_link":
      return c.createShareLink(args.artifact_id, args.request);
    case "update_link":
      return c.updateShareLink(args.artifact_id, args.link_id, args.request);
    case "revoke_link":
      return c.revokeShareLink(args.artifact_id, args.link_id, args.request);
    case "share":
      return c.shareResource(resource, args.request);
    case "unshare":
      return c.unshareResource(resource, args.principal);
    case "list_grants":
      return c.listGrants(resource);
  }
  throw new Error(`unknown op ${op}`);
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const request = JSON.parse(line) as { id: number; client: Config; op: string; args: Args };
  let reply: unknown;
  try {
    reply = { id: request.id, ok: true, result: await run(client(request.client), request.op, request.args ?? {}) };
  } catch (error) {
    reply = { id: request.id, ok: false, error: described(error) };
  }
  process.stdout.write(`${JSON.stringify(reply)}\n`);
}
