import type { Config } from "../config";
import { DEVICE_GRANT } from "./device";
import { mcpResource, SCOPES } from "./tokens";

/** RFC 9728 puts a resource's metadata at the well-known path with the resource's own path after it. */
export const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource/mcp";

/** The protected resource, /mcp, and the authorization server that issues its tokens: this app (RFC 9728). */
export function protectedResourceMetadata(config: Config): Record<string, unknown> {
  return {
    resource: mcpResource(config),
    authorization_servers: [config.appOrigin],
    scopes_supported: SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "String Artifacts"
  };
}

/** RFC 8414, with the Client ID Metadata Document flag, the RFC 9207 iss parameter and, with `device`, RFC 8628's endpoint. */
export function authorizationServerMetadata(config: Config, device: boolean): Record<string, unknown> {
  const at = (path: string) => `${config.appOrigin}${path}`;
  return {
    issuer: config.appOrigin,
    authorization_endpoint: at("/oauth/authorize"),
    token_endpoint: at("/oauth/token"),
    revocation_endpoint: at("/oauth/revoke"),
    registration_endpoint: at("/oauth/register"),
    ...(device ? { device_authorization_endpoint: at("/oauth/device_authorization") } : {}),
    scopes_supported: SCOPES,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token", ...(device ? [DEVICE_GRANT] : [])],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true
  };
}

/** What a 401 from /mcp says: once OAuth is on, where the client finds how to get a token (RFC 9728 §5.1). */
export function bearerChallenge(config: Config, oauth: boolean, tokenSent: boolean): string {
  const parts = ['realm="artifacts"'];
  if (tokenSent) parts.push('error="invalid_token"');
  if (oauth) parts.push(`resource_metadata="${config.appOrigin}${RESOURCE_METADATA_PATH}"`);
  return `Bearer ${parts.join(", ")}`;
}
