import { addressHash, NO_INDEX, robotsTxt } from "./abuse";
import { matchesAPIRoute, handleAPI, handleUnclaimedPublish, jsonResponse } from "./api";
import { assertKeyCaller, getSessionCaller, type Caller } from "./auth";
import type { ExecutionContext, ScheduledController } from "./cloudflare.types";
import { assertConfig, OriginsError, type Config, type Env } from "./config";
import { handleContent } from "./content";
import { HTTPError } from "./errors";
import { runJobs } from "./jobs";
import { passwordLinkPage, submitPasswordLink } from "./login/password";
import { ClientCredentialsError } from "./login/provider";
import { finishLogin, logout, signInSubmitted, startLogin, submitLogin, type LoginOutcome } from "./login/session";
import { llmsTxt } from "./llms_txt";
import { handleMCP } from "./mcp";
import { authorizeDecision, authorizePage, FORM_TARGET_HEADER } from "./oauth/authorize";
import { DEVICE_PAGE } from "./oauth/device";
import { deviceDecision, devicePage } from "./oauth/device_page";
import { bearerChallenge } from "./oauth/metadata";
import { handleOAuthEndpoint } from "./oauth/routes";
import { oauthEnabled } from "./oauth/tokens";
import { handleOEmbed } from "./previews";
import { handleSlackEvents } from "./slack";
import { errorPage, handlePage, mcpSetupPage, signInRefusedPage } from "./ui";
import { UNCLAIMED_PATH } from "./unclaimed";

/** `formTarget` is where a page's form may also send the browser on: the app a consent returns to. */
function appSecurityHeaders(config: Config, formTarget: string | null): Record<string, string> {
  return {
    // connect-src is for the point-edit and saved-state calls from public/ui/edit.js and public/ui/viewer.js.
    "content-security-policy": `default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; frame-src ${config.contentOrigin}; form-action 'self'${formTarget ? ` ${formTarget}` : ""}; base-uri 'none'; frame-ancestors 'none'`,
    "referrer-policy": "strict-origin-when-cross-origin",
    "strict-transport-security": "max-age=31536000",
    "x-content-type-options": "nosniff",
    "x-robots-tag": NO_INDEX
  };
}

/**
 * Session cookies are SameSite=Lax, which still rides along on POSTs from other hosts of the same site, such as
 * a content host on a sibling subdomain. Requiring the app's exact Origin closes that.
 */
function isSameOrigin(config: Config, request: Request): boolean {
  return request.headers.get("origin") === config.appOrigin;
}

/** Whether an Accept header asks for HTML: a `text/html` range, in any case, whose quality is not 0. */
function acceptsHTML(accept: string | null): boolean {
  return (accept ?? "").split(",").some((range) => {
    const [type, ...parameters] = range.split(";").map((part) => part.trim().toLowerCase());
    const quality = parameters.find((parameter) => parameter.startsWith("q="));
    return type === "text/html" && (quality === undefined || Number(quality.slice(2)) > 0);
  });
}

/** A sign-in's answer: where it goes on to, or the page that says why it was refused. */
const outcomeResponse = (outcome: LoginOutcome) => ("response" in outcome ? outcome.response : signInRefusedPage(outcome.refusal, outcome.returnPath));

/**
 * `/<key>/mcp`, for MCP clients that can only be given a URL, such as claude.ai custom connectors.
 * The key then sits in request logs, which is why the header stays the documented default.
 */
const KEY_IN_PATH = /^\/(sk_art_[\w-]+)\/mcp$/;
const KEY_PATTERN = /sk_art_[\w-]+/g;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    try {
      const config = assertConfig(env, ctx);
      const onContent = url.host === new URL(config.contentOrigin).host;
      if (!onContent && url.host !== new URL(config.appOrigin).host) return new Response("Not found", { status: 404 });
      if (url.pathname === "/robots.txt") return robotsTxt(onContent ? "content" : "app");
      if (onContent) {
        const response = await handleContent(config, request, ctx);
        response.headers.set("x-robots-tag", NO_INDEX);
        return response;
      }
      const response = await handleApp(config, request, url, ctx);
      // Response.redirect and fetch responses have immutable headers.
      const secured = new Response(response.body, response);
      secured.headers.delete(FORM_TARGET_HEADER);
      for (const [name, value] of Object.entries(appSecurityHeaders(config, response.headers.get(FORM_TARGET_HEADER)))) secured.headers.set(name, value);
      return secured;
    } catch (error) {
      // WHY: unlike other settings, these are named on the page: whoever opens a new deploy has no other way to learn
      // that it needs a second host, or why signing in fails without its OAuth client.
      if (error instanceof OriginsError || error instanceof ClientCredentialsError) {
        console.error(JSON.stringify({ message: "cannot serve", error: error.message }));
        return new Response(error.message, { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      console.error(
        JSON.stringify({
          message: "unhandled error",
          method: request.method,
          path: url.pathname.replace(KEY_PATTERN, "sk_art_…"),
          error: error instanceof Error ? error.stack ?? error.message : String(error)
        })
      );
      return new Response("Internal error", { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
  },

  /** The Cron Trigger in wrangler.jsonc, with the time it was due as the jobs' clock. */
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await runJobs(assertConfig(env), new Date(controller.scheduledTime));
  }
};

async function handleApp(config: Config, request: Request, url: URL, ctx: ExecutionContext, keyViaURL = false): Promise<Response> {
  const path = url.pathname;
  if (path === "/health") return new Response("ok");
  if (path === "/llms.txt" && request.method === "GET") return llmsTxt(config);

  const keyInPath = path.match(KEY_IN_PATH);
  if (keyInPath) {
    if (request.headers.has("authorization")) {
      return jsonResponse({ error: { message: "Send the API key in the URL or the Authorization header, not both" } }, 400);
    }
    const mcpURL = new URL("/mcp", url);
    const rewritten = new Request(mcpURL, request);
    rewritten.headers.set("authorization", `Bearer ${keyInPath[1]}`);
    return handleApp(config, rewritten, mcpURL, ctx, true);
  }

  if (path === UNCLAIMED_PATH) {
    const published = await handleUnclaimedPublish(config, request);
    if (published) return published;
  }
  if (path === "/mcp" || path === UNCLAIMED_PATH || matchesAPIRoute(path)) {
    if (path === "/mcp" && request.method !== "POST") {
      // WHY: a person who opens the MCP URL in a browser learns how to connect a client to it, while an MCP client's GET
      // for an event stream still gets 405. So does a URL holding a key: a page there would invite sharing that address.
      if (request.method === "GET" && !keyViaURL && acceptsHTML(request.headers.get("accept"))) {
        return mcpSetupPage(config, await getSessionCaller(config, request), await oauthEnabled(config));
      }
      return new Response("This MCP server answers POST only; it opens no event stream.", { status: 405, headers: { allow: "POST" } });
    }
    let caller: Caller;
    try {
      caller = await assertKeyCaller(config, request, ctx, path === "/mcp" ? "mcp" : "rest");
    } catch (error) {
      if (!(error instanceof HTTPError)) throw error;
      if (keyViaURL && error.status === 401) {
        return jsonResponse({ error: { message: `${error.message}; replace the key in the URL with a new one from ${config.appOrigin}/agents` } }, 401);
      }
      const response = jsonResponse({ error: { message: error.message } }, error.status);
      if (error.status === 401) {
        const oauth = path === "/mcp" && (await oauthEnabled(config));
        response.headers.set("www-authenticate", bearerChallenge(config, oauth, request.headers.has("authorization")));
      }
      return response;
    }
    return path === "/mcp" ? handleMCP({ config, caller }, request) : handleAPI({ config, caller }, request);
  }

  // Clients call these from their own servers, with no session to protect, so they skip the same-origin check.
  const oauth = await handleOAuthEndpoint(config, request, path);
  if (oauth) return oauth;
  if (path === "/integrations/slack/events") return handleSlackEvents(config, request, ctx);
  if (path === "/oembed" && request.method === "GET") return handleOEmbed(config, url);

  if (request.method === "POST" && !isSameOrigin(config, request)) {
    return new Response("Cross-origin form posts are refused", { status: 403 });
  }
  if (path === "/oauth/authorize" && (request.method === "GET" || request.method === "POST")) {
    if (!(await oauthEnabled(config))) return new Response("Not found", { status: 404 });
    const caller = await getSessionCaller(config, request);
    try {
      return request.method === "GET" ? await authorizePage(config, caller, url) : await authorizeDecision(config, caller, request);
    } catch (error) {
      if (error instanceof HTTPError) return errorPage(caller, error.status, error.message);
      throw error;
    }
  }
  if (path === DEVICE_PAGE && (request.method === "GET" || request.method === "POST")) {
    const caller = await getSessionCaller(config, request);
    try {
      return request.method === "GET" ? await devicePage(config, caller, request, url) : await deviceDecision(config, caller, request);
    } catch (error) {
      if (error instanceof HTTPError) return errorPage(caller, error.status, error.message);
      throw error;
    }
  }
  if (path === "/auth/login" && request.method === "GET") return startLogin(config, url);
  if (path === "/auth/login" && request.method === "POST") {
    // WHY: a post can have the login provider email someone, or check a password, so it spends the callback's budget per network.
    if (!(await config.rateLimits.sign_ins.limit(await addressHash(config, request)))) {
      return errorPage(null, 429, "Too many sign-in attempts from your network; wait a minute and try again");
    }
    return outcomeResponse(await submitLogin(config, request));
  }
  if (path === "/auth/callback" && request.method === "GET") {
    // WHY: the callback is the step that calls the login provider and writes a session; starting a sign-in costs nothing.
    if (!(await config.rateLimits.sign_ins.limit(await addressHash(config, request)))) {
      return errorPage(null, 429, "Too many sign-in attempts from your network; wait a minute and try again");
    }
    return outcomeResponse(await finishLogin(config, request, url));
  }
  const passwordLink = path.match(/^\/auth\/password\/([\w-]+)$/);
  if (passwordLink && request.method === "GET") return passwordLinkPage(config, passwordLink[1]);
  if (passwordLink && request.method === "POST") {
    // WHY: choosing the password writes a session, as the callback does.
    if (!(await config.rateLimits.sign_ins.limit(await addressHash(config, request)))) {
      return errorPage(null, 429, "Too many sign-in attempts from your network; wait a minute and try again");
    }
    return outcomeResponse(await signInSubmitted(config, request, await submitPasswordLink(config, request, passwordLink[1])));
  }
  if (path === "/auth/logout" && request.method === "POST") return logout(config, request);

  const caller = await getSessionCaller(config, request);
  try {
    return await handlePage(config, caller, request, url);
  } catch (error) {
    if (error instanceof HTTPError) return errorPage(caller, error.status, error.message);
    throw error;
  }
}
