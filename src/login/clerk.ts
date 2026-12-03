import { oidcProvider, type OIDCEndpoints } from "./oidc";

/** Clerk publishes a discovery document, but its endpoints are fixed, so a sign-in costs no extra round trip. */
export function clerkEndpoints(issuer: string): OIDCEndpoints {
  return {
    issuer,
    authorization: `${issuer}/oauth/authorize`,
    token: `${issuer}/oauth/token`,
    userinfo: `${issuer}/oauth/userinfo`,
    jwks: `${issuer}/.well-known/jwks.json`,
    algorithms: ["RS256"]
  };
}

export const clerk = oidcProvider(async (config) => clerkEndpoints(config.auth.issuer));
