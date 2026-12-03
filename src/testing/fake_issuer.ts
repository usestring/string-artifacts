// An OpenID provider for tests. It signs real RS256 or ES256 ID tokens with a key it publishes at its
// JWKS URL, and answers discovery, the token and userinfo endpoints through a stubbed fetch, so
// sign-in is exercised end to end: PKCE, state, nonce, client authentication and the signature check.
import { SESSION_COOKIE } from "../auth";
import { base64URLEncode, sha256Base64URL } from "../crypto_helpers";
import { APP } from "./fakes";

export type Account = {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  /** More claims for the ID token. */
  claims?: Record<string, unknown>;
};

export type IssuerShape = {
  /** Where the endpoints live; requests to any other origin are a test bug. */
  origin: string;
  /** The iss its tokens and discovery carry, when it differs from `origin` (Auth0 adds a trailing slash). */
  issuer?: string;
  /** Serves /.well-known/openid-configuration; Clerk's preset never asks for it. */
  discovery: boolean;
  paths: { authorize: string; token: string; userinfo: string | null; jwks: string };
  algorithm: "RS256" | "ES256";
  clientAuth: "client_secret_post" | "client_secret_basic";
  /** What userinfo adds to the standard claims for an account. */
  userinfoFor: (account: Account) => Record<string, unknown>;
};

type Grant = { account: Account; nonce: string; challenge: string; redirectURI: string; clientID: string };

const encoder = new TextEncoder();
const encodeJSON = (value: unknown) => base64URLEncode(encoder.encode(JSON.stringify(value)));

export function generateSigningKeys(algorithm: IssuerShape["algorithm"] = "RS256"): Promise<CryptoKeyPair> {
  return algorithm === "RS256"
    ? crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])
    : crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
}

export const GENERIC_SHAPE: Omit<IssuerShape, "origin"> = {
  discovery: true,
  paths: { authorize: "/authorize", token: "/token", userinfo: "/userinfo", jwks: "/jwks" },
  algorithm: "RS256",
  clientAuth: "client_secret_basic",
  userinfoFor: () => ({})
};

export class FakeIssuer {
  readonly kid = "ins_test";
  readonly clientID = "artifacts-client";
  readonly clientSecret = "client-secret";
  /** Merged over what the next sign-in's ID token, its JWS header, userinfo and discovery carry. */
  idTokenClaims: Record<string, unknown> = {};
  idTokenHeader: Record<string, unknown> = {};
  userinfo: Record<string, unknown> = {};
  discoveryOverrides: Record<string, unknown> = {};
  /** Signs ID tokens with this key instead of the published one, as a forger would. */
  forgeWith: CryptoKey | null = null;
  readonly calls: string[] = [];
  /** Each token request's client authentication as received, for asserting how the client sent it. */
  readonly tokenAuth: { header: string | null; bodySecret: string | null }[] = [];
  private readonly grants = new Map<string, Grant>();
  private readonly accessTokens = new Map<string, Account>();
  private codes = 0;

  protected constructor(
    readonly shape: IssuerShape,
    private readonly keys: CryptoKeyPair
  ) {}

  static async create(shape: Partial<IssuerShape> & { origin: string }): Promise<FakeIssuer> {
    const full = { ...GENERIC_SHAPE, ...shape };
    return new FakeIssuer(full, await generateSigningKeys(full.algorithm));
  }

  get issuer(): string {
    return this.shape.issuer ?? this.shape.origin;
  }

  /** The person approving at the provider's authorize page: returns the code it redirects back with. */
  approve(authorize: URL, account: Account): string {
    const code = `code_${++this.codes}`;
    this.grants.set(code, {
      account,
      nonce: authorize.searchParams.get("nonce") ?? "",
      challenge: authorize.searchParams.get("code_challenge") ?? "",
      redirectURI: authorize.searchParams.get("redirect_uri") ?? "",
      clientID: authorize.searchParams.get("client_id") ?? ""
    });
    return code;
  }

  /** Runs `work` with fetch answered by this issuer; any other host is a test bug. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    const realFetch = globalThis.fetch;
    globalThis.fetch = this.fetch as typeof fetch;
    try {
      return await work();
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  /** Drives /auth/login, the approval at the provider and /auth/callback the way a browser does. */
  async signIn(send: (request: Request) => Promise<Response>, account: Account, returnPath = "/"): Promise<Response> {
    const login = await this.run(() => send(new Request(`${APP}/auth/login?return=${encodeURIComponent(returnPath)}`)));
    const authorize = new URL(login.headers.get("location") ?? "");
    const loginCookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    const code = this.approve(authorize, account);
    const callback = new URL(`${APP}/auth/callback`);
    callback.search = new URLSearchParams({ code, state: authorize.searchParams.get("state") ?? "", iss: this.issuer }).toString();
    return this.run(() => send(new Request(callback, { headers: { cookie: loginCookie } })));
  }

  async sign(claims: Record<string, unknown>): Promise<string> {
    const header = encodeJSON({ alg: this.shape.algorithm, typ: "JWT", kid: this.kid, ...this.idTokenHeader });
    const payload = encodeJSON(claims);
    const algorithm = this.shape.algorithm === "RS256" ? "RSASSA-PKCS1-v1_5" : { name: "ECDSA", hash: "SHA-256" };
    const signature = await crypto.subtle.sign(algorithm, this.forgeWith ?? this.keys.privateKey, encoder.encode(`${header}.${payload}`));
    return `${header}.${payload}.${base64URLEncode(new Uint8Array(signature))}`;
  }

  private readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const { origin, paths } = this.shape;
    if (url.origin !== origin) throw new Error(`the test fetched ${request.url}, which is not ${origin}`);
    this.calls.push(url.pathname);
    if (url.pathname === "/.well-known/openid-configuration" && this.shape.discovery) {
      return Response.json({
        issuer: this.issuer,
        authorization_endpoint: `${origin}${paths.authorize}`,
        token_endpoint: `${origin}${paths.token}`,
        ...(paths.userinfo ? { userinfo_endpoint: `${origin}${paths.userinfo}` } : {}),
        jwks_uri: `${origin}${paths.jwks}`,
        id_token_signing_alg_values_supported: [this.shape.algorithm],
        token_endpoint_auth_methods_supported: [this.shape.clientAuth],
        ...this.discoveryOverrides
      });
    }
    if (url.pathname === paths.jwks) {
      const jwk = await crypto.subtle.exportKey("jwk", this.keys.publicKey);
      return Response.json({ keys: [{ ...jwk, kid: this.kid, use: "sig", alg: this.shape.algorithm }] });
    }
    if (url.pathname === paths.token && request.method === "POST") return this.token(request);
    if (paths.userinfo && url.pathname === paths.userinfo) return this.userinfoFor(request.headers.get("authorization"));
    throw new Error(`the fake issuer has no ${request.method} ${url.pathname}`);
  };

  /** RFC 6749 §2.3.1: a client authenticates with exactly the method it was registered with. */
  private clientAuthenticated(request: Request, form: FormData): boolean {
    const header = request.headers.get("authorization");
    const bodySecret = form.get("client_secret") === null ? null : String(form.get("client_secret"));
    this.tokenAuth.push({ header, bodySecret });
    if (this.shape.clientAuth === "client_secret_post") return header === null && bodySecret === this.clientSecret && form.get("client_id") === this.clientID;
    const [id, secret] = atob(header?.replace(/^Basic /, "") ?? "").split(":").map((part) => decodeURIComponent(part.replace(/\+/g, " ")));
    return bodySecret === null && id === this.clientID && secret === this.clientSecret;
  }

  private async token(request: Request): Promise<Response> {
    const form = await request.formData();
    if (!this.clientAuthenticated(request, form)) return Response.json({ error: "invalid_client" }, { status: 401 });
    const code = String(form.get("code"));
    const grant = this.grants.get(code);
    this.grants.delete(code);
    const valid =
      grant !== undefined &&
      form.get("grant_type") === "authorization_code" &&
      form.get("client_id") === grant.clientID &&
      form.get("redirect_uri") === grant.redirectURI &&
      (await sha256Base64URL(String(form.get("code_verifier") ?? ""))) === grant.challenge;
    if (!valid || !grant) return Response.json({ error: "invalid_grant" }, { status: 400 });

    const accessToken = `at_${crypto.randomUUID()}`;
    this.accessTokens.set(accessToken, grant.account);
    const now = Math.floor(Date.now() / 1000);
    const idToken = await this.sign({
      iss: this.issuer,
      sub: grant.account.sub,
      aud: this.clientID,
      iat: now,
      exp: now + 600,
      nonce: grant.nonce,
      email: grant.account.email,
      email_verified: grant.account.emailVerified,
      name: grant.account.name,
      ...grant.account.claims,
      ...this.idTokenClaims
    });
    return Response.json({ access_token: accessToken, token_type: "Bearer", expires_in: 3600, id_token: idToken });
  }

  private userinfoFor(authorization: string | null): Response {
    const account = this.accessTokens.get(authorization?.replace(/^Bearer /, "") ?? "");
    if (!account) return Response.json({ error: "invalid_token" }, { status: 401 });
    return Response.json({
      sub: account.sub,
      email: account.email,
      email_verified: account.emailVerified,
      name: account.name,
      ...this.shape.userinfoFor(account),
      ...this.userinfo
    });
  }
}

/** The session cookie a sign-in set, as a browser would send it back. */
export function sessionCookieFrom(response: Response): string | null {
  return response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`) && !cookie.startsWith(`${SESSION_COOKIE}=;`))?.split(";")[0] ?? null;
}
