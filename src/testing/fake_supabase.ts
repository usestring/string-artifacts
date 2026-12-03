// Supabase Auth for tests: the PKCE flows its API runs (an OAuth provider through /authorize, an emailed link from
// /otp, SAML from /sso, then /token?grant_type=pkce), with access tokens signed by a key it publishes at its JWKS URL,
// answered through a stubbed fetch. Paths and fields follow supabase/auth's internal/api (external.go, otp.go, sso.go,
// token.go, jwks.go, settings.go).
import { base64URLEncode, sha256Base64URL } from "../crypto_helpers";
import { generateSigningKeys } from "./fake_issuer";
import { APP } from "./fakes";

export const SUPABASE_AUTH = "https://project.supabase.test/auth/v1";
export const PUBLISHABLE_KEY = "sb_publishable_test-project-key";
const IDP = "https://idp.acme.test/saml";

export type SupabaseAccount = {
  id: string;
  email: string;
  /** Whether the account's email_confirmed_at is set. */
  confirmed: boolean;
  appMetadata?: Record<string, unknown>;
  userMetadata?: Record<string, unknown>;
  /** What a Custom Access Token Hook adds to the access token. */
  hookClaims?: Record<string, unknown>;
};

type Flow = { challenge: string; redirectTo: string };

const encoder = new TextEncoder();
const encodeJSON = (value: unknown) => base64URLEncode(encoder.encode(JSON.stringify(value)));

export class FakeSupabase {
  readonly kid = "supabase-test-key";
  /** What the next access token is signed with; HS256 is a project still on its legacy JWT secret. */
  algorithm: "ES256" | "RS256" | "HS256" = "ES256";
  /** /settings' mailer_autoconfirm: Confirm email turned off. */
  mailerAutoconfirm = false;
  /** Set to make /settings fail. */
  settingsStatus = 200;
  /** Merged over the next access token's claims. */
  tokenClaims: Record<string, unknown> = {};
  /** Signs access tokens with this key instead of the published one, as a forger would. */
  forgeWith: CryptoKey | null = null;
  /** The email domains with a SAML provider, and whether SAML is on at all. */
  ssoDomains = new Set(["acme.test"]);
  samlEnabled = true;
  /** Each call as "METHOD /path", the API key checked on every one the browser does not make. */
  readonly calls: string[] = [];
  /** The bodies /otp and /sso received, with /otp's redirect_to. */
  readonly posted: { path: string; body: Record<string, unknown>; redirectTo: string | null }[] = [];
  private readonly emailedLinks: Flow[] = [];
  private readonly singleSignOns = new Map<string, Flow>();
  /** Codes not yet redeemed, with the flow and the account each signs in. */
  private readonly codes = new Map<string, Flow & { account: SupabaseAccount }>();
  private readonly keys: Map<"ES256" | "RS256", CryptoKeyPair>;

  private constructor(keys: Map<"ES256" | "RS256", CryptoKeyPair>) {
    this.keys = keys;
  }

  static async create(): Promise<FakeSupabase> {
    return new FakeSupabase(new Map([["ES256", await generateSigningKeys("ES256")], ["RS256", await generateSigningKeys("RS256")]]));
  }

  /** Runs `work` with fetch answered by this project; any other host is a test bug. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    const realFetch = globalThis.fetch;
    globalThis.fetch = this.fetch as typeof fetch;
    try {
      return await work();
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  /** The person finishing at the OAuth provider: the callback /authorize's flow sends the browser to. */
  approve(authorize: URL, account: SupabaseAccount): string {
    const params = authorize.searchParams;
    if (`${authorize.origin}${authorize.pathname}` !== `${SUPABASE_AUTH}/authorize` || !params.get("provider")) throw new Error(`not an authorize URL: ${authorize}`);
    if (params.get("code_challenge_method") !== "s256") throw new Error("authorize without PKCE");
    return this.issueCode({ challenge: params.get("code_challenge") ?? "", redirectTo: params.get("redirect_to") ?? "" }, account);
  }

  /** The person opening the newest emailed link: Supabase's /verify confirms the address and redirects with a code. */
  openLink(account: SupabaseAccount): string {
    const flow = this.emailedLinks.pop();
    if (!flow) throw new Error("no email link was sent");
    return this.issueCode(flow, { ...account, confirmed: true });
  }

  /** The person signing in at the identity provider /sso sent them to; its ACS redirects with a code. */
  approveSingleSignOn(identityProvider: string, account: SupabaseAccount): string {
    const relayState = new URL(identityProvider).searchParams.get("RelayState") ?? "";
    const flow = this.singleSignOns.get(relayState);
    if (!flow) throw new Error(`no SSO flow ${relayState}`);
    this.singleSignOns.delete(relayState);
    return this.issueCode(flow, account);
  }

  private issueCode(flow: Flow, account: SupabaseAccount): string {
    const code = crypto.randomUUID();
    this.codes.set(code, { ...flow, account });
    const callback = new URL(flow.redirectTo);
    callback.searchParams.set("code", code);
    return callback.toString();
  }

  private readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!request.url.startsWith(`${SUPABASE_AUTH}/`)) throw new Error(`the test fetched ${request.url}, which is not ${SUPABASE_AUTH}`);
    const path = url.pathname.slice(new URL(SUPABASE_AUTH).pathname.length);
    this.calls.push(`${request.method} ${path}`);
    if (request.headers.get("apikey") !== PUBLISHABLE_KEY) return Response.json({ message: "Invalid API key" }, { status: 401 });
    if (path === "/settings" && this.settingsStatus !== 200) return new Response("unavailable", { status: this.settingsStatus });
    if (path === "/settings") return Response.json({ external: { email: true }, disable_signup: false, mailer_autoconfirm: this.mailerAutoconfirm, saml_enabled: this.samlEnabled });
    if (path === "/.well-known/jwks.json") return this.jwks();
    const body = request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : {};
    if (path === "/otp" && request.method === "POST") {
      this.posted.push({ path, body, redirectTo: url.searchParams.get("redirect_to") });
      this.emailedLinks.push({ challenge: String(body.code_challenge), redirectTo: url.searchParams.get("redirect_to") ?? "" });
      return Response.json({});
    }
    if (path === "/sso" && request.method === "POST") {
      this.posted.push({ path, body, redirectTo: null });
      if (!this.samlEnabled) return Response.json({ code: 404, error_code: "saml_provider_disabled", msg: "SAML 2.0 is disabled" }, { status: 404 });
      if (!this.ssoDomains.has(String(body.domain))) {
        return Response.json({ code: 404, error_code: "sso_provider_not_found", msg: "No SSO provider assigned for this domain" }, { status: 404 });
      }
      const relayState = crypto.randomUUID();
      this.singleSignOns.set(relayState, { challenge: String(body.code_challenge), redirectTo: String(body.redirect_to) });
      return Response.json({ url: `${IDP}?SAMLRequest=request&RelayState=${relayState}` });
    }
    if (path === "/token" && url.searchParams.get("grant_type") === "pkce" && request.method === "POST") return this.token(body);
    throw new Error(`the fake Supabase has no ${request.method} ${path}`);
  };

  private async jwks(): Promise<Response> {
    const keys = await Promise.all(
      [...this.keys].map(async ([algorithm, pair]) => ({ ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: `${this.kid}-${algorithm}`, alg: algorithm, use: "sig" }))
    );
    return Response.json({ keys });
  }

  private async token(body: Record<string, unknown>): Promise<Response> {
    const flow = this.codes.get(String(body.auth_code));
    if (!flow) return Response.json({ code: 404, error_code: "flow_state_not_found", msg: "invalid flow state, no valid flow state found" }, { status: 404 });
    if ((await sha256Base64URL(String(body.code_verifier ?? ""))) !== flow.challenge) {
      return Response.json({ code: 400, error_code: "bad_code_verifier", msg: "code challenge does not match previously saved code verifier" }, { status: 400 });
    }
    this.codes.delete(String(body.auth_code));
    const { account } = flow;
    const now = Math.floor(Date.now() / 1000);
    const accessToken = await this.sign({
      iss: SUPABASE_AUTH,
      sub: account.id,
      aud: "authenticated",
      exp: now + 3600,
      iat: now,
      email: account.email,
      phone: "",
      app_metadata: account.appMetadata ?? { provider: "email", providers: ["email"] },
      user_metadata: account.userMetadata ?? {},
      role: "authenticated",
      aal: "aal1",
      session_id: crypto.randomUUID(),
      is_anonymous: false,
      ...account.hookClaims,
      ...this.tokenClaims
    });
    return Response.json({
      access_token: accessToken,
      token_type: "bearer",
      expires_in: 3600,
      expires_at: now + 3600,
      refresh_token: "refresh-token",
      user: {
        id: account.id,
        aud: "authenticated",
        role: "authenticated",
        email: account.email,
        email_confirmed_at: account.confirmed ? new Date().toISOString() : null,
        app_metadata: account.appMetadata ?? {},
        user_metadata: account.userMetadata ?? {}
      }
    });
  }

  private async sign(claims: Record<string, unknown>): Promise<string> {
    const header = encodeJSON({ alg: this.algorithm, typ: "JWT", ...(this.algorithm === "HS256" ? {} : { kid: `${this.kid}-${this.algorithm}` }) });
    const payload = encodeJSON(claims);
    const signed = encoder.encode(`${header}.${payload}`);
    let signature: ArrayBuffer;
    if (this.algorithm === "HS256") {
      const secret = await crypto.subtle.importKey("raw", encoder.encode("legacy-jwt-secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      signature = await crypto.subtle.sign("HMAC", secret, signed);
    } else {
      const algorithm = this.algorithm === "RS256" ? "RSASSA-PKCS1-v1_5" : { name: "ECDSA", hash: "SHA-256" };
      const key = this.forgeWith ?? this.keys.get(this.algorithm)?.privateKey;
      if (!key) throw new Error(`no ${this.algorithm} key`);
      signature = await crypto.subtle.sign(algorithm, key, signed);
    }
    return `${header}.${payload}.${base64URLEncode(new Uint8Array(signature))}`;
  }
}

/** The login cookie a response set, as the browser sends it back. */
export function loginCookieOf(response: Response): string {
  return (response.headers.getSetCookie().find((value) => value.startsWith("__Host-artifacts_login=")) ?? "").split(";")[0];
}

/** A form post from the app's own page, as the browser sends it. */
export function postForm(path: string, fields: Record<string, string>, cookie = ""): Request {
  return new Request(`${APP}${path}`, { method: "POST", headers: { origin: APP, ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(fields) });
}
