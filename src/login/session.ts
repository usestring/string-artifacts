import { getSessionCaller, readCookie, SESSION_COOKIE } from "../auth";
import { TEAM, type Config } from "../config";
import { createSession, deleteSession, recordSignIn } from "../identity";
import { membershipsAtSignIn, organizationAtSignIn, recordMembership } from "../organizations";
import { claimTermsVersion, isAdminByEmail } from "./admin_rule";
import { clerk } from "./clerk";
import { github } from "./github";
import { genericOIDC } from "./oidc";
import { password } from "./password";
import { cookie, LOGIN_COOKIE, readLoginAttempt, readState, redirect, refuse, safeReturnPath, START_AGAIN, type Identity, type LoginProvider, type Submitted } from "./provider";
import { supabase } from "./supabase";

/** A refusal carries where the person was heading, so trying again goes back there. */
export type LoginOutcome = { response: Response } | { refusal: string; returnPath: string };

const PROVIDERS: Record<Config["auth"]["provider"], LoginProvider> = { clerk, oidc: genericOIDC, github, supabase, password };

export function startLogin(config: Config, url: URL): Promise<Response> {
  return PROVIDERS[config.auth.provider].start(config, safeReturnPath(config, url.searchParams.get("return")), false, url.searchParams.get("method"));
}

/** A post from the provider's own sign-in page; a provider without one has nothing at this address. */
export async function submitLogin(config: Config, request: Request): Promise<LoginOutcome> {
  const provider = PROVIDERS[config.auth.provider];
  return signInSubmitted(config, request, provider.submit ? await provider.submit(config, request) : new Response("Not found", { status: 404 }));
}

/** What a form answered: its page as it is, or, for one that found whom to sign in, their session. */
export function signInSubmitted(config: Config, request: Request, submitted: Response | Submitted): Promise<LoginOutcome> {
  return submitted instanceof Response ? Promise.resolve({ response: submitted }) : signIn(config, request, submitted.identity, submitted.returnPath);
}

/**
 * A sign-in that began in another browser, as when someone opens the provider's page from an app's in-app
 * browser in Safari, carries none of this browser's cookie, so its code is never redeemed here. It goes on
 * to where it was heading: straight there for a browser already signed in, otherwise through a fresh sign-in
 * in this one. A restart that fails the same way gets the refusal page, never a loop through the provider.
 */
async function continueElsewhere(config: Config, request: Request, url: URL): Promise<LoginOutcome | null> {
  const state = url.searchParams.get("state");
  if (state && readLoginAttempt(config, request).state === state) return null;
  const heading = await readState(config, state);
  if (!heading) return null;
  if (await getSessionCaller(config, request)) return { response: redirect(heading.returnPath) };
  if (heading.retried) return { refusal: START_AGAIN, returnPath: heading.returnPath };
  return { response: await PROVIDERS[config.auth.provider].start(config, heading.returnPath, true, null) };
}

export async function finishLogin(config: Config, request: Request, url: URL): Promise<LoginOutcome> {
  const elsewhere = await continueElsewhere(config, request, url);
  if (elsewhere) return elsewhere;
  const { returnPath } = readLoginAttempt(config, request);
  const result = await PROVIDERS[config.auth.provider].finish(config, request, url);
  if ("refusal" in result) return { refusal: result.refusal, returnPath };
  return signIn(config, request, result.identity, returnPath);
}

/**
 * Where every way of signing in ends, whatever the provider: the address must be verified and allowed, the person's
 * row and team are recorded, and a disabled account is refused before the session is made.
 */
async function signIn(config: Config, request: Request, identity: Identity, returnPath: string): Promise<LoginOutcome> {
  if (!identity.email || !identity.emailVerified) {
    return { refusal: "Verify your email address with the account you sign in with, then sign in again.", returnPath };
  }
  const { allowedDomains } = config.auth;
  if (allowedDomains.length && !allowedDomains.some((domain) => identity.email.endsWith(`@${domain}`))) {
    const domains = allowedDomains.map((domain) => `@${domain}`).join(" or ");
    return { ...refuse("the email's domain is not in AUTH_ALLOWED_DOMAINS", `Only ${domains} email addresses can sign in here.`), returnPath };
  }

  const now = new Date();
  // Everyone who signs in joins the team, unless an admin removed them from it.
  const memberships = await membershipsAtSignIn(config, identity.email);
  const organizationID = organizationAtSignIn(TEAM.id, memberships);
  const user = await recordSignIn(config.store, identity.email, identity.name, organizationID, now.toISOString());
  if (user.disabled_at) return { refusal: "This account has been disabled by an admin.", returnPath };
  // WHY: an email term holds as long as the address does. Anyone else's access follows a membership or claims that
  // can change, and only a sign-in reads them again.
  const days = isAdminByEmail(config.auth, identity.email) ? config.auth.staffSessionDays : config.auth.sessionDays;
  // Claims are not stored, so the session itself carries an admin status that only they gave.
  const adminByClaim = identity.instanceAdmin && !isAdminByEmail(config.auth, identity.email);
  await recordMembership(config, request, user, adminByClaim, memberships, now.toISOString());
  const token = await createSession(config.store, user.id, now, days, adminByClaim ? claimTermsVersion(config.auth.adminRule) : null);
  return { response: redirect(returnPath, [cookie(SESSION_COOKIE, token, days * 86_400), cookie(LOGIN_COOKIE, "", 0)]) };
}

export async function logout(config: Config, request: Request): Promise<Response> {
  const token = readCookie(request, SESSION_COOKIE);
  if (token) await deleteSession(config.store, token);
  // WHY: "/" would send a signed-out browser back through the provider, whose own session signs it straight in again.
  return redirect("/signed-out", [cookie(SESSION_COOKIE, "", 0)]);
}
