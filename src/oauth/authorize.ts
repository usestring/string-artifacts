import { refuse } from "../access";
import type { Caller } from "../auth";
import type { Config } from "../config";
import { badRequest, forbidden } from "../errors";
import { eventStatement } from "../events";
import { escapeHTML, layout } from "../html";
import { keyStatement, type KeyScope } from "../identity";
import { keyLimitsFor } from "../keys";
import { listProjectOutline } from "../projects";
import { connectionCap } from "../quotas";
import { restrictionsEnabled } from "../restrictions";
import { grantOptions, prepareAgent } from "../sharing";
import { reviewsEnabled } from "../reviews";
import { htmlResponse, keyLimits, keyProjects, picker, readForm, readKeyLimits, readPicks, scopeSelect, signInRedirect } from "../ui";
import { agentTypeOf, findClient, formTargetOf, hostOf, redirectMatches, type OAuthClient } from "./clients";
import { codeStatement, mcpResource } from "./tokens";

/** The parameters of an authorization request, which the consent form carries back unchanged. */
const PARAMETERS = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "resource", "scope"] as const;

/** RFC 7636 §4.2: an S256 challenge is 43 characters of base64url, and any challenge 43 to 128 unreserved ones. */
const CHALLENGE = /^[A-Za-z0-9\-._~]{43,128}$/;
const MAX_STATE = 1024;

/** The header the consent page names the redirect's origin in; worker.ts moves it into the page's form-action. */
export const FORM_TARGET_HEADER = "x-artifacts-form-target";

const EXPIRY_DAYS = [30, 90, 365];
const DEFAULT_DAYS = 90;
const DAY_MS = 86_400_000;

/** `mayWrite`: the client asked for write, or named no scope, which asks for all of them. */
type AuthorizationRequest = { client: OAuthClient; redirectURI: string; state: string | null; challenge: string; mayWrite: boolean };

function redirectTo(target: string, fields: Record<string, string | null>): Response {
  const url = new URL(target);
  for (const [name, value] of Object.entries(fields)) if (value !== null) url.searchParams.set(name, value);
  return new Response(null, { status: 303, headers: { location: url.toString(), "cache-control": "no-store" } });
}

/**
 * Checks an authorization request. A refusal is thrown for the page to show and never sent to the redirect URI: a
 * client can register itself with any address, so redirecting there unasked would make this an open redirector
 * (RFC 9700 §4.11.2). Only the person's answer sends the browser back.
 */
async function readRequest(config: Config, caller: Caller, params: URLSearchParams): Promise<AuthorizationRequest> {
  const once = (name: string) => {
    const values = params.getAll(name);
    if (values.length > 1) throw badRequest(`The app's request gives ${name} more than once.`);
    return values[0] ?? null;
  };
  const clientID = once("client_id");
  if (!clientID) throw badRequest("The app's request names no client_id.");
  const client = await findClient(config, clientID, caller.principal.id, new Date());
  const asked = once("redirect_uri");
  const redirectURI = asked === null ? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : null) : client.redirect_uris.some((uri) => redirectMatches(uri, asked)) ? asked : null;
  if (!redirectURI) throw badRequest(asked === null ? "The app's request names no redirect_uri." : `${client.client_name} did not register ${asked} to come back to.`);

  const repeated = PARAMETERS.find((name) => params.getAll(name).length > 1);
  if (repeated) throw badRequest(`The app's request gives ${repeated} more than once.`);
  const state = params.get("state");
  if (state !== null && state.length > MAX_STATE) throw badRequest(`The app's state is longer than ${MAX_STATE} characters.`);
  if (params.get("response_type") !== "code") throw badRequest("The app's request must ask for response_type code.");
  const challenge = params.get("code_challenge");
  if (!challenge || params.get("code_challenge_method") !== "S256" || !CHALLENGE.test(challenge)) throw badRequest("The app's request has no S256 PKCE code_challenge.");
  const resource = params.get("resource");
  if (resource !== null && resource !== mcpResource(config)) throw badRequest(`The app's request names a resource other than ${mcpResource(config)}.`);
  const scope = params.get("scope");
  return { client, redirectURI, state, challenge, mayWrite: scope === null || scope.split(" ").includes("write") };
}

/** The lifetimes offered under `cap`, null for never, from the shortest. */
function expiryChoices(cap: number | null): (number | null)[] {
  if (cap === null) return [...EXPIRY_DAYS, null];
  return [...new Set([...EXPIRY_DAYS.filter((days) => days < cap), cap])];
}

const expiryLabel = (days: number | null) => (days === null ? "Never expires" : days === 365 ? "Expires in 1 year" : `Expires in ${days} days`);

function expiryOptions(choices: (number | null)[]): string {
  const chosen = choices.includes(DEFAULT_DAYS) ? DEFAULT_DAYS : choices.filter((days) => days !== null).at(-1);
  return choices.map((days) => `<option value="${days ?? ""}"${days === chosen ? " selected" : ""}>${expiryLabel(days)}</option>`).join("");
}

function hidden(params: URLSearchParams): string {
  return PARAMETERS.flatMap((name) => params.getAll(name).map((value) => `<input type="hidden" name="${name}" value="${escapeHTML(value)}">`)).join("");
}

/** The consent form: whom the connection acts as, what an agent reaches, and the limits a new key would get, from read only. */
async function consentPage(config: Config, caller: Caller, request: AuthorizationRequest, params: URLSearchParams): Promise<Response> {
  const { client } = request;
  const [restricts, reviews] = await Promise.all([restrictionsEnabled(config.store), reviewsEnabled(config)]);
  const folders = listProjectOutline(config, caller);
  const [options, cap, outline] = await Promise.all([
    grantOptions(config, caller, folders),
    connectionCap(config, caller.viewer.organizationID),
    restricts && caller.canPublish ? folders.then((listing) => listing.projects) : []
  ]);
  const name = escapeHTML(client.client_name);
  const from = client.source === "cimd" ? escapeHTML(hostOf(client.client_id)) : "registered itself";
  const body = `<main>
<p class="kicker">String Artifacts</p>
<h1>Connect ${name}</h1>
<p class="muted">${from} · returns to ${escapeHTML(hostOf(request.redirectURI))}</p>
<form class="stack" method="post" action="/oauth/authorize">${hidden(params)}
<fieldset><legend>Acts as</legend>
<label class="choice"><input type="radio" name="acts_as" value="agent" checked> A new agent, ${name}</label>
${caller.canPublish ? `<label class="choice"><input type="radio" name="acts_as" value="me"> Me, with everything I can do</label>` : ""}
</fieldset>
<fieldset><legend>What the agent can reach</legend>${picker(options)}</fieldset>
<fieldset><legend>What the connection can do</legend>${keyLimits(restricts, scopeSelect(caller.canPublish && request.mayWrite, "access"), false, reviews)}</fieldset>
${keyProjects(outline)}
<p class="inline"><select name="expires_days" aria-label="Expiry">${expiryOptions(expiryChoices(cap))}</select>
<button class="primary" type="submit" name="decision" value="allow">Allow</button> <button type="submit" name="decision" value="deny">Deny</button></p>
</form>
</main>`;
  const response = htmlResponse(layout({ title: `Connect ${client.client_name}`, caller, body, active: "agents" }));
  response.headers.set(FORM_TARGET_HEADER, formTargetOf(request.redirectURI));
  return response;
}

/** GET /oauth/authorize: the consent page, once the person has signed in. */
export async function authorizePage(config: Config, caller: Caller | null, url: URL): Promise<Response> {
  if (!caller) return signInRedirect(`${url.pathname}${url.search}`, 302);
  return consentPage(config, caller, await readRequest(config, caller, url.searchParams), url.searchParams);
}

/**
 * POST /oauth/authorize: the person's answer. Allowing makes the connection now, in the browser, as them: the agent
 * with the roles they picked, which prepareAgent checks are theirs to give, or a key that acts as them, with the
 * limits a key form would give it; then a code for the client to exchange.
 */
export async function authorizeDecision(config: Config, caller: Caller | null, request: Request): Promise<Response> {
  const form = await readForm(request);
  const params = new URLSearchParams();
  for (const name of PARAMETERS) for (const value of form.getAll(name)) if (typeof value === "string") params.append(name, value);
  if (!caller) return signInRedirect(`/oauth/authorize?${params}`, 303);
  const parsed = await readRequest(config, caller, params);
  const back = (fields: Record<string, string | null>) => redirectTo(parsed.redirectURI, { ...fields, state: parsed.state, iss: config.appOrigin });
  if (form.get("decision") !== "allow") return back({ error: "access_denied", error_description: "The person declined to connect" });

  const actsAsMe = form.get("acts_as") === "me";
  if (actsAsMe && !caller.canPublish) await refuse(config, caller, "oauth.connect", forbidden("Only someone who may publish connects an app that acts as them"));
  // WHY: access, not scope, which is the request's own parameter, carried back in the form beside it.
  const scope: KeyScope = form.get("access") === "write" && caller.canPublish && parsed.mayWrite ? "write" : "read";
  const limits = await keyLimitsFor(config, caller, readKeyLimits(form), actsAsMe);
  const days = String(form.get("expires_days") ?? "");
  const choice = days === "" ? null : Number(days);
  if (!expiryChoices(await connectionCap(config, caller.viewer.organizationID)).includes(choice)) throw badRequest("Pick an expiry from the list");
  const now = new Date();
  const expiresAt = choice === null ? null : new Date(now.getTime() + choice * DAY_MS).toISOString();

  const { client } = parsed;
  const agent = actsAsMe ? null : await prepareAgent(config, caller, { name: client.client_name, agentType: agentTypeOf(parsed.redirectURI) }, readPicks(form));
  const connection = await keyStatement(
    config.store,
    { principalID: agent?.agent.id ?? caller.principal.id, name: client.client_name, scope, canActAs: false, createdBy: caller.principal.id, expiresAt, limits, clientID: client.client_id },
    now.toISOString()
  );
  const { code, statement: codeWrite } = await codeStatement({ keyID: connection.id, redirectURI: parsed.redirectURI, challenge: parsed.challenge }, now);
  await config.store.batch([
    ...(agent?.statements ?? []),
    connection.statement,
    codeWrite,
    eventStatement(
      caller,
      "oauth.connect",
      null,
      {
        key_id: connection.id,
        client_id: client.client_id,
        client_name: client.client_name,
        agent_id: agent?.agent.id ?? null,
        scope,
        ...(limits ? { restrictions: limits } : {}),
        expires_at: expiresAt
      },
      now.toISOString()
    )
  ]);
  return back({ code });
}
