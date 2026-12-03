import { getBase64Decoded } from "./crypto_helpers";

/** A token that failed a check. The reason is for the log; the person only hears that sign-in failed. */
export class TokenRejected extends Error {}

export type IDTokenClaims = {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  azp?: string;
  nonce?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
};

export const SIGNING_ALGORITHMS = ["RS256", "ES256"] as const;
export type SigningAlgorithm = (typeof SIGNING_ALGORITHMS)[number];

/** Who signs a token and how: `algorithms` are the ones this issuer signs with, and a token naming any other is refused. */
export type Signer = { issuer: string; jwksURL: string; algorithms: readonly SigningAlgorithm[]; jwksHeaders?: Record<string, string> };

export type Expected = Signer & { audience: string; nonce: string };

const CLOCK_SKEW_SECONDS = 60;

/** OpenID Connect Core §3.1.3.7, for RS256 and ES256. */
export async function verifyIDToken(idToken: string, expected: Expected, now = Date.now()): Promise<IDTokenClaims> {
  const claims = (await verifySignedToken("ID token", idToken, expected, now)) as Partial<IDTokenClaims>;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(expected.audience) || (audiences.length > 1 && claims.azp !== expected.audience)) {
    throw new TokenRejected("the ID token was issued to another client");
  }
  if (!expected.nonce || claims.nonce !== expected.nonce) throw new TokenRejected("the ID token's nonce is not this sign-in's");
  if (typeof claims.sub !== "string" || claims.sub === "") throw new TokenRejected("the ID token has no subject");
  return claims as IDTokenClaims;
}

/**
 * The claims of an RS256 or ES256 JWT whose signature verifies against the signer's JWKS, that the signer issued and
 * that is within its lifetime (RFC 7519 §7.2). `kind` names the token in each reason.
 */
export async function verifySignedToken(kind: string, token: string, signer: Signer, now = Date.now()): Promise<Record<string, unknown>> {
  const segments = token.split(".");
  if (segments.length !== 3) throw new TokenRejected(`the ${kind} is not a signed JWT`);
  const [encodedHeader, encodedPayload, encodedSignature] = segments;
  const header = decodeSegment(encodedHeader) as { alg?: unknown; kid?: unknown };
  // WHY: the token's alg only picks among algorithms configured here, so "none" or an HMAC token cannot pass.
  const algorithm = signer.algorithms.find((allowed) => allowed === header.alg);
  if (!algorithm) throw new TokenRejected(`the ${kind} is signed with ${String(header.alg)}, not ${signer.algorithms.join(" or ")}`);
  const key = await getSigningKey(signer, header.kid, algorithm);
  const signature = getBase64Decoded(encodedSignature);
  const signed = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`);
  const verifyWith = algorithm === "RS256" ? "RSASSA-PKCS1-v1_5" : { name: "ECDSA", hash: "SHA-256" };
  // ES256 signatures are the 64-byte r || s pair (RFC 7518 §3.4), the form WebCrypto verifies.
  if (!signature || (algorithm === "ES256" && signature.length !== 64) || !(await crypto.subtle.verify(verifyWith, key, signature, signed))) {
    throw new TokenRejected(`the ${kind}'s signature does not verify`);
  }

  const claims = decodeSegment(encodedPayload) as { iss?: unknown; exp?: unknown; nbf?: unknown };
  const seconds = now / 1000;
  if (claims.iss !== signer.issuer) throw new TokenRejected(`the ${kind} was issued by ${String(claims.iss)}`);
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS <= seconds) throw new TokenRejected(`the ${kind} has expired`);
  if (typeof claims.nbf === "number" && claims.nbf - CLOCK_SKEW_SECONDS > seconds) throw new TokenRejected(`the ${kind} is not valid yet`);
  return claims;
}

async function getSigningKey(signer: Signer, kid: unknown, algorithm: SigningAlgorithm): Promise<CryptoKey> {
  const { jwksURL } = signer;
  const response = await fetch(jwksURL, { headers: { accept: "application/json", ...signer.jwksHeaders } });
  if (!response.ok) throw new Error(`fetching ${jwksURL} failed with ${response.status}`);
  const { keys = [] } = (await response.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
  const kty = algorithm === "RS256" ? "RSA" : "EC";
  const jwk = keys.find(
    (candidate) =>
      candidate.kid === kid &&
      candidate.kty === kty &&
      (candidate.alg === undefined || candidate.alg === algorithm) &&
      (candidate.use === undefined || candidate.use === "sig")
  );
  if (algorithm === "RS256") {
    if (!jwk?.n || !jwk.e) throw new TokenRejected(`no RSA key ${String(kid)} in the issuer's JWKS`);
    return crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
  }
  if (jwk?.crv !== "P-256" || !jwk.x || !jwk.y) throw new TokenRejected(`no P-256 key ${String(kid)} in the issuer's JWKS`);
  return crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
}

function decodeSegment(segment: string): Record<string, unknown> {
  const bytes = getBase64Decoded(segment);
  if (!bytes) throw new TokenRejected("a token segment is not base64url");
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new TokenRejected("a token segment is not JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new TokenRejected("a token segment is not a JSON object");
  return parsed as Record<string, unknown>;
}
