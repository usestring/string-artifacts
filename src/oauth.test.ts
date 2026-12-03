import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig } from "./config";
import { randomSecret, sha256Base64URL } from "./crypto_helpers";
import { createSession, mintKey, recordSignIn } from "./identity";
import type { Network } from "./network";
import { pruneOAuth } from "./oauth/tokens";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const CLIENT = "https://client.test/oauth/metadata.json";
const CALLBACK = "https://client.test/callback";
const RESOURCE = `${APP}/mcp`;
const METADATA = {
  client_id: CLIENT,
  client_name: "Test client",
  client_uri: "https://client.test",
  redirect_uris: [CALLBACK],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none"
};
const AGENT_TARGET = "An agent publishes only into the projects it was granted: pass project_id (whoami lists them)";

type Served = { status?: number; body: unknown; headers?: Record<string, string> };

/**
 * Client ID Metadata Documents the server's network serves, recording what was fetched; any other address is a test
 * bug. Every name resolves to a public address except private.test, which resolves inside a private network.
 */
let documents: Record<string, Served> = {};
let fetched: string[] = [];
const NETWORK: Network = {
  resolve: async (host) => [host === "private.test" ? "10.0.0.7" : "93.184.216.34"],
  fetch: async (url, init) => {
    fetched.push(url);
    const served = documents[url];
    if (!served) throw new Error(`the test fetched ${url}`);
    expect(init.redirect).toBe("manual");
    const body = typeof served.body === "string" ? served.body : JSON.stringify(served.body);
    return new Response(body, { status: served.status ?? 200, headers: { "content-type": "application/json", ...served.headers } });
  }
};

beforeEach(() => {
  env = buildEnv({ NETWORK });
  ctx = new FakeContext();
  documents = { [CLIENT]: { body: METADATA } };
  fetched = [];
});

type Person = { id: string; email: string; cookie: string; key: string };

async function person(email: string, organizationID: string | null): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "laptop", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, email, cookie, key: secret };
}

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };

/** The names tools/list shows a token. */
async function listedTools(token: string): Promise<string[]> {
  const response = await send(
    new Request(RESOURCE, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    })
  );
  return ((await response.json()) as { result: { tools: { name: string }[] } }).result.tools.map((tool) => tool.name);
}

function mcp(token: string, name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<Response> {
  return send(
    new Request(RESOURCE, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
}

async function callTool(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const response = await mcp(token, name, args);
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
}

async function tool(token: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await callTool(token, name, args);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

/** An S256 pair: the verifier a client keeps and the challenge it sends. */
async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomSecret();
  return { verifier, challenge: await sha256Base64URL(verifier) };
}

function authorizeQuery(challenge: string, fields: Record<string, string | null> = {}): URLSearchParams {
  const query = new URLSearchParams();
  const all: Record<string, string | null> = {
    response_type: "code",
    client_id: CLIENT,
    redirect_uri: CALLBACK,
    state: "st4te",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
    scope: "read write",
    ...fields
  };
  for (const [name, value] of Object.entries(all)) if (value !== null) query.set(name, value);
  return query;
}

const page = (path: string, cookie?: string) => send(new Request(`${APP}${path}`, { headers: cookie ? { cookie } : {} }));

/** The consent form's answer, posting the request's own parameters back as its hidden fields do. */
function consent(cookie: string, query: URLSearchParams, choices: Record<string, string | string[]> = {}): Promise<Response> {
  const body = new URLSearchParams(query);
  for (const [name, value] of Object.entries({ decision: "allow", acts_as: "agent", access: "write", expires_days: "90", ...choices })) {
    body.delete(name);
    for (const one of [value].flat()) body.append(name, one);
  }
  return send(new Request(`${APP}/oauth/authorize`, { method: "POST", headers: { cookie, origin: APP }, body }));
}

/** Where a response sends the browser, parsed. */
function location(response: Response): URL {
  const target = response.headers.get("location");
  if (!target) throw new Error(`no redirect from a ${response.status}`);
  return new URL(target, APP);
}

const tokenRequest = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
  send(new Request(`${APP}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields) }));

type Tokens = { access_token: string; refresh_token: string; token_type: string; expires_in: number; scope: string };

async function exchange(code: string, verifier: string, fields: Record<string, string> = {}): Promise<Response> {
  return tokenRequest({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: CLIENT, redirect_uri: CALLBACK, resource: RESOURCE, ...fields });
}

/** Consents as `who` with `choices` and exchanges the code: the client's whole side of a connection. */
async function connect(who: Person, choices: Record<string, string | string[]> = {}): Promise<Tokens & { code: string; verifier: string }> {
  const { verifier, challenge } = await pkce();
  const answered = await consent(who.cookie, authorizeQuery(challenge), choices);
  expect(answered.status).toBe(303);
  const code = location(answered).searchParams.get("code");
  if (!code) throw new Error(`no code: ${location(answered)}`);
  const exchanged = await exchange(code, verifier);
  expect(exchanged.status).toBe(200);
  return { ...((await exchanged.json()) as Tokens), code, verifier };
}

const refresh = (refreshToken: string, fields: Record<string, string> = {}) => tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: CLIENT, ...fields });

async function oauthError(response: Response): Promise<{ status: number; error: string; error_description: string }> {
  return { status: response.status, ...((await response.json()) as { error: string; error_description: string }) };
}

function hiddenFields(html: string): URLSearchParams {
  const fields = new URLSearchParams();
  for (const [, name, value] of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    fields.append(name, value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
  }
  return fields;
}

describe("discovery", () => {
  test("names /mcp as the resource and this app as its authorization server, with S256, CIMD and the iss parameter", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const response = await page(path);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        resource: RESOURCE,
        authorization_servers: [APP],
        scopes_supported: ["read", "write"],
        bearer_methods_supported: ["header"],
        resource_name: "String Artifacts"
      });
    }
    const metadata = (await (await page("/.well-known/oauth-authorization-server")).json()) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issuer: APP,
      authorization_endpoint: `${APP}/oauth/authorize`,
      token_endpoint: `${APP}/oauth/token`,
      revocation_endpoint: `${APP}/oauth/revoke`,
      registration_endpoint: `${APP}/oauth/register`,
      response_types_supported: ["code"],
      device_authorization_endpoint: `${APP}/oauth/device_authorization`,
      grant_types_supported: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true
    });
    expect((await send(new Request(`${APP}/.well-known/oauth-authorization-server`, { method: "POST" }))).status).toBe(405);
  });

  test("a 401 from /mcp points at the resource metadata, and says when the token it got was bad", async () => {
    const none = await send(new Request(RESOURCE, { method: "POST", body: "{}" }));
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toBe(`Bearer realm="artifacts", resource_metadata="${APP}/.well-known/oauth-protected-resource/mcp"`);
    const stale = await mcp("oat_nothing", "whoami");
    expect(stale.status).toBe(401);
    expect(stale.headers.get("www-authenticate")).toBe(`Bearer realm="artifacts", error="invalid_token", resource_metadata="${APP}/.well-known/oauth-protected-resource/mcp"`);
    expect(((await stale.json()) as any).error.message).toBe("This access token is unknown, expired or revoked; refresh it or connect again");
    // The REST API is not the token's resource, so its challenge names no authorization server.
    const rest = await send(new Request(`${APP}/api/v1/me`));
    expect(rest.headers.get("www-authenticate")).toBe('Bearer realm="artifacts"');
  });
});

describe("a connection from a client known by its metadata document", () => {
  let ana: Person;
  let reports: { id: string };

  beforeEach(async () => {
    ana = await person("ana@string.example", "team");
    reports = await tool(ana.key, "create_project", { name: "Reports" });
  });

  test("goes from sign-in through consent and a code to tools over MCP, as a new agent with the roles picked", async () => {
    const { verifier, challenge } = await pkce();
    const query = authorizeQuery(challenge);
    const signedOut = await page(`/oauth/authorize?${query}`);
    expect(signedOut.status).toBe(302);
    expect(location(signedOut).pathname).toBe("/auth/login");
    expect(location(signedOut).searchParams.get("return")).toBe(`/oauth/authorize?${query}`);

    const shown = await page(`/oauth/authorize?${query}`, ana.cookie);
    expect(shown.status).toBe(200);
    expect(shown.headers.get("content-security-policy")).toContain("form-action 'self' https://client.test;");
    expect(shown.headers.has("x-artifacts-form-target")).toBe(false);
    const html = await shown.text();
    expect(html).toContain("<h1>Connect Test client</h1>");
    expect(html).toContain("client.test · returns to client.test");
    expect(html).toContain(`<select name="grant:project:${reports.id}"`);
    // A new key's limits, from read only, with the tools that delete unticked and pages capped at org.
    expect(html).toContain('<select name="access" aria-label="Scope"><option value="read" selected>Read only</option><option value="write">Read + write</option></select>');
    expect(html).toContain('<option value="org" selected>Up to team pages</option>');
    expect(html).toContain('<input type="checkbox" name="tool" value="read_artifact" checked>');
    expect(html).toContain('<input type="checkbox" name="tool" value="delete_artifact">');
    // A client that asks only to read is never offered write.
    const readOnly = await (await page(`/oauth/authorize?${authorizeQuery(challenge, { scope: "read" })}`, ana.cookie)).text();
    expect(readOnly).not.toContain('value="write"');
    expect(html).toContain('<option value="90" selected>Expires in 90 days</option>');
    expect(fetched).toEqual([CLIENT]);
    // The document is cached, so showing the page again fetches nothing.
    expect((await page(`/oauth/authorize?${query}`, ana.cookie)).status).toBe(200);
    expect(fetched).toEqual([CLIENT]);

    const fields = hiddenFields(html);
    expect(Object.fromEntries(fields)).toEqual({ ...Object.fromEntries(query), tools_offered: "1", review_offered: "1" });
    // No control shares a name with a parameter the form carries back, which would send it twice.
    const controls = [...html.matchAll(/<(?:input|select)(?![^>]*type="hidden")[^>]*name="([^"]+)"/g)].map((match) => match[1]);
    for (const name of query.keys()) expect(controls).not.toContain(name);
    // The form as a browser sends it: the tools ticked and the cap selected by default too.
    const ticked = [...html.matchAll(/name="tool" value="(\w+)" checked/g)].map((match) => match[1]);
    expect(ticked).toContain("publish_artifact");
    expect(ticked).not.toContain("delete_artifact");
    const answered = await consent(ana.cookie, fields, { [`grant:project:${reports.id}`]: "editor", tool: ticked, max_visibility: "org" });
    expect(answered.status).toBe(303);
    const back = location(answered);
    expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
    expect(back.searchParams.get("state")).toBe("st4te");
    expect(back.searchParams.get("iss")).toBe(APP);
    const code = back.searchParams.get("code") ?? "";
    expect(code).toStartWith("oac_");

    const exchanged = await exchange(code, verifier);
    expect(exchanged.status).toBe(200);
    expect(exchanged.headers.get("cache-control")).toBe("no-store");
    const tokens = (await exchanged.json()) as Tokens;
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "read write" });
    expect(tokens.access_token).toStartWith("oat_");
    expect(tokens.refresh_token).toStartWith("ort_");

    const me = await tool(tokens.access_token, "whoami");
    expect(me).toMatchObject({ kind: "agent", name: "Test client", scope: "write", agent: { agent_type: "custom", sponsor: { email: ana.email } } });
    expect(me.grants).toEqual([{ resource_type: "project", resource_id: reports.id, name: "Reports", role: "editor", via: "direct", expires_at: null }]);
    const published = await tool(tokens.access_token, "publish_artifact", { title: "Weekly", html: "<p>w</p>", project_id: reports.id });
    expect(published.owner).toMatchObject({ kind: "agent", name: "Test client" });
    expect((await callTool(tokens.access_token, "publish_artifact", { title: "Anywhere", html: "x" })).content[0].text).toBe(AGENT_TARGET);
    const elsewhere = (await tool(ana.key, "publish_artifact", { title: "Private", html: "p" })).id;
    const agent = await agentOf(ana);
    expect((await tool(ana.key, "list_agents")).agents[0].keys).toMatchObject([{ name: "Test client", kind: "oauth", scope: "write" }]);
    expect((await callTool(tokens.access_token, "read_artifact", { artifact_id: elsewhere })).content[0].text).toBe(
      `No such artifact, or you cannot see it. The person who made this agent can give it a role on artifact ${elsewhere} at ${APP}/agents/${agent.id}`
    );

    const events = await env.STORE.query<{ action: string; detail: string }>("SELECT action, detail FROM events WHERE action IN ('agent.create', 'grant.create', 'oauth.connect') ORDER BY id");
    expect(events.map((event) => event.action)).toEqual(["agent.create", "grant.create", "oauth.connect"]);
    expect(JSON.parse(events[2].detail)).toMatchObject({ client_id: CLIENT, client_name: "Test client", scope: "write", surface: "browser" });
  });

  test("works only at /mcp, as whom the consent chose, never with X-Act-As", async () => {
    const tokens = await connect(ana);
    expect((await send(new Request(`${APP}/api/v1/me`, { headers: { authorization: `Bearer ${tokens.access_token}` } }))).status).toBe(401);
    for (const email of ["ben@string.example", "ana@string.example"]) {
      const refused = await mcp(tokens.access_token, "whoami", {}, { "x-act-as": email });
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as any).error.message).toBe("X-Act-As is refused on an OAuth connection");
    }
    expect((await mcp(tokens.access_token, "whoami")).status).toBe(200);
  });

  test("rotates refresh tokens, and a refresh token used twice revokes the connection", async () => {
    const first = await connect(ana);
    const rotated = await refresh(first.refresh_token);
    expect(rotated.status).toBe(200);
    const second = (await rotated.json()) as Tokens;
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect((await tool(second.access_token, "whoami")).name).toBe("Test client");

    await env.STORE.run("UPDATE oauth_tokens SET used_at = ? WHERE used_at IS NOT NULL", [new Date(Date.now() - 120_000).toISOString()]);
    expect(await oauthError(await refresh(first.refresh_token))).toEqual({
      status: 400,
      error: "invalid_grant",
      error_description: "This refresh token was already used, so its connection is revoked; connect again"
    });
    expect((await mcp(second.access_token, "whoami")).status).toBe(401);
    expect((await oauthError(await refresh(second.refresh_token))).error).toBe("invalid_grant");
    const revoked = await env.STORE.first<{ action: string; detail: string }>("SELECT action, detail FROM events WHERE action = 'oauth.revoke'");
    expect(JSON.parse(revoked?.detail ?? "{}")).toMatchObject({ client_id: CLIENT, reason: "refresh token used twice" });
    expect(await env.STORE.first<{ revoked_at: string | null }>("SELECT revoked_at FROM api_keys WHERE kind = 'oauth'")).not.toEqual({ revoked_at: null });
  });

  test("a refresh retried or raced once within a minute gets a pair of its own and keeps the connection", async () => {
    const first = await connect(ana);
    const raced = await Promise.all([refresh(first.refresh_token), refresh(first.refresh_token)]);
    expect(raced.map((reply) => reply.status)).toEqual([200, 200]);
    for (const reply of raced) expect((await tool(((await reply.json()) as Tokens).access_token, "whoami")).name).toBe("Test client");
    expect(await env.STORE.query("SELECT action FROM events WHERE action = 'oauth.revoke'")).toEqual([]);

    // A third use, within the minute or not, is reuse.
    expect(await oauthError(await refresh(first.refresh_token))).toMatchObject({ error: "invalid_grant", error_description: "This refresh token was already used, so its connection is revoked; connect again" });
    const connection = await env.STORE.first<{ id: string }>("SELECT id FROM api_keys WHERE kind = 'oauth'");
    expect(await env.STORE.query("SELECT organization_id, actor_kind, key_id FROM events WHERE action = 'oauth.revoke'")).toEqual([
      { organization_id: "team", actor_kind: "agent", key_id: connection?.id }
    ]);
  });

  test("a refresh asks no more than was granted, for the same client and resource, and may ask for less", async () => {
    const reader = await connect(ana, { access: "read" });
    expect(reader.scope).toBe("read");
    expect(await oauthError(await refresh(reader.refresh_token, { scope: "read write" }))).toMatchObject({ error: "invalid_scope", error_description: "This connection was granted read" });
    expect(await oauthError(await refresh(reader.refresh_token, { client_id: "https://other.test/client.json" }))).toMatchObject({ error: "invalid_grant" });
    expect(await oauthError(await refresh(reader.refresh_token, { resource: `${APP}/api/v1` }))).toMatchObject({ error: "invalid_target" });
    expect((await refresh(reader.refresh_token, { scope: "read" })).status).toBe(200);

    // A write connection's refresh may ask for read alone: that access token only reads, and the next refresh may ask for write again.
    const writer = await connect(ana);
    const narrowed = (await (await refresh(writer.refresh_token, { scope: "read" })).json()) as Tokens;
    expect(narrowed.scope).toBe("read");
    expect(await tool(narrowed.access_token, "whoami")).toMatchObject({ scope: "read" });
    const widened = (await (await refresh(narrowed.refresh_token)).json()) as Tokens;
    expect(widened.scope).toBe("read write");
    expect(await tool(widened.access_token, "whoami")).toMatchObject({ scope: "write" });
  });

  test("a disabled sponsor ends their agent's connection at the token endpoint too", async () => {
    const tokens = await connect(ana);
    await env.STORE.run("UPDATE principals SET disabled_at = ? WHERE id = ?", [NOW(), ana.id]);
    expect(await oauthError(await refresh(tokens.refresh_token))).toMatchObject({
      error: "invalid_grant",
      error_description: "This connection was revoked or has expired, or its account is disabled; connect again"
    });
  });

  test("a code works once: using it again revokes what the first exchange gave", async () => {
    const tokens = await connect(ana);
    // Without the verifier, a replay is refused and ends nothing.
    expect(await oauthError(await exchange(tokens.code, (await pkce()).verifier))).toMatchObject({ error_description: "code_verifier does not match the code_challenge" });
    expect((await mcp(tokens.access_token, "whoami")).status).toBe(200);
    expect(await oauthError(await exchange(tokens.code, tokens.verifier))).toEqual({
      status: 400,
      error: "invalid_grant",
      error_description: "This code was already used, so its connection is revoked; connect again"
    });
    expect((await mcp(tokens.access_token, "whoami")).status).toBe(401);
    expect((await oauthError(await refresh(tokens.refresh_token))).error).toBe("invalid_grant");
    // Replaying it again records no second revocation.
    await exchange(tokens.code, tokens.verifier);
    expect(await env.STORE.query("SELECT action FROM events WHERE action = 'oauth.revoke'")).toEqual([{ action: "oauth.revoke" }]);
  });

  test("a wrong verifier, client, redirect URI or resource gets no tokens, and leaves the code to its client", async () => {
    const { verifier, challenge } = await pkce();
    const codeFor = async () => location(await consent(ana.cookie, authorizeQuery(challenge))).searchParams.get("code") ?? "";
    const kept = await codeFor();
    expect(await oauthError(await exchange(kept, (await pkce()).verifier))).toMatchObject({
      error: "invalid_grant",
      error_description: "code_verifier does not match the code_challenge"
    });
    expect(await oauthError(await exchange(kept, verifier, { resource: `${APP}/other` }))).toMatchObject({ error: "invalid_target" });
    expect((await exchange(kept, verifier)).status).toBe(200);
    expect(await oauthError(await exchange(await codeFor(), "short"))).toMatchObject({ error: "invalid_request" });
    expect(await oauthError(await exchange(await codeFor(), verifier, { client_id: "https://other.test/client.json" }))).toMatchObject({ error: "invalid_grant" });
    expect(await oauthError(await exchange(await codeFor(), verifier, { redirect_uri: "https://client.test/elsewhere" }))).toMatchObject({
      error: "invalid_grant",
      error_description: "redirect_uri is not the one the code was sent to"
    });
    expect(await oauthError(await exchange(await codeFor(), verifier, { resource: `${APP}/other` }))).toMatchObject({ error: "invalid_target", error_description: `resource must be ${RESOURCE}` });
    expect(await oauthError(await exchange("oac_unknown", verifier))).toMatchObject({ error: "invalid_grant" });
    expect(await oauthError(await tokenRequest({ grant_type: "password", client_id: CLIENT }))).toMatchObject({ error: "unsupported_grant_type" });
    expect(await oauthError(await tokenRequest({ grant_type: "authorization_code", code: "x", code_verifier: verifier }))).toMatchObject({ status: 401, error: "invalid_client" });
    // An expired code is refused as such, and revokes nothing.
    const late = await codeFor();
    await env.STORE.run("UPDATE oauth_codes SET expires_at = ?", ["2000-01-01T00:00:00.000Z"]);
    expect(await oauthError(await exchange(late, verifier))).toMatchObject({ error: "invalid_grant", error_description: "This code has expired; connect again" });
  });

  test("fetches the document from an address its check found, so a name that answers a private one to a later lookup reaches nothing", async () => {
    const { challenge } = await pkce();
    let lookups = 0;
    const addresses: string[] = [];
    env = {
      ...env,
      NETWORK: {
        resolve: async () => (lookups++ === 0 ? ["93.184.216.34"] : ["10.0.0.7"]),
        fetch: (url) => Promise.reject(new Error(`fetched ${url} by name`)),
        fetchAt: (url, address, init) => (addresses.push(address), NETWORK.fetch(url, init))
      }
    };
    expect((await page(`/oauth/authorize?${authorizeQuery(challenge)}`, ana.cookie)).status).toBe(200);
    expect([lookups, addresses, fetched]).toEqual([1, ["93.184.216.34"], [CLIENT]]);
  });

  test("a request that fails any check is refused on the page and sends the browser nowhere", async () => {
    const { challenge } = await pkce();
    const BAD = "https://bad.test/client.json";
    const at = (fields: Record<string, string | null>) => page(`/oauth/authorize?${authorizeQuery(challenge, fields)}`, ana.cookie);
    const shownError = async (fields: Record<string, string | null>) => {
      const response = await at(fields);
      expect(response.status).toBe(400);
      expect(response.headers.has("location")).toBe(false);
      return (await response.text()).match(/<p class="muted">([^<]*)<\/p>/)?.[1];
    };
    expect(await shownError({ client_id: null })).toBe("The app&#39;s request names no client_id.");
    expect(await shownError({ client_id: "cli_unknown" })).toBe("The app asked to connect as a client this server does not know. Connect it again from the app.");
    for (const clientID of ["https://10.0.0.1/client.json", "https://localhost./client.json", "https://metadata.google.internal./x", "https://printer.local./x", "https://private.test/client.json"]) {
      expect(await shownError({ client_id: clientID })).toBe("The app&#39;s client_id is not an address this server can fetch its details from.");
    }
    expect(await shownError({ redirect_uri: "https://evil.test/callback" })).toBe("Test client did not register https://evil.test/callback to come back to.");
    for (const [served, reason] of [
      [{ status: 404, body: "{}" }, "it answered 404"],
      [{ body: { ...METADATA, client_id: "https://client.test/other.json" } }, "its client_id is not the address it was fetched from"],
      [{ body: { ...METADATA, client_id: BAD, token_endpoint_auth_method: "client_secret_basic" } }, "token_endpoint_auth_method is client_secret_basic, and this server takes public clients only"],
      [{ body: { ...METADATA, client_id: BAD, redirect_uris: ["javascript:alert(1)"] } }, "redirect_uris must list 1 to 10 https, loopback or app addresses, without fragments"],
      [{ body: "x".repeat(6000) }, "it is larger than 5 KB"]
    ] as const) {
      documents = { [BAD]: served };
      expect(await shownError({ client_id: BAD })).toBe(`bad.test&#39;s client details at ${BAD} cannot be used: ${reason}.`);
    }
    // A document that could not be used is never cached: it is fetched again.
    expect(fetched.filter((url) => url === BAD)).toHaveLength(5);

    // Even once the client and its redirect check out: a client may register any address, so only the person's answer goes there.
    expect(await shownError({ code_challenge: null })).toBe("The app&#39;s request has no S256 PKCE code_challenge.");
    expect(await shownError({ code_challenge_method: "plain" })).toBe("The app&#39;s request has no S256 PKCE code_challenge.");
    expect(await shownError({ resource: `${APP}/api/v1` })).toBe(`The app&#39;s request names a resource other than ${RESOURCE}.`);
    expect(await shownError({ response_type: "token" })).toBe("The app&#39;s request must ask for response_type code.");
    expect(await shownError({ response_type: null, redirect_uri: null })).toBe("The app&#39;s request must ask for response_type code.");
    const repeated = new URLSearchParams(authorizeQuery(challenge));
    repeated.append("resource", RESOURCE);
    const twice = await page(`/oauth/authorize?${repeated}`, ana.cookie);
    expect(twice.status).toBe(400);
    expect(twice.headers.has("location")).toBe(false);

    const declined = await consent(ana.cookie, authorizeQuery(challenge), { decision: "deny" });
    expect(declined.status).toBe(303);
    expect(location(declined).searchParams.get("error")).toBe("access_denied");
    expect(await env.STORE.query("SELECT id FROM api_keys WHERE kind = 'oauth'")).toEqual([]);
  });

  test("looks up no more new apps a minute for one person than registrations allow", async () => {
    env = buildEnv({ STORE: env.STORE, FILES: env.FILES, NETWORK, OAUTH_REGISTRATIONS_PER_MINUTE: "2" });
    const { challenge } = await pkce();
    const lookUp = (n: number) => page(`/oauth/authorize?${authorizeQuery(challenge, { client_id: `https://bad.test/${n}.json` })}`, ana.cookie);
    expect((await lookUp(1)).status).toBe(400);
    expect((await lookUp(2)).status).toBe(400);
    expect((await lookUp(3)).status).toBe(429);
    expect(fetched.filter((url) => url.startsWith("https://bad.test/"))).toEqual(["https://bad.test/1.json", "https://bad.test/2.json"]);
  });

  test("holds the limits a key would: the tools ticked, the visibility cap and, acting as the person, folders", async () => {
    const refusalOf = (tokens: Tokens, name: string) => callTool(tokens.access_token, name, {}).then((result) => result.content[0].text);
    // Tools: only those ticked, which tools/list shows, and whoami.
    const narrow = await connect(ana, { tools_offered: "1", tool: ["read_artifact", "list_artifacts"], max_visibility: "public" });
    expect((await listedTools(narrow.access_token)).sort()).toEqual(["list_artifacts", "read_artifact", "whoami"]);
    expect(await refusalOf(narrow, "create_project")).toBe(`This API key may not call create_project; ask its owner for a key that may, at ${APP}/agents`);
    const event = await env.STORE.first<{ detail: string }>("SELECT detail FROM events WHERE action = 'oauth.connect'");
    expect(JSON.parse(event?.detail ?? "{}").restrictions).toEqual({ tools: ["read_artifact", "list_artifacts"], max_visibility: null, projects: null });

    // Visibility: a connection capped at private publishes nothing more visible.
    const tokens = await connect(ana, { acts_as: "me", tools_offered: "1", tool: ["publish_artifact", "list_artifacts"], max_visibility: "private" });
    expect((await callTool(tokens.access_token, "publish_artifact", { title: "Wide", html: "x", visibility: "org", project_id: reports.id })).content[0].text).toBe(
      `This API key is capped at private visibility, so it may not make or change a org page; ask its owner for a key with a higher cap at ${APP}/agents`
    );
    expect((await tool(tokens.access_token, "publish_artifact", { title: "Narrow", html: "x", visibility: "private", project_id: reports.id })).visibility).toBe("private");

    // Folders: acting as the person, only inside the ones picked; an agent's connection has its grants instead.
    const elsewhere = await tool(ana.key, "publish_artifact", { title: "Elsewhere", html: "x" });
    const inside = await tool(ana.key, "publish_artifact", { title: "Inside", html: "x", project_id: reports.id });
    const folded = await connect(ana, { acts_as: "me", projects: reports.id });
    expect((await tool(folded.access_token, "list_artifacts", {})).artifacts.map((artifact: { id: string }) => artifact.id)).not.toContain(elsewhere.id);
    expect((await tool(folded.access_token, "read_artifact", { artifact_id: inside.id })).id).toBe(inside.id);
    expect((await callTool(folded.access_token, "read_artifact", { artifact_id: elsewhere.id })).content[0].text).toBe("No such artifact, or you cannot see it");
  });

  test("a read-only connection lists comments and writes none, as a read-only key does", async () => {
    const notes = await tool(ana.key, "publish_artifact", { title: "Notes", html: "x", project_id: reports.id });
    const tokens = await connect(ana, { acts_as: "me", access: "read" });
    const names = await listedTools(tokens.access_token);
    expect(names).toContain("list_comments");
    for (const name of ["create_comment", "reply_to_comment", "resolve_comment", "delete_comment"]) expect(names).not.toContain(name);
    expect((await callTool(tokens.access_token, "list_comments", { artifact_id: notes.id })).isError).toBeUndefined();
    expect((await callTool(tokens.access_token, "create_comment", { artifact_id: notes.id, body: "Looks good" })).content[0].text).toBe(
      `This API key is read-only, so it may not call create_comment; ask its owner for one that can write, at ${APP}/agents`
    );
  });

  test("acting as the person makes a key of theirs, listed with their keys", async () => {
    const tokens = await connect(ana, { acts_as: "me", access: "read" });
    expect(await tool(tokens.access_token, "whoami")).toMatchObject({ kind: "user", email: ana.email, scope: "read" });
    expect((await callTool(tokens.access_token, "create_project", { name: "No" })).content[0].text).toBe(
      `This API key is read-only, so it may not call create_project; ask its owner for one that can write, at ${APP}/agents`
    );
    expect(await env.STORE.query("SELECT id FROM principals WHERE kind = 'agent'")).toEqual([]);
    const listing = await (await page("/agents", ana.cookie)).text();
    expect(listing).toContain("Test client<br><span class=\"small muted\">OAuth connection</span>");
    // The key row underneath a connection never works as an API key.
    const underneath = await mintKey(env.STORE, { principalID: ana.id, name: "x", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null, clientID: CLIENT }, NOW());
    expect((await mcp(underneath.secret, "whoami")).status).toBe(401);
    await env.STORE.run("DELETE FROM api_keys WHERE id = ?", [underneath.id]);

    const [connection] = await env.STORE.query<{ id: string }>("SELECT id FROM api_keys WHERE kind = 'oauth'");
    expect((await send(new Request(`${APP}/keys/${connection.id}/revoke`, { method: "POST", headers: { cookie: ana.cookie, origin: APP }, body: new URLSearchParams() }))).status).toBe(303);
    expect((await mcp(tokens.access_token, "whoami")).status).toBe(401);
    expect(await oauthError(await refresh(tokens.refresh_token))).toMatchObject({ error: "invalid_grant", error_description: "This connection was revoked or has expired, or its account is disabled; connect again" });
  });

  test("a customer connects a viewer agent, never one that acts as them or writes", async () => {
    const cara = await person("cara@example.com", null);
    const { challenge } = await pkce();
    const html = await (await page(`/oauth/authorize?${authorizeQuery(challenge)}`, cara.cookie)).text();
    expect(html).not.toContain('value="me"');
    expect(html).not.toContain('value="write"');
    const asMe = await consent(cara.cookie, authorizeQuery(challenge), { acts_as: "me" });
    expect(asMe.status).toBe(403);
    expect(await env.STORE.query("SELECT action FROM events WHERE action LIKE 'oauth.%'")).toEqual([{ action: "oauth.connect.denied" }]);
    const tokens = await connect(cara, { access: "write" });
    expect(tokens.scope).toBe("read");
    expect(await tool(tokens.access_token, "whoami")).toMatchObject({ kind: "agent", scope: "read" });
  });

  test("lasts no longer than its organization allows", async () => {
    await env.STORE.run("INSERT INTO organization_settings (organization_id, max_connection_days, updated_by, updated_at) VALUES ('team', 30, ?, ?)", [ana.id, NOW()]);
    const { challenge } = await pkce();
    const html = await (await page(`/oauth/authorize?${authorizeQuery(challenge)}`, ana.cookie)).text();
    expect(html).toContain('<select name="expires_days" aria-label="Expiry"><option value="30" selected>Expires in 30 days</option></select>');
    expect((await consent(ana.cookie, authorizeQuery(challenge), { expires_days: "90" })).status).toBe(400);
    expect((await consent(ana.cookie, authorizeQuery(challenge), { expires_days: "" })).status).toBe(400);

    await connect(ana, { expires_days: "30" });
    const [connection] = await env.STORE.query<{ expires_at: string }>("SELECT expires_at FROM api_keys WHERE kind = 'oauth'");
    const days = (Date.parse(connection.expires_at) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30);
    const tokens = await env.STORE.query<{ kind: string; expires_at: string }>("SELECT kind, expires_at FROM oauth_tokens");
    for (const token of tokens) expect(token.expires_at <= connection.expires_at).toBe(true);

    // The instance's MAX_CONNECTION_DAYS holds where an organization sets nothing.
    env = buildEnv({ STORE: env.STORE, FILES: env.FILES, NETWORK, MAX_CONNECTION_DAYS: "45" });
    await env.STORE.run("DELETE FROM organization_settings");
    const capped = await (await page(`/oauth/authorize?${authorizeQuery(challenge)}`, ana.cookie)).text();
    expect(capped).toContain('<option value="30">Expires in 30 days</option><option value="45" selected>Expires in 45 days</option></select>');

    // An organization's cap is bounded as MAX_CONNECTION_DAYS is.
    const setCap = (days: string) =>
      send(
        new Request(`${APP}/admin/quotas/organizations`, {
          method: "POST",
          headers: { cookie: ana.cookie, origin: APP },
          body: new URLSearchParams({ organization_id: "team", max_connection_days: days })
        })
      );
    for (const days of ["0", "3651"]) expect((await setCap(days)).status).toBe(400);
    expect((await setCap("3650")).status).toBe(303);

    // A team whose people only connect, with nothing published, can be capped too.
    const admin = await (await page("/admin/pages", ana.cookie)).text();
    expect(admin).toMatch(/<td data-label="Team">Team<\/td><td data-label="Artifacts">0 of \d+<\/td>[^]*?name="max_connection_days"/);
  });

  test("revocation ends one access token, or with a refresh token the whole connection", async () => {
    const tokens = await connect(ana);
    const revoke = (fields: Record<string, string>) => send(new Request(`${APP}/oauth/revoke`, { method: "POST", body: new URLSearchParams(fields) }));
    expect(await oauthError(await revoke({ token: tokens.access_token, client_id: "https://other.test/client.json" }))).toMatchObject({ error: "unauthorized_client" });
    expect((await revoke({ token: tokens.access_token, client_id: CLIENT })).status).toBe(200);
    expect((await mcp(tokens.access_token, "whoami")).status).toBe(401);
    const next = (await (await refresh(tokens.refresh_token)).json()) as Tokens;
    expect((await mcp(next.access_token, "whoami")).status).toBe(200);

    expect((await revoke({ token: next.refresh_token })).status).toBe(200);
    expect((await mcp(next.access_token, "whoami")).status).toBe(401);
    expect((await revoke({ token: "ort_unknown" })).status).toBe(200);
    expect((await oauthError(await revoke({}))).error).toBe("invalid_request");
    const reasons = await env.STORE.query<{ detail: string }>("SELECT detail FROM events WHERE action = 'oauth.revoke'");
    expect(reasons.map((row) => JSON.parse(row.detail).reason)).toEqual(["revoked by its client"]);
  });

  test("its agent is listed with the connection, which revoking on the Agents page ends", async () => {
    const tokens = await connect(ana, { [`grant:project:${reports.id}`]: "viewer" });
    const [agent] = await env.STORE.query<{ id: string }>("SELECT id FROM principals WHERE kind = 'agent'");
    const listing = await (await page("/agents", ana.cookie)).text();
    expect(listing).toContain(`<a href="/agents/${agent.id}">Test client</a>`);
    expect(listing).toContain("<h2>Connect without a key</h2>");
    const agentPage = await (await page(`/agents/${agent.id}`, ana.cookie)).text();
    expect(agentPage).toContain("Test client<br><span class=\"small muted\">OAuth connection</span>");
    const [connection] = await env.STORE.query<{ id: string }>("SELECT id FROM api_keys WHERE kind = 'oauth'");
    const revoked = await send(
      new Request(`${APP}/agents/${agent.id}/keys/${connection.id}/revoke`, { method: "POST", headers: { cookie: ana.cookie, origin: APP }, body: new URLSearchParams() })
    );
    expect(revoked.status).toBe(303);
    expect((await mcp(tokens.access_token, "whoami")).status).toBe(401);
  });

  test("the scheduled cleanup deletes expired codes and tokens, and revokes a connection left with neither", async () => {
    await connect(ana);
    const { challenge } = await pkce();
    expect((await consent(ana.cookie, authorizeQuery(challenge))).status).toBe(303);
    expect(await env.STORE.query("SELECT kind FROM oauth_tokens ORDER BY kind")).toEqual([{ kind: "access" }, { kind: "refresh" }]);
    const later = new Date(Date.now() + 2 * 3_600_000);
    expect(await pruneOAuth(assertConfig(env), later)).toEqual({ tokens: 1, codes: 2, connections: 1, clients: 0 });
    expect(await env.STORE.query("SELECT kind FROM oauth_tokens")).toEqual([{ kind: "refresh" }]);
    const withTokens = new Set((await env.STORE.query<{ key_id: string }>("SELECT key_id FROM oauth_tokens")).map((row) => row.key_id));
    const connections = await env.STORE.query<{ id: string; revoked_at: string | null }>("SELECT id, revoked_at FROM api_keys WHERE kind = 'oauth'");
    expect(connections.map((row) => `${withTokens.has(row.id) ? "tokens" : "none"}, ${row.revoked_at === null ? "live" : "revoked"}`).sort()).toEqual([
      "none, revoked",
      "tokens, live"
    ]);
  });
});

/** The agent `who` made over this test, read back for the step-up link. */
async function agentOf(who: Person): Promise<{ id: string }> {
  const [agent] = (await tool(who.key, "list_agents")).agents;
  return agent;
}

describe("a client that registers itself", () => {
  const register = (body: unknown, address = "203.0.113.7") =>
    send(new Request(`${APP}/oauth/register`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": address }, body: JSON.stringify(body) }));

  test("gets a public client_id, and a loopback redirect may name any port", async () => {
    const registered = await register({ client_name: "Laptop\nclient", redirect_uris: ["http://localhost/callback"], token_endpoint_auth_method: "client_secret_basic" });
    expect(registered.status).toBe(201);
    const client = (await registered.json()) as Record<string, unknown>;
    expect(client).toMatchObject({
      client_name: "Laptopclient",
      redirect_uris: ["http://localhost/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none"
    });
    expect(client.client_id).toStartWith("cli_");

    const ana = await person("ana@string.example", "team");
    const { verifier, challenge } = await pkce();
    const query = authorizeQuery(challenge, { client_id: String(client.client_id), redirect_uri: "http://localhost:8123/callback" });
    const html = await (await page(`/oauth/authorize?${query}`, ana.cookie)).text();
    expect(html).toContain("registered itself · returns to localhost:8123");
    const answered = await consent(ana.cookie, query);
    expect(answered.headers.get("location")).toStartWith("http://localhost:8123/callback?code=oac_");
    const code = location(answered).searchParams.get("code") ?? "";
    const exchanged = await tokenRequest({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: String(client.client_id), redirect_uri: "http://localhost:8123/callback" });
    expect(exchanged.status).toBe(200);
    expect(fetched).toEqual([]);
    expect((await page(`/oauth/authorize?${authorizeQuery(challenge, { client_id: String(client.client_id), redirect_uri: "http://127.0.0.1:8123/callback" })}`, ana.cookie)).status).toBe(400);
  });

  test("is refused redirects it could not safely be sent to, and is rate limited", async () => {
    for (const redirects of [
      [],
      ["http://example.com/callback"],
      ["https://client.test/cb#fragment"],
      ["javascript:alert(1)"],
      "https://client.test/cb",
      // Hosts the consent page's CSP form-action cannot name.
      ["http://[::1]/callback"],
      ["https://my_host.client.test/cb"],
      ["https://client.test./cb"]
    ]) {
      expect(await oauthError(await register({ redirect_uris: redirects }))).toMatchObject({ status: 400, error: "invalid_redirect_uri" });
    }
    expect(await oauthError(await register({ redirect_uris: ["https://client.test/cb"], grant_types: ["client_credentials"] }))).toMatchObject({ error: "invalid_client_metadata" });
    expect((await register({ redirect_uris: ["cursor://anysphere.cursor-retrieval/oauth/callback"] })).status).toBe(201);

    env = buildEnv({ STORE: env.STORE, FILES: env.FILES, NETWORK, OAUTH_REGISTRATIONS_PER_MINUTE: "2" });
    expect((await register({ redirect_uris: ["https://client.test/cb"] }, "198.51.100.1")).status).toBe(201);
    expect((await register({ redirect_uris: ["https://client.test/cb"] }, "198.51.100.1")).status).toBe(201);
    expect(await oauthError(await register({ redirect_uris: ["https://client.test/cb"] }, "198.51.100.1"))).toMatchObject({ status: 429, error: "temporarily_unavailable" });
    expect((await register({ redirect_uris: ["https://client.test/cb"] }, "198.51.100.2")).status).toBe(201);
  });
});

describe("before migration 0020", () => {
  test("every OAuth endpoint is a 404, /mcp names no authorization server, and an access token is just unknown", async () => {
    env = buildEnv({}, "0020_oauth.sql");
    const ana = await person("ana@string.example", "team");
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server", `/oauth/authorize?client_id=${CLIENT}`]) {
      expect((await page(path, ana.cookie)).status).toBe(404);
    }
    for (const path of ["/oauth/token", "/oauth/register", "/oauth/revoke"]) {
      expect((await send(new Request(`${APP}${path}`, { method: "POST", body: "{}" }))).status).toBe(404);
    }
    const challenge = await mcp("oat_anything", "whoami");
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get("www-authenticate")).toBe('Bearer realm="artifacts", error="invalid_token"');
    const listing = await (await page("/agents", ana.cookie)).text();
    expect(listing).not.toContain("Connect without a key");
    expect((await tool(ana.key, "whoami")).email).toBe(ana.email);
    expect(fetched).toEqual([]);
  });
});
