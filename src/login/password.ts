import type { Config } from "../config";
import { escapeHTML } from "../html";
import {
  assertAllowedAddress,
  attemptsKey,
  linkHolder,
  MAX_PASSWORD,
  MIN_PASSWORD,
  normalizedPassword,
  PASSWORD_HINT,
  passwordProblem,
  passwordsEnabled,
  PASSWORDS_MIGRATION,
  rehash,
  setPasswordWithLink,
  storedPassword
} from "../passwords";
import { HTTPError } from "../errors";
import { isCurrentHash } from "../password_hashing";
import { EMAIL } from "./admin_rule";
import { identityFrom, providerPage, refuse, safeReturnPath, START_AGAIN, type LoginProvider, type Submitted } from "./provider";

/** The one answer to an unknown address and to a wrong password, so the page tells no one which addresses have accounts. */
export const WRONG_PASSWORD = "Wrong email address or password.";
const NOT_SET_UP = `Password sign-in is not set up on this server yet: its database needs migrations/${PASSWORDS_MIGRATION}.`;
const DEAD_LINK = "This link no longer works: it expired, was used, or a newer one replaced it. Ask an admin for a new link.";

function signInPage(returnPath: string, notice: string | null = null, status = 200, email = ""): Response {
  return providerPage(
    "Sign in",
    `<h1>Sign in to String Artifacts</h1>
${notice ? `<p class="notice">${escapeHTML(notice)}</p>` : ""}
<form class="stacked" method="post" action="/auth/login"><input type="hidden" name="return" value="${escapeHTML(returnPath)}">
<label>Email <input type="email" name="email" required maxlength="254" autocomplete="username" value="${escapeHTML(email)}"></label>
<label>Password <input type="password" name="password" required autocomplete="current-password"></label>
<button class="primary" type="submit">Sign in</button></form>
<p class="muted small">Forgot your password? Ask an admin to reset it.</p>`,
    status
  );
}

/**
 * The person's email address and password, checked by the server against the hash in its own database. Every way in
 * ends where the other providers' do (session.ts), and the address counts as verified: an admin vouched for it when
 * they gave it a password, on /admin or from the command line.
 */
export const password: LoginProvider = {
  async start(config, returnPath) {
    return signInPage(returnPath);
  },

  // Nothing redirects here: the form signs people in itself.
  async finish() {
    return { refusal: START_AGAIN };
  },

  async submit(config, request): Promise<Response | Submitted> {
    const form = await request.formData().catch(() => null);
    const returnPath = safeReturnPath(config, form ? String(form.get("return") ?? "") : null);
    const email = String(form?.get("email") ?? "").trim().toLowerCase();
    const given = normalizedPassword(String(form?.get("password") ?? ""));
    if (!EMAIL.test(email) || email.length > 254 || !given) return signInPage(returnPath, "Enter your email address and password.", 400, email);
    try {
      assertAllowedAddress(config, email);
    } catch (error) {
      if (error instanceof HTTPError) return signInPage(returnPath, `${error.message}.`, 403, email);
      throw error;
    }
    if (!(await passwordsEnabled(config.store))) return signInPage(returnPath, NOT_SET_UP, 503, email);
    // WHY: spent before the check, so guesses sent at once cannot all slip in ahead of the count.
    if (!(await config.rateLimits.password_attempts.limit(await attemptsKey(config, email)))) {
      return signInPage(returnPath, "Too many tries for this address; wait a minute and try again.", 429, email);
    }
    // No account has a password longer than the rules allow, so one is wrong without hashing it.
    const stored = [...given].length > MAX_PASSWORD ? null : await storedPassword(config.store, email);
    const matches = await config.passwords.verify(given, stored?.hash ?? null);
    if (!stored || !matches) {
      refuse("wrong email or password", WRONG_PASSWORD);
      return signInPage(returnPath, WRONG_PASSWORD, 403, email);
    }
    if (!isCurrentHash(stored.hash)) await rehash(config, stored.principal.id, stored.hash, given);
    const { principal } = stored;
    return { identity: identityFrom(config, { subject: principal.id, email, emailVerified: true, name: principal.name, claims: {} }), returnPath };
  }
};

function choosePage(token: string, email: string, notice: string | null, status: number): Response {
  const field = (name: string, label: string) =>
    `<label>${label} <input type="password" name="${name}" required minlength="${MIN_PASSWORD}" autocomplete="new-password"></label>`;
  return providerPage(
    "Choose a password",
    `<h1>Choose a password</h1>
<p class="lead">For ${escapeHTML(email)} on String Artifacts.</p>
${notice ? `<p class="notice">${escapeHTML(notice)}</p>` : ""}
<form class="stacked" method="post" action="/auth/password/${escapeHTML(token)}">
<input type="email" name="email" value="${escapeHTML(email)}" autocomplete="username" hidden>
${field("password", "New password")}
${field("repeat", "Repeat it")}
<p class="muted small">${escapeHTML(PASSWORD_HINT)}</p>
<button class="primary" type="submit">Save and sign in</button></form>`,
    status
  );
}

const deadLinkPage = () => providerPage("Link expired", `<h1>Choose a password</h1>\n<p class="notice">${escapeHTML(DEAD_LINK)}</p>`, 404);

/** /auth/password/<token>: the form a set-password link opens, for the person an admin made it for. */
export async function passwordLinkPage(config: Config, token: string): Promise<Response> {
  if (config.auth.provider !== "password") return new Response("Not found", { status: 404 });
  const person = await linkHolder(config.store, token, new Date().toISOString());
  return person ? choosePage(token, person.email, null, 200) : deadLinkPage();
}

/** The form a set-password link opens, posted: once the password passes, it is theirs and they are signed in. */
export async function submitPasswordLink(config: Config, request: Request, token: string): Promise<Response | Submitted> {
  if (config.auth.provider !== "password") return new Response("Not found", { status: 404 });
  const form = await request.formData().catch(() => null);
  const person = await linkHolder(config.store, token, new Date().toISOString());
  if (!person) return deadLinkPage();
  const chosen = normalizedPassword(String(form?.get("password") ?? ""));
  if (chosen !== normalizedPassword(String(form?.get("repeat") ?? ""))) return choosePage(token, person.email, "The two passwords differ.", 400);
  const problem = passwordProblem(chosen, person.email);
  if (problem) return choosePage(token, person.email, `${problem}.`, 400);
  if (!(await setPasswordWithLink(config, request, token, person, chosen))) return deadLinkPage();
  return { identity: identityFrom(config, { subject: person.id, email: person.email, emailVerified: true, name: person.name, claims: {} }), returnPath: "/" };
}
