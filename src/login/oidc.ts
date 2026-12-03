import { isAllowedIssuerURL, type Config } from "../config";
import { SIGNING_ALGORITHMS, TokenRejected, verifyIDToken, type IDTokenClaims, type SigningAlgorithm } from "../id_token";
import {
  assertClientCredentials,
  callbackURL,
  COULD_NOT_VERIFY,
  identityFrom,
  newLoginAttempt,
  readCallback,
  readLoginAttempt,
  redirectToProvider,
  refuse,
  START_AGAIN,
  type LoginProvider,
  type LoginResult
} from "./provider";

/** Where an issuer's endpoints are, and what it signs ID tokens with. `issuer` is the exact iss its tokens carry. */
export type OIDCEndpoints = {
  issuer: string;
  authorization: string;
  token: string;
  userinfo: string | null;
  jwks: string;
  algorithms: readonly SigningAlgorithm[];
};

type Userinfo = Record<string, unknown> & { sub?: unknown; email?: unknown; email_verified?: unknown; name?: unknown };

/** OpenID Connect Discovery 1.0 §4: the document must name the configured issuer. */
export async function discover(config: Config): Promise<OIDCEndpoints> {
  const base = config.auth.issuer.replace(/\/+$/, "");
  const location = `${base}/.well-known/openid-configuration`;
  const response = await fetch(location, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`fetching ${location} failed with ${response.status}`);
  const document = (await response.json()) as Record<string, unknown>;
  // WHY: providers differ on a trailing slash (Auth0 has one), so the configured value may omit it; tokens
  // are then checked against the document's exact issuer.
  if (typeof document.issuer !== "string" || document.issuer.replace(/\/+$/, "") !== base) {
    throw new Error(`${location} names issuer ${String(document.issuer)}, not ${config.auth.issuer}`);
  }
  const endpoint = (name: string): string => {
    const value = document[name];
    // RFC 6749 §3.1: an endpoint may carry a query (Azure AD B2C's policy), which stays when parameters are added.
    const withoutQuery = typeof value === "string" && URL.canParse(value) ? Object.assign(new URL(value), { search: "" }).toString() : "";
    if (typeof value !== "string" || !isAllowedIssuerURL(withoutQuery)) throw new Error(`${location} has no usable ${name}`);
    return value;
  };
  const offered = Array.isArray(document.id_token_signing_alg_values_supported) ? document.id_token_signing_alg_values_supported : [];
  const algorithms = SIGNING_ALGORITHMS.filter((algorithm) => offered.includes(algorithm));
  if (algorithms.length === 0) {
    throw new Error(`${config.auth.issuer} signs ID tokens with ${offered.join(", ") || "nothing it names"}; String Artifacts verifies RS256 and ES256`);
  }
  return {
    issuer: document.issuer,
    authorization: endpoint("authorization_endpoint"),
    token: endpoint("token_endpoint"),
    userinfo: document.userinfo_endpoint === undefined ? null : endpoint("userinfo_endpoint"),
    jwks: endpoint("jwks_uri"),
    algorithms
  };
}

function formEncode(value: string): string {
  return new URLSearchParams({ v: value }).toString().slice(2);
}

/** Authorization code with PKCE, state and nonce against any OpenID provider; `resolve` says where its endpoints are. */
export function oidcProvider(resolve: (config: Config) => Promise<OIDCEndpoints>): LoginProvider {
  return {
    async start(config, returnPath, retried) {
      const { clientID } = assertClientCredentials(config);
      const endpoints = await resolve(config);
      const attempt = await newLoginAttempt(config, returnPath, retried);
      const authorize = new URL(endpoints.authorization);
      const parameters = {
        client_id: clientID,
        redirect_uri: callbackURL(config),
        response_type: "code",
        scope: config.auth.scopes,
        state: attempt.state,
        nonce: attempt.nonce,
        code_challenge: attempt.challenge,
        code_challenge_method: "S256"
      };
      for (const [name, value] of Object.entries(parameters)) authorize.searchParams.set(name, value);
      return redirectToProvider(authorize, attempt, returnPath);
    },

    async finish(config, request, url): Promise<LoginResult> {
      const callback = readCallback(url, readLoginAttempt(config, request));
      if ("refusal" in callback) return callback;
      const endpoints = await resolve(config);
      // RFC 9207: the issuer names itself on the callback, so a code minted by another issuer is never redeemed here.
      const callbackIssuer = url.searchParams.get("iss");
      if (callbackIssuer !== null && callbackIssuer !== endpoints.issuer) {
        return refuse(`the callback came from issuer ${callbackIssuer}`, COULD_NOT_VERIFY);
      }
      const { clientID, clientSecret } = assertClientCredentials(config);

      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code: callback.code,
        redirect_uri: callbackURL(config),
        client_id: clientID,
        code_verifier: callback.verifier
      });
      const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
      if (config.auth.tokenAuthMethod === "client_secret_post") body.set("client_secret", clientSecret);
      else headers.authorization = `Basic ${btoa(`${formEncode(clientID)}:${formEncode(clientSecret)}`)}`;
      const tokenResponse = await fetch(endpoints.token, { method: "POST", headers, body });
      if (tokenResponse.status === 400 || tokenResponse.status === 401) {
        return refuse(`the issuer refused the code with ${tokenResponse.status}: ${(await tokenResponse.text()).slice(0, 300)}`, START_AGAIN);
      }
      if (!tokenResponse.ok) throw new Error(`token exchange failed with ${tokenResponse.status}: ${(await tokenResponse.text()).slice(0, 300)}`);
      const tokens = (await tokenResponse.json()) as { id_token?: string; access_token?: string };
      if (!tokens.id_token) throw new Error("the token response had no id_token");
      if (endpoints.userinfo && !tokens.access_token) throw new Error("the token response had no access_token for userinfo");

      let claims: IDTokenClaims;
      try {
        claims = await verifyIDToken(tokens.id_token, {
          issuer: endpoints.issuer,
          audience: clientID,
          nonce: callback.nonce,
          jwksURL: endpoints.jwks,
          algorithms: endpoints.algorithms
        });
      } catch (error) {
        if (error instanceof TokenRejected) return refuse(error.message, COULD_NOT_VERIFY);
        throw error;
      }

      let userinfo: Userinfo = {};
      if (endpoints.userinfo) {
        const userinfoResponse = await fetch(endpoints.userinfo, {
          headers: { authorization: `Bearer ${tokens.access_token}`, accept: "application/json" }
        });
        if (!userinfoResponse.ok) throw new Error(`userinfo failed with ${userinfoResponse.status}`);
        userinfo = (await userinfoResponse.json()) as Userinfo;
        // OpenID Connect Core §5.3.2: userinfo counts only for the subject the ID token names.
        if (userinfo.sub !== claims.sub) return refuse("userinfo named another subject than the ID token", COULD_NOT_VERIFY);
      }

      // The address and whether it is verified come as a pair from one source: the ID token when it carries both.
      const verifiedSource: Userinfo = typeof claims.email === "string" && typeof claims.email_verified === "boolean" ? claims : userinfo;
      const name = claims.name ?? userinfo.name;
      return {
        identity: identityFrom(config, {
          subject: claims.sub,
          email: typeof verifiedSource.email === "string" ? verifiedSource.email : "",
          emailVerified: verifiedSource.email_verified === true,
          name: typeof name === "string" ? name : "",
          // The ID token's claims win; userinfo fills in what the token leaves out.
          claims: { ...userinfo, ...claims }
        })
      };
    }
  };
}

export const genericOIDC = oidcProvider(discover);
