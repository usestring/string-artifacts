import type { Config } from "../config";
import { registerClient } from "./clients";
import { deviceAuthorizationEndpoint, deviceEnabled } from "./device";
import { authorizationServerMetadata, protectedResourceMetadata, RESOURCE_METADATA_PATH } from "./metadata";
import { revokeEndpoint, tokenEndpoint } from "./token";
import { oauthEnabled } from "./tokens";

/** `ownGate`: the endpoint says itself when its migration is missing, rather than a 404 until 0020. */
type Endpoint = { method: "GET" | "POST"; handle(config: Config, request: Request): Promise<Response> | Response; ownGate?: true };

function document(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=3600" } });
}

const resourceMetadata: Endpoint = { method: "GET", handle: (config) => document(protectedResourceMetadata(config)) };

/** What an OAuth client calls without a browser session, so from anywhere; /oauth/authorize is a page, served in worker.ts. */
const ENDPOINTS: Record<string, Endpoint> = {
  // RFC 9728 §3.1 inserts the resource's path; MCP clients fall back to the root form.
  [RESOURCE_METADATA_PATH]: resourceMetadata,
  "/.well-known/oauth-protected-resource": resourceMetadata,
  "/.well-known/oauth-authorization-server": { method: "GET", handle: async (config) => document(authorizationServerMetadata(config, await deviceEnabled(config))) },
  "/oauth/token": { method: "POST", handle: tokenEndpoint },
  "/oauth/register": { method: "POST", handle: registerClient },
  "/oauth/revoke": { method: "POST", handle: revokeEndpoint },
  "/oauth/device_authorization": { method: "POST", handle: deviceAuthorizationEndpoint, ownGate: true }
};

/** The response for an OAuth endpoint, 404 until migration 0020 is applied unless it gates itself; null for any other path. */
export async function handleOAuthEndpoint(config: Config, request: Request, path: string): Promise<Response | null> {
  const endpoint = Object.hasOwn(ENDPOINTS, path) ? ENDPOINTS[path] : undefined;
  if (!endpoint) return null;
  if (!endpoint.ownGate && !(await oauthEnabled(config))) return new Response("Not found", { status: 404 });
  if (request.method !== endpoint.method) return new Response(`Use ${endpoint.method}`, { status: 405, headers: { allow: endpoint.method } });
  return endpoint.handle(config, request);
}
