import { readCookie } from "../auth";
import type { Config } from "../config";
import { randomSecret, seal, sha256Base64URL, unseal } from "../crypto_helpers";
import { layout } from "../html";
import { isAdminByClaims, isAdminByEmail } from "./admin_rule";

/** Who a provider says signed in, mapped through the instance's admin rule. */
export type Identity = {
  subject: string;
  email: string;
  emailVerified: boolean;
  name: string;
  instanceAdmin: boolean;
};

/** A refusal is a reason to show the person; why it happened goes to the log. */
export type LoginResult = { identity: Identity } | { refusal: string };

/** Whom a provider's own form signed in, with no round trip to anyone, and where they were heading. */
export type Submitted = { identity: Identity; returnPath: string };

/** One way to sign in. Sessions, the people table and refusal pages are shared (session.ts). */
export interface LoginProvider {
  /**
   * `retried` marks an attempt restarted because its sign-in finished in another browser. `method` is the one a
   * provider's own sign-in page links to, for a provider that offers several.
   */
  start(config: Config, returnPath: string, retried: boolean, method: string | null): Promise<Response>;
  finish(config: Config, request: Request, url: URL): Promise<LoginResult>;
  /**
   * A form that provider's sign-in page posts to /auth/login, such as an address to email a link to: a page to show,
   * or, for a form that signs someone in itself, whom.
   */
  submit?(config: Config, request: Request): Promise<Response | Submitted>;
}

export const LOGIN_COOKIE = "__Host-artifacts_login";
export const START_AGAIN = "That sign-in link expired or was opened in another browser. Start again.";
export const COULD_NOT_VERIFY = "We could not verify that sign-in. Start again.";

export function cookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

/** A provider's own page, such as its sign-in form, centered under the mark, never cached. */
export function providerPage(title: string, body: string, status: number, cookies: string[] = [], head?: string): Response {
  const headers = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store" });
  for (const value of cookies) headers.append("set-cookie", value);
  return new Response(layout({ title, caller: null, body: `<main class="centered">\n<img class="mark" src="/brand/string-mark.svg" alt="" width="64" height="64">\n${body}\n</main>`, showSignIn: false, head }), { status, headers });
}

export function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const value of cookies) headers.append("set-cookie", value);
  return new Response(null, { status: 302, headers });
}

export function callbackURL(config: Config): string {
  return `${config.appOrigin}/auth/callback`;
}

export function refuse(reason: string, refusal: string): { refusal: string } {
  console.error(JSON.stringify({ message: "sign-in refused", reason }));
  return { refusal };
}

/**
 * Only paths on this app, so the sign-in round trip can never be turned into an open redirect.
 * Browsers drop tabs and newlines inside a URL and read "\" as "/", so input holding either is
 * refused rather than prefix-matched; and the path is checked the way a browser resolves it, since
 * "/.//evil.com" parses as ours but normalizes to "//evil.com".
 */
export function safeReturnPath(config: Config, value: string | null): string {
  if (!value || /[\u0000-\u001f\u007f\\]/.test(value)) return "/";
  try {
    const url = new URL(value, config.appOrigin);
    const path = `${url.pathname}${url.search}${url.hash}`;
    return url.origin === config.appOrigin && new URL(path, config.appOrigin).origin === config.appOrigin ? path : "/";
  } catch {
    return "/";
  }
}

export type LoginAttempt = { state: string; nonce: string; verifier: string; challenge: string };

const STATE_PURPOSE = "sign-in state";

/**
 * The state carries where the attempt returns, sealed, after its random part: a sign-in carried into
 * another browser, as from an app's in-app browser to Safari, arrives without this browser's cookie,
 * and the state is all it brings. Sealed, because a return path can hold a share or claim token that
 * the provider has no business seeing.
 */
export async function newLoginAttempt(config: Config, returnPath: string, retried: boolean): Promise<LoginAttempt> {
  const verifier = randomSecret();
  const sealed = await seal(config.signingKey, STATE_PURPOSE, JSON.stringify({ returnPath, retried }));
  return { state: `${randomSecret()}~${sealed}`, nonce: randomSecret(), verifier, challenge: await sha256Base64URL(verifier) };
}

/** Where a state this app made returns, and whether its attempt was a restart; null for any other value. */
export async function readState(config: Config, state: string | null): Promise<{ returnPath: string; retried: boolean } | null> {
  const sealed = state?.split("~")[1];
  const message = sealed ? await unseal(config.signingKey, STATE_PURPOSE, sealed) : null;
  if (!message) return null;
  const { returnPath, retried } = JSON.parse(message) as { returnPath?: unknown; retried?: unknown };
  return { returnPath: safeReturnPath(config, typeof returnPath === "string" ? returnPath : null), retried: retried === true };
}

/** Remembers the attempt and where it returns in this browser, for ten minutes unless the provider's step takes longer. */
export function attemptCookie(attempt: LoginAttempt, returnPath: string, maxAgeSeconds = 600): string {
  return cookie(LOGIN_COOKIE, `${attempt.state}.${attempt.nonce}.${attempt.verifier}.${encodeURIComponent(returnPath)}`, maxAgeSeconds);
}

/** Sends the browser to the provider, remembering the attempt and where to return. */
export function redirectToProvider(authorize: URL, attempt: LoginAttempt, returnPath: string): Response {
  return redirect(authorize.toString(), [attemptCookie(attempt, returnPath)]);
}

export type StoredAttempt = { state?: string; nonce?: string; verifier?: string; returnPath: string };

export function readLoginAttempt(config: Config, request: Request): StoredAttempt {
  // The first three parts hold no dots (base64url, and "~" in the state); the return path may have some.
  const [state, nonce, verifier, ...returnParts] = (readCookie(request, LOGIN_COOKIE) ?? "").split(".");
  let returnPath = "/";
  try {
    returnPath = safeReturnPath(config, decodeURIComponent(returnParts.join(".")));
  } catch {
    // A cookie that is not ours to decode returns to the gallery.
  }
  return { state, nonce, verifier, returnPath };
}

/** The checks every callback gets before anything is fetched: this browser's state, no error, a code. */
export function readCallback(url: URL, attempt: StoredAttempt): { code: string; nonce: string; verifier: string } | { refusal: string } {
  if (!attempt.state || attempt.state !== url.searchParams.get("state")) return { refusal: START_AGAIN };
  if (url.searchParams.has("error")) return { refusal: "Sign-in did not finish. Start again." };
  const code = url.searchParams.get("code");
  if (!code || !attempt.nonce || !attempt.verifier) return { refusal: START_AGAIN };
  return { code, nonce: attempt.nonce, verifier: attempt.verifier };
}

/** What assertClientCredentials found missing. The Worker shows it to whoever tried to sign in, so it names settings, never a value. */
export class ClientCredentialsError extends Error {}

export function assertClientCredentials(config: Config): { clientID: string; clientSecret: string } {
  const { clientID, clientSecret } = config.auth;
  if (clientID && clientSecret) return { clientID, clientSecret };
  const missing = clientID ? "AUTH_CLIENT_SECRET" : clientSecret ? "AUTH_CLIENT_ID" : null;
  throw new ClientCredentialsError(
    missing ? `${missing} is not set; run \`wrangler secret put ${missing}\`` : "AUTH_CLIENT_ID and AUTH_CLIENT_SECRET are not set; run `wrangler secret put` for each"
  );
}

export type Profile = { subject: string; email: string; emailVerified: boolean; name: string; claims: Record<string, unknown> };

export function identityFrom(config: Config, profile: Profile): Identity {
  const email = profile.email.trim().toLowerCase();
  const instanceAdmin = isAdminByEmail(config.auth, email) || isAdminByClaims(config.auth.adminRule, profile.claims);
  return { subject: profile.subject, email, emailVerified: profile.emailVerified, name: profile.name, instanceAdmin };
}
