import type { Config } from "../config";
import { getBase64Decoded } from "../crypto_helpers";
import { escapeHTML, layout } from "../html";
import { SIGNING_ALGORITHMS, TokenRejected, verifySignedToken } from "../id_token";
import { EMAIL } from "./admin_rule";
import {
  attemptCookie,
  callbackURL,
  COULD_NOT_VERIFY,
  identityFrom,
  newLoginAttempt,
  readLoginAttempt,
  redirectToProvider,
  refuse,
  safeReturnPath,
  START_AGAIN,
  type LoginAttempt,
  type LoginProvider,
  type LoginResult
} from "./provider";
import { isOAuthMethod, type SupabaseMethod } from "./supabase_settings";

type Project = { auth: string; key: string; methods: SupabaseMethod[] };
type SupabaseUser = { id?: unknown; email?: unknown; email_confirmed_at?: unknown; user_metadata?: unknown };

const LEGACY_SECRET =
  "Supabase signs this project's access tokens with its legacy JWT secret (HS256), which only a holder of that secret can verify; create an asymmetric signing key under Project Settings → JWT Keys and rotate to it (docs/auth/supabase.md)";
const AUTOCONFIRM =
  "Supabase Auth confirms email addresses without checking them (Confirm email is off), so an OAuth account could claim any address; turn on Confirm email under Authentication → Sign In / Providers (docs/auth/supabase.md)";
// WHY: Supabase's email links last an hour unless the project shortens them, and the attempt must outlive the link.
const EMAIL_LINK_SECONDS = 3600;
// WHY: Supabase Auth asks Keycloak for profile and email only, and Keycloak's userinfo endpoint answers only a token
// with openid, so Supabase's Keycloak guide adds it at sign-in, as here.
const EXTRA_SCOPES: Record<string, string> = { keycloak: "openid" };

function projectOf(config: Config): Project {
  const { supabase } = config.auth;
  if (!supabase) throw new Error("the Supabase sign-in provider ran without AUTH_PROVIDER=supabase");
  return { auth: config.auth.issuer, key: supabase.publishableKey, methods: supabase.methods };
}

/** Supabase Auth's API, which its gateway answers only for a request carrying the project's key. */
function call(project: Project, path: string, json?: Record<string, unknown>): Promise<Response> {
  const headers: Record<string, string> = { apikey: project.key, accept: "application/json" };
  if (json) headers["content-type"] = "application/json";
  return fetch(`${project.auth}${path}`, json ? { method: "POST", headers, body: JSON.stringify(json) } : { headers });
}

/** Supabase Auth's error_code, and the whole error in brief for the log. */
async function errorOf(response: Response): Promise<{ code: string; summary: string }> {
  const text = await response.text();
  let body: { error_code?: unknown; msg?: unknown; message?: unknown } = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) body = parsed;
  } catch {
    // A gateway in front of Supabase Auth may answer in plain text.
  }
  const code = typeof body.error_code === "string" ? body.error_code : "";
  const message = typeof body.msg === "string" ? body.msg : typeof body.message === "string" ? body.message : text;
  return { code, summary: `${response.status} ${code} ${message}`.replace(/\s+/g, " ").slice(0, 300) };
}

async function unexpected(path: string, response: Response): Promise<Error> {
  const hint = response.status === 401 ? "; check AUTH_SUPABASE_PUBLISHABLE_KEY" : "";
  return new Error(`Supabase Auth's ${path} answered ${(await errorOf(response)).summary}${hint}`);
}

/**
 * With Confirm email off, Supabase Auth confirms whatever address an OAuth provider gives it, verified or not
 * (createAccountFromExternalIdentity in supabase/auth), so email_confirmed_at would vouch for an address nobody checked.
 */
async function assertConfirmsEmail(project: Project): Promise<void> {
  const response = await call(project, "/settings");
  if (!response.ok) throw await unexpected("/settings", response);
  const settings = (await response.json()) as { mailer_autoconfirm?: unknown };
  if (settings.mailer_autoconfirm !== false) throw new Error(AUTOCONFIRM);
}

/** The alg a JWT's header names, read before anything in it is trusted. */
function algorithmOf(token: string): unknown {
  const header = getBase64Decoded(token.split(".")[0]);
  try {
    return header ? (JSON.parse(new TextDecoder().decode(header)) as { alg?: unknown }).alg : undefined;
  } catch {
    return undefined;
  }
}

/** The name to show, which the person may have set themselves: it is only ever displayed. */
function nameOf(metadata: unknown): string {
  const { full_name, name } = (typeof metadata === "object" && metadata !== null ? metadata : {}) as { full_name?: unknown; name?: unknown };
  const value = typeof full_name === "string" && full_name ? full_name : name;
  return typeof value === "string" ? value.slice(0, 200) : "";
}

function page(title: string, body: string, status: number, cookies: string[] = [], head?: string): Response {
  const headers = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store" });
  for (const value of cookies) headers.append("set-cookie", value);
  return new Response(layout({ title, caller: null, body: `<main class="centered">\n<img class="mark" src="/brand/string-mark.svg" alt="" width="64" height="64">\n${body}\n</main>`, showSignIn: false, head }), { status, headers });
}

/**
 * The OAuth providers as links, which sign-in's redirect to Supabase may follow under the page's form-action, then
 * one address field for an emailed link and single sign-on.
 */
function signInPage(project: Project, returnPath: string, notice: string | null = null, status = 200, email = ""): Response {
  const back = encodeURIComponent(returnPath);
  const links = project.methods
    .filter((method) => isOAuthMethod(method.name))
    .map((method) => `<a class="button" href="/auth/login?method=${encodeURIComponent(method.name)}&amp;return=${back}">Continue with ${escapeHTML(method.label)}</a>`);
  const byAddress = project.methods.filter((method) => !isOAuthMethod(method.name));
  const buttons = byAddress.map(
    (method, index) =>
      `<button${index === 0 ? ' class="primary"' : ""} type="submit" name="method" value="${method.name}">${method.name === "email" ? "Email me a sign-in link" : "Continue with single sign-on"}</button>`
  );
  const form = byAddress.length
    ? `<form class="stacked" method="post" action="/auth/login"><input type="hidden" name="return" value="${escapeHTML(returnPath)}">
<label>Email <input type="email" name="email" required autocomplete="email" value="${escapeHTML(email)}"></label>
${buttons.join("\n")}</form>`
    : "";
  return page(
    "Sign in",
    `<h1>Sign in to String Artifacts</h1>
${notice ? `<p class="notice">${escapeHTML(notice)}</p>` : ""}
${links.length ? `<div class="sign-in-methods">\n${links.join("\n")}\n</div>` : ""}
${links.length && form ? '<p class="muted small">or</p>' : ""}
${form}`,
    status
  );
}

async function sendLink(config: Config, project: Project, attempt: LoginAttempt, email: string, returnPath: string): Promise<Response> {
  const response = await call(project, `/otp?redirect_to=${encodeURIComponent(callbackURL(config))}`, {
    email,
    create_user: true,
    code_challenge: attempt.challenge,
    code_challenge_method: "s256"
  });
  if (response.status === 429) {
    const { summary } = await errorOf(response);
    const { refusal } = refuse(`Supabase Auth limited sign-in emails: ${summary}`, "Too many sign-in emails have gone out; wait a few minutes and try again.");
    return signInPage(project, returnPath, refusal, 429, email);
  }
  // WHY: Supabase answers 422 when sign-ups are off and the address has no account, and 400 for an address it refuses.
  if (response.status === 400 || response.status === 422) {
    const { summary } = await errorOf(response);
    const { refusal } = refuse(`Supabase Auth would not email the address: ${summary}`, "We could not send a sign-in link to that address.");
    return signInPage(project, returnPath, refusal, 400, email);
  }
  if (!response.ok) throw await unexpected("/otp", response);
  await response.body?.cancel();
  return page(
    "Check your email",
    `<h1>Check your email</h1>
<p class="lead">We sent a sign-in link to <strong>${escapeHTML(email)}</strong>. Open it in this browser to finish signing in.</p>
<p><a href="/auth/login?return=${encodeURIComponent(returnPath)}">Use another address</a></p>`,
    200,
    [attemptCookie(attempt, returnPath, EMAIL_LINK_SECONDS)]
  );
}

/**
 * SAML through the provider Supabase Auth has for the address's domain. The browser goes on by a refresh, not a
 * redirect: the form that posted here may only send it to this app (form-action), and the identity provider is not
 * known until now.
 */
async function startSingleSignOn(config: Config, project: Project, attempt: LoginAttempt, email: string, returnPath: string): Promise<Response> {
  const domain = email.slice(email.lastIndexOf("@") + 1);
  const response = await call(project, "/sso", {
    domain,
    redirect_to: callbackURL(config),
    skip_http_redirect: true,
    code_challenge: attempt.challenge,
    code_challenge_method: "s256"
  });
  if (response.status === 404) {
    const { code, summary } = await errorOf(response);
    // WHY: SAML off for the whole project is the operator's to fix; no provider for one domain is the person's to hear.
    if (code === "saml_provider_disabled") throw new Error(`AUTH_SUPABASE_METHODS offers sso, but the Supabase project has SAML 2.0 turned off: ${summary}`);
    const { refusal } = refuse(`Supabase Auth has no single sign-on for ${domain}: ${summary}`, `Single sign-on is not set up for ${domain}.`);
    return signInPage(project, returnPath, refusal, 404, email);
  }
  if (!response.ok) throw await unexpected("/sso", response);
  const { url } = (await response.json()) as { url?: unknown };
  if (typeof url !== "string" || !/^https?:\/\//.test(url)) throw new Error("Supabase Auth's /sso answer named no address for the identity provider");
  return page(
    "Single sign-on",
    `<h1>Continuing to your organization's sign-in</h1>
<p><a class="button primary" href="${escapeHTML(url)}">Continue</a></p>`,
    200,
    [attemptCookie(attempt, returnPath)],
    `<meta http-equiv="refresh" content="0;url=${escapeHTML(url)}">`
  );
}

/**
 * Supabase Auth as the login provider, through its own PKCE flow, with no Supabase client in the browser. Each OAuth
 * provider, custom:<identifier> ones included, starts at /authorize; email links and SAML single sign-on start from
 * an address posted here. All of them return a code to /auth/callback, which only this browser's verifier redeems.
 */
export const supabase: LoginProvider = {
  async start(config, returnPath, retried, method) {
    const project = projectOf(config);
    const only = project.methods.length === 1 ? project.methods[0] : undefined;
    const chosen = method === null ? only : project.methods.find((offered) => offered.name === method.toLowerCase());
    if (!chosen || !isOAuthMethod(chosen.name)) return signInPage(project, returnPath);
    await assertConfirmsEmail(project);
    const attempt = await newLoginAttempt(config, returnPath, retried);
    const authorize = new URL(`${project.auth}/authorize`);
    authorize.search = new URLSearchParams({
      provider: chosen.name,
      ...(EXTRA_SCOPES[chosen.name] ? { scopes: EXTRA_SCOPES[chosen.name] } : {}),
      redirect_to: callbackURL(config),
      code_challenge: attempt.challenge,
      code_challenge_method: "s256"
    }).toString();
    return redirectToProvider(authorize, attempt, returnPath);
  },

  async submit(config, request) {
    const project = projectOf(config);
    const form = await request.formData().catch(() => null);
    const returnPath = safeReturnPath(config, form ? String(form.get("return") ?? "") : null);
    const method = project.methods.find((offered) => offered.name === String(form?.get("method") ?? ""));
    if (!form || !method || isOAuthMethod(method.name)) return signInPage(project, returnPath, "Choose a way to sign in.", 400);
    const email = String(form.get("email") ?? "").trim().toLowerCase();
    if (!EMAIL.test(email)) return signInPage(project, returnPath, "Enter your email address.", 400, email);
    const { allowedDomains } = config.auth;
    // WHY: turned away here, before Supabase emails the address or makes it an account.
    if (allowedDomains.length && !allowedDomains.some((domain) => email.endsWith(`@${domain}`))) {
      const domains = allowedDomains.map((domain) => `@${domain}`).join(" or ");
      return signInPage(project, returnPath, `Only ${domains} email addresses can sign in here.`, 403, email);
    }
    const attempt = await newLoginAttempt(config, returnPath, false);
    return method.name === "email" ? sendLink(config, project, attempt, email, returnPath) : startSingleSignOn(config, project, attempt, email, returnPath);
  },

  async finish(config, request, url): Promise<LoginResult> {
    const project = projectOf(config);
    const attempt = readLoginAttempt(config, request);
    // WHY: anyone can write an error into a link to the callback, so what Supabase says goes to the log, not the page.
    if (url.searchParams.has("error")) {
      const reported = `${url.searchParams.get("error_code") ?? url.searchParams.get("error")}: ${url.searchParams.get("error_description") ?? ""}`;
      return refuse(`Supabase Auth reported ${reported.slice(0, 300)}`, "Sign-in did not finish. Start again.");
    }
    const code = url.searchParams.get("code");
    // WHY: Supabase returns no state of ours; the verifier only this browser holds is what binds the code to it (RFC 9700 §2.1).
    if (!code || !attempt.verifier) return { refusal: START_AGAIN };
    const response = await call(project, "/token?grant_type=pkce", { auth_code: code, code_verifier: attempt.verifier });
    if ([400, 403, 404, 422].includes(response.status)) return refuse(`Supabase Auth refused the code: ${(await errorOf(response)).summary}`, START_AGAIN);
    if (!response.ok) throw await unexpected("/token", response);
    const { access_token: token, user } = (await response.json()) as { access_token?: unknown; user?: SupabaseUser };
    if (typeof token !== "string" || typeof user?.id !== "string") throw new Error("Supabase Auth's token response had no access_token or user");
    if (algorithmOf(token) === "HS256") throw new Error(LEGACY_SECRET);

    let claims: Record<string, unknown>;
    try {
      claims = await verifySignedToken("access token", token, {
        issuer: project.auth,
        jwksURL: `${project.auth}/.well-known/jwks.json`,
        algorithms: SIGNING_ALGORITHMS,
        jwksHeaders: { apikey: project.key }
      });
    } catch (error) {
      if (error instanceof TokenRejected) return refuse(error.message, COULD_NOT_VERIFY);
      throw error;
    }
    if (claims.sub !== user.id) return refuse("the access token names another user than the token response", COULD_NOT_VERIFY);
    // WHY: a code started by an emailed link or SSO, or before Confirm email was turned off, still lands here.
    await assertConfirmsEmail(project);
    return {
      identity: identityFrom(config, {
        subject: user.id,
        // The address and whether it is confirmed come from the account itself; a Custom Access Token Hook may rewrite claims.
        email: typeof user.email === "string" ? user.email : "",
        emailVerified: typeof user.email_confirmed_at === "string" && user.email_confirmed_at !== "",
        name: nameOf(user.user_metadata),
        claims
      })
    };
  }
};
