import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig } from "./config";
import { sha256Hex } from "./crypto_helpers";
import { createSession, mintKey, recordSignIn } from "./identity";
import { NOT_AVAILABLE, pruneDeviceCodes } from "./oauth/device";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const CLIENT = "example-cli";
const USER_CODE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});
afterEach(() => setSystemTime());

type Person = { id: string; email: string; cookie: string; key: string };

async function person(email: string, organizationID: string | null): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "laptop", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, email, cookie, key: secret };
}

async function tool(key: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  const { result } = (await response.json()) as { result: { isError?: boolean; structuredContent: any; content: { text: string }[] } };
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

async function rest(key: string, path: string): Promise<any> {
  const response = await send(new Request(`${APP}${path}`, { headers: { authorization: `Bearer ${key}` } }));
  expect(response.status).toBe(200);
  return response.json();
}

type DeviceGrant = { device_code: string; user_code: string; verification_uri: string; verification_uri_complete: string; expires_in: number; interval: number };

const authorizeDevice = (fields: Record<string, string> = {}, headers: Record<string, string> = {}) =>
  send(
    new Request(`${APP}/oauth/device_authorization`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.7", "user-agent": "example-cli/1.0", ...headers },
      body: new URLSearchParams({ client_id: CLIENT, client_name: "Example CLI", ...fields })
    })
  );

async function startLogin(fields: Record<string, string> = {}): Promise<DeviceGrant> {
  const response = await authorizeDevice(fields);
  expect(response.status).toBe(200);
  return (await response.json()) as DeviceGrant;
}

const poll = (deviceCode: string, fields: Record<string, string> = {}) =>
  send(
    new Request(`${APP}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: GRANT, device_code: deviceCode, client_id: CLIENT, ...fields })
    })
  );

/** A poll as a client that keeps to the interval makes it: the last one moves back out of the way first. */
async function pollOnTime(deviceCode: string, fields: Record<string, string> = {}): Promise<Response> {
  await env.STORE.run("UPDATE device_codes SET polled_at = NULL");
  return poll(deviceCode, fields);
}

type Token = { access_token: string; token_type: string; scope: string; expires_in?: number; key_id: string; agent_id: string };

async function oauthError(response: Response): Promise<{ status: number; error: string; error_description: string }> {
  return { status: response.status, ...((await response.json()) as { error: string; error_description: string }) };
}

const page = (path: string, cookie?: string, headers: Record<string, string> = {}) => send(new Request(`${APP}${path}`, { headers: { ...(cookie ? { cookie } : {}), ...headers } }));

function answer(who: Person, userCode: string, fields: Record<string, string | string[]> = {}, headers: Record<string, string> = {}): Promise<Response> {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries({ user_code: userCode, decision: "approve", agent_name: "Example CLI", expires_days: "90", ...fields })) {
    for (const one of [value].flat()) body.append(name, one);
  }
  return send(new Request(`${APP}/device`, { method: "POST", headers: { cookie: who.cookie, origin: APP, ...headers }, body }));
}

const deviceEvents = () =>
  env.STORE.query<{ action: string; actor_id: string; detail: string; organization_id: string | null; key_id: string | null; ip: string | null; user_agent: string | null; client_name: string | null }>(
    "SELECT action, actor_id, detail, organization_id, key_id, ip, user_agent, client_name FROM events WHERE action LIKE 'device.%' OR action IN ('agent.create', 'grant.create', 'agent.disable', 'key.create') ORDER BY id"
  );

describe("device login", () => {
  let pat: Person;
  let reports: { id: string };

  beforeEach(async () => {
    pat = await person("pat@string.example", "team");
    reports = await tool(pat.key, "create_project", { name: "Reports" });
  });

  test("gives a link and a code; a person approves with a folder; the next poll returns the agent's own key", async () => {
    const started = await authorizeDevice();
    expect(started.status).toBe(200);
    expect(started.headers.get("cache-control")).toBe("no-store");
    const grant = (await started.json()) as DeviceGrant;
    expect(grant.device_code).toStartWith("odc_");
    expect(grant.user_code).toMatch(USER_CODE);
    expect(grant).toMatchObject({ verification_uri: `${APP}/device`, verification_uri_complete: `${APP}/device?user_code=${grant.user_code}`, expires_in: 600, interval: 5 });
    expect(await oauthError(await poll(grant.device_code))).toMatchObject({ status: 400, error: "authorization_pending" });

    const complete = new URL(grant.verification_uri_complete);
    const signedOut = await page(`${complete.pathname}${complete.search}`);
    expect(signedOut.status).toBe(302);
    expect(new URL(signedOut.headers.get("location") ?? "", APP).searchParams.get("return")).toBe(`/device?user_code=${grant.user_code}`);

    const shown = await page(`${complete.pathname}${complete.search}`, pat.cookie);
    expect(shown.status).toBe(200);
    const html = await shown.text();
    expect(html).toContain("<h1>Connect Example CLI</h1>");
    expect(html).toContain('example-cli · asked <time datetime="');
    expect(html).toContain(`<p class="user-code">${grant.user_code}</p>`);
    expect(html).toContain(`<select name="grant:project:${reports.id}"`);
    expect(html).toContain('<select name="scope" aria-label="Scope"><option value="read" selected>Read only</option><option value="write">Read + write</option></select>');
    expect(html).toContain('<input type="checkbox" name="review" value="public" checked>');
    expect(html).toContain('<button class="primary" type="submit" name="decision" value="approve">Approve</button>');

    const ticked = [...html.matchAll(/name="tool" value="(\w+)" checked/g)].map((match) => match[1]);
    const answered = await answer(pat, grant.user_code, {
      [`grant:project:${reports.id}`]: "editor",
      scope: "write",
      tools_offered: "1",
      tool: ticked,
      max_visibility: "org",
      review_offered: "1",
      review: ["public", "publish"]
    });
    expect(answered.status).toBe(303);
    expect(answered.headers.get("location")).toStartWith("/device?request=dvc_");
    const approved = await (await page(answered.headers.get("location") ?? "", pat.cookie)).text();
    expect(approved).toContain("<h1>Approved</h1>");
    expect(approved).toContain("Example CLI gets its key when it next checks in.");

    const issued = await pollOnTime(grant.device_code);
    expect(issued.status).toBe(200);
    expect(issued.headers.get("cache-control")).toBe("no-store");
    expect(issued.headers.get("pragma")).toBe("no-cache");
    const token = (await issued.json()) as Token;
    expect(token).toMatchObject({ token_type: "Bearer", scope: "read write" });
    expect(token.access_token).toStartWith("sk_art_");
    expect(token.expires_in).toBeGreaterThan(89 * 86_400);

    const me = await rest(token.access_token, "/api/v1/me");
    expect(me).toMatchObject({ kind: "agent", name: "Example CLI", scope: "write", agent: { agent_type: "custom", sponsor: { email: pat.email } } });
    expect(me.grants).toEqual([{ resource_type: "project", resource_id: reports.id, name: "Reports", role: "editor", via: "direct", expires_at: null }]);
    expect(me.restrictions).toMatchObject({ read_only: false, max_visibility: "org", review: ["public", "publish"] });
    expect(me.tools).not.toContain("delete_artifact");
    // It asked for review of every publish, so its first one waits for a person.
    expect(await tool(token.access_token, "publish_artifact", { title: "Weekly", html: "<p>w</p>", project_id: reports.id })).toHaveProperty("pending_review");

    // The same kind of key /agents makes, of which only the digest is kept; no code is kept as it was either.
    expect(await env.STORE.first<Record<string, unknown>>("SELECT principal_id, name, created_by, kind, key_hash FROM api_keys WHERE id = ?", [token.key_id])).toEqual({
      principal_id: token.agent_id,
      name: "Example CLI",
      created_by: pat.id,
      kind: "key",
      key_hash: await sha256Hex(token.access_token)
    });
    const stored = JSON.stringify([await env.STORE.query("SELECT * FROM device_codes"), await env.STORE.query("SELECT * FROM events")]);
    for (const secret of [token.access_token, grant.device_code, grant.user_code, grant.user_code.replace("-", "")]) expect(stored).not.toContain(secret);

    expect(await oauthError(await pollOnTime(grant.device_code))).toMatchObject({ status: 400, error: "invalid_grant", error_description: "This device code was already used" });
    expect(await (await page(`/device?user_code=${grant.user_code}`, pat.cookie)).text()).toContain("Example CLI has its key.");

    const events = await deviceEvents();
    expect(events.map((event) => event.action)).toEqual(["device.request", "agent.create", "grant.create", "device.approve", "device.issue", "key.create"]);
    const [request, , , approval, issue, created] = events;
    const requestID = JSON.parse(request.detail).device_request_id;
    expect(request).toMatchObject({ actor_id: "svc_system", ip: "203.0.113.7", user_agent: "example-cli/1.0" });
    expect(JSON.parse(request.detail)).toEqual({ device_request_id: requestID, client_id: CLIENT, client_name: "Example CLI", scope: "write" });
    expect(approval).toMatchObject({ actor_id: pat.id, organization_id: "team" });
    expect(JSON.parse(approval.detail)).toMatchObject({ device_request_id: requestID, client_id: CLIENT, client_name: "Example CLI", agent_id: token.agent_id, scope: "write", surface: "browser" });
    expect(JSON.parse(approval.detail).requested_at).toBeString();
    expect(issue).toMatchObject({ actor_id: token.agent_id, organization_id: "team", key_id: token.key_id });
    expect(JSON.parse(issue.detail)).toMatchObject({ device_request_id: requestID, client_id: CLIENT, agent_id: token.agent_id, api_key_id: token.key_id, scope: "write" });
    expect(created).toMatchObject({ actor_id: token.agent_id, organization_id: "team", key_id: token.key_id });
    expect(JSON.parse(created.detail)).toMatchObject({ device_request_id: requestID, agent_id: token.agent_id, api_key_id: token.key_id, name: "Example CLI", scope: "write" });
  });

  test("Deny answers access_denied, makes no agent, and is recorded", async () => {
    const grant = await startLogin();
    const denied = await answer(pat, grant.user_code, { decision: "deny" });
    expect(denied.status).toBe(303);
    const shown = await (await page(denied.headers.get("location") ?? "", pat.cookie)).text();
    expect(shown).toContain("<h1>Denied</h1>");
    expect(shown).toContain("Example CLI gets no key.");
    expect(await oauthError(await pollOnTime(grant.device_code))).toMatchObject({ status: 400, error: "access_denied" });
    // An answer after the first changes nothing.
    expect((await answer(pat, grant.user_code)).status).toBe(303);
    expect(await oauthError(await pollOnTime(grant.device_code))).toMatchObject({ error: "access_denied" });
    expect(await env.STORE.query("SELECT id FROM principals WHERE kind = 'agent'")).toEqual([]);
    const events = await deviceEvents();
    expect(events.map((event) => event.action)).toEqual(["device.request", "device.deny"]);
    expect(events[1]).toMatchObject({ actor_id: pat.id, organization_id: "team" });
    expect(JSON.parse(events[1].detail)).toMatchObject({ client_id: CLIENT, client_name: "Example CLI" });
  });

  test("an expired code answers expired_token, and the page no longer knows it", async () => {
    const grant = await startLogin();
    await env.STORE.run("UPDATE device_codes SET expires_at = ?", [new Date(Date.now() - 1000).toISOString()]);
    expect(await oauthError(await pollOnTime(grant.device_code))).toMatchObject({ status: 400, error: "expired_token" });
    const shown = await page(`/device?user_code=${grant.user_code}`, pat.cookie);
    expect(shown.status).toBe(404);
    expect(await shown.text()).toContain("That code is wrong or has expired.");
    expect((await answer(pat, grant.user_code)).status).toBe(404);
    expect(await env.STORE.query("SELECT id FROM principals WHERE kind = 'agent'")).toEqual([]);
  });

  test("codes last DEVICE_CODE_MINUTES", async () => {
    env = buildEnv({ STORE: env.STORE, FILES: env.FILES, DEVICE_CODE_MINUTES: "2" });
    const grant = await startLogin();
    expect(grant.expires_in).toBe(120);
    const row = await env.STORE.first<{ created_at: string; expires_at: string }>("SELECT created_at, expires_at FROM device_codes");
    expect(Date.parse(row?.expires_at ?? "") - Date.parse(row?.created_at ?? "")).toBe(120_000);
  });

  test("polling sooner than the interval gets slow_down, five seconds more each time", async () => {
    // WHY: polled_at is set a second short of the interval, so the clock stands still while the polls run.
    setSystemTime(new Date());
    const grant = await startLogin();
    expect(await oauthError(await poll(grant.device_code))).toMatchObject({ error: "authorization_pending" });
    expect(await (await poll(grant.device_code)).json()).toMatchObject({ error: "slow_down", interval: 10 });
    expect(await (await poll(grant.device_code)).json()).toMatchObject({ error: "slow_down", interval: 15 });
    await env.STORE.run("UPDATE device_codes SET polled_at = ?", [new Date(Date.now() - 14_000).toISOString()]);
    expect(await (await poll(grant.device_code)).json()).toMatchObject({ error: "slow_down", interval: 20 });
    await env.STORE.run("UPDATE device_codes SET polled_at = ?", [new Date(Date.now() - 20_000).toISOString()]);
    expect(await oauthError(await poll(grant.device_code))).toMatchObject({ error: "authorization_pending" });
  });

  test("a device code works only for the client it was issued to", async () => {
    const grant = await startLogin();
    await answer(pat, grant.user_code);
    expect(await oauthError(await pollOnTime(grant.device_code, { client_id: "other-cli" }))).toMatchObject({
      status: 400,
      error: "invalid_grant",
      error_description: "This device code is unknown, or was issued to another client"
    });
    expect(await oauthError(await pollOnTime("odc_nothing"))).toMatchObject({ error: "invalid_grant" });
    expect(await oauthError(await pollOnTime(""))).toMatchObject({ error: "invalid_request", error_description: "device_code is required" });
    expect(await oauthError(await pollOnTime(grant.device_code, { client_id: "" }))).toMatchObject({ status: 401, error: "invalid_client" });
    expect((await pollOnTime(grant.device_code)).status).toBe(200);
  });

  test("the device endpoint takes a client_id, an optional name and read or read write", async () => {
    expect(await oauthError(await authorizeDevice({ client_id: "" }))).toMatchObject({ status: 400, error: "invalid_request" });
    expect(await oauthError(await authorizeDevice({ client_name: "x".repeat(101) }))).toMatchObject({ error: "invalid_request" });
    expect(await oauthError(await authorizeDevice({ client_name: "bad\u0007name" }))).toMatchObject({ error: "invalid_request" });
    expect(await oauthError(await authorizeDevice({ scope: "admin" }))).toMatchObject({ error: "invalid_scope" });
    const twice = await send(new Request(`${APP}/oauth/device_authorization`, { method: "POST", body: "client_id=a&client_id=b" }));
    expect(await oauthError(twice)).toMatchObject({ error: "invalid_request", error_description: "client_id is given more than once" });
    const json = await send(new Request(`${APP}/oauth/device_authorization`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_id: "json-cli" }) }));
    expect(json.status).toBe(200);
    expect(await env.STORE.first<Record<string, unknown>>("SELECT client_name, scope FROM device_codes WHERE client_id = 'json-cli'")).toEqual({ client_name: "json-cli", scope: "write" });
    expect((await send(new Request(`${APP}/oauth/device_authorization`))).status).toBe(405);
  });

  test("a client that asks only to read is offered read only, and gets a read key, named as the person named its agent", async () => {
    const grant = await startLogin({ scope: "read" });
    const html = await (await page(`/device?user_code=${grant.user_code}`, pat.cookie)).text();
    expect(html).toContain('<select name="scope" aria-label="Scope"><option value="read" selected>Read only</option></select>');
    await answer(pat, grant.user_code, { scope: "write", agent_name: "CI runner" });
    const token = (await (await pollOnTime(grant.device_code)).json()) as Token;
    expect(token.scope).toBe("read");
    const me = await rest(token.access_token, "/api/v1/me");
    expect(me).toMatchObject({ name: "CI runner", scope: "read" });
    expect(await env.STORE.first<Record<string, unknown>>("SELECT name FROM api_keys WHERE id = ?", [token.key_id])).toEqual({ name: "CI runner" });
  });

  test("a client_id is kept as it was sent, so its polls must send it the same", async () => {
    const grant = await startLogin({ client_id: "example-cli " });
    await answer(pat, grant.user_code);
    expect(await oauthError(await pollOnTime(grant.device_code))).toMatchObject({ error: "invalid_grant" });
    expect((await pollOnTime(grant.device_code, { client_id: "example-cli " })).status).toBe(200);
  });

  test("an approval whose second write fails goes back to waiting for an answer", async () => {
    const grant = await startLogin();
    const batch = env.STORE.batch.bind(env.STORE);
    env.STORE.batch = async (statements) => {
      if (statements.some((one) => one.sql.includes("key_limits"))) throw new Error("the store went away");
      return batch(statements);
    };
    expect((await answer(pat, grant.user_code)).status).toBe(500);
    env.STORE.batch = batch;
    expect(await env.STORE.first<Record<string, unknown>>("SELECT status, decided_by, agent_id FROM device_codes")).toEqual({ status: "pending", decided_by: null, agent_id: null });
    expect(await env.STORE.query("SELECT id FROM principals WHERE kind = 'agent'")).toEqual([]);
    expect((await answer(pat, grant.user_code)).status).toBe(303);
    expect((await pollOnTime(grant.device_code)).status).toBe(200);
  });

  test("a person gives the agent no role above their own", async () => {
    const sam = await person("sam@string.example", "team");
    await tool(pat.key, "share_resource", { resource_type: "project", resource_id: reports.id, principal: { email: sam.email }, role: "viewer" });
    const grant = await startLogin();
    const refused = await answer(sam, grant.user_code, { [`grant:project:${reports.id}`]: "editor" });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("at most viewer");
    expect(await oauthError(await pollOnTime(grant.device_code))).toMatchObject({ error: "authorization_pending" });
    expect(await env.STORE.query("SELECT id FROM principals WHERE kind = 'agent'")).toEqual([]);

    expect((await answer(sam, grant.user_code, { [`grant:project:${reports.id}`]: "viewer" })).status).toBe(303);
    const token = (await (await pollOnTime(grant.device_code)).json()) as Token;
    expect((await rest(token.access_token, "/api/v1/me")).grants).toEqual([{ resource_type: "project", resource_id: reports.id, name: "Reports", role: "viewer", via: "direct", expires_at: null }]);
  });

  test("a code is typed in any case, with or without its dash and spaces", async () => {
    const grant = await startLogin();
    const empty = await (await page("/device", pat.cookie)).text();
    expect(empty).toContain('<input name="user_code" required');
    for (const typed of [grant.user_code.toLowerCase(), grant.user_code.replace("-", ""), ` ${grant.user_code.slice(0, 4)} ${grant.user_code.slice(5)} `]) {
      const shown = await page(`/device?${new URLSearchParams({ user_code: typed })}`, pat.cookie);
      expect(shown.status).toBe(200);
      expect(await shown.text()).toContain(`<p class="user-code">${grant.user_code}</p>`);
    }
    expect((await answer(pat, grant.user_code.toLowerCase().replace("-", " "))).status).toBe(303);
    expect((await pollOnTime(grant.device_code)).status).toBe(200);
  });

  test("codes tried are limited per person and per address, and each wrong one is recorded", async () => {
    env = buildEnv({ STORE: env.STORE, FILES: env.FILES, DEVICE_LOGINS_PER_MINUTE: "2" });
    const from = (address: string) => ({ "cf-connecting-ip": address });
    expect((await page("/device?user_code=BBBB-BBBB", pat.cookie, from("198.51.100.1"))).status).toBe(404);
    expect((await page("/device?user_code=BBBB-BBBC", pat.cookie, from("198.51.100.2"))).status).toBe(404);
    const limited = await page("/device?user_code=BBBB-BBBD", pat.cookie, from("198.51.100.3"));
    expect(limited.status).toBe(429);
    expect(await limited.text()).toContain("Too many codes tried; wait a minute and try again");
    const sam = await person("sam@string.example", "team");
    expect((await page("/device?user_code=BBBB-BBBF", sam.cookie, from("198.51.100.1"))).status).toBe(404);
    expect((await page("/device?user_code=BBBB-BBBG", sam.cookie, from("198.51.100.1"))).status).toBe(429);
    const refusals = await env.STORE.query<{ actor_id: string; result: string; deny_reason: string }>("SELECT actor_id, result, deny_reason FROM events WHERE action = 'device.approve.denied' ORDER BY id");
    expect(refusals).toEqual([
      { actor_id: pat.id, result: "denied", deny_reason: "That code is wrong or has expired." },
      { actor_id: pat.id, result: "denied", deny_reason: "That code is wrong or has expired." },
      { actor_id: sam.id, result: "denied", deny_reason: "That code is wrong or has expired." }
    ]);
  });

  test("a login spends two codes of the limit, and the page it ends on none", async () => {
    env = buildEnv({ STORE: env.STORE, FILES: env.FILES, DEVICE_LOGINS_PER_MINUTE: "2" });
    const grant = await startLogin();
    expect((await page(`/device?user_code=${grant.user_code}`, pat.cookie)).status).toBe(200);
    const answered = await answer(pat, grant.user_code);
    for (let view = 0; view < 3; view++) expect((await page(answered.headers.get("location") ?? "", pat.cookie)).status).toBe(200);
    expect((await page(`/device?user_code=${grant.user_code}`, pat.cookie)).status).toBe(429);
    const sam = await person("sam@string.example", "team");
    expect((await page(answered.headers.get("location") ?? "", sam.cookie)).status).toBe(404);
  });

  test("starting a login is limited per address", async () => {
    env = buildEnv({ STORE: env.STORE, FILES: env.FILES, DEVICE_LOGINS_PER_MINUTE: "2" });
    expect((await authorizeDevice()).status).toBe(200);
    expect((await authorizeDevice()).status).toBe(200);
    expect(await oauthError(await authorizeDevice())).toMatchObject({ status: 429, error: "temporarily_unavailable" });
    expect((await authorizeDevice({}, { "cf-connecting-ip": "203.0.113.8" })).status).toBe(200);
  });

  test("a request someone else answered looks like a wrong code", async () => {
    const sam = await person("sam@string.example", "team");
    const grant = await startLogin();
    await answer(pat, grant.user_code);
    const shown = await page(`/device?user_code=${grant.user_code}`, sam.cookie);
    expect(shown.status).toBe(404);
    expect((await answer(sam, grant.user_code, { decision: "deny" })).status).toBe(404);
    expect((await pollOnTime(grant.device_code)).status).toBe(200);
  });

  test("answering twice at once makes one agent", async () => {
    const grant = await startLogin();
    const answers = await Promise.all([answer(pat, grant.user_code), answer(pat, grant.user_code)]);
    expect(answers.map((response) => response.status)).toEqual([303, 303]);
    expect(await env.STORE.query("SELECT id FROM principals WHERE kind = 'agent'")).toHaveLength(1);
    expect((await pollOnTime(grant.device_code)).status).toBe(200);
  });

  test("an approval still recording its agent is pending, and an agent disabled before its poll gets no key", async () => {
    const grant = await startLogin();
    await env.STORE.run("UPDATE device_codes SET status = 'approved', decided_by = ?", [pat.id]);
    expect(await oauthError(await pollOnTime(grant.device_code))).toMatchObject({ error: "authorization_pending" });

    const second = await startLogin();
    await answer(pat, second.user_code);
    const row = await env.STORE.first<{ agent_id: string }>("SELECT agent_id FROM device_codes WHERE status = 'approved' AND agent_id IS NOT NULL");
    const disabled = await send(new Request(`${APP}/agents/${row?.agent_id}/disable`, { method: "POST", headers: { cookie: pat.cookie, origin: APP }, body: new URLSearchParams() }));
    expect(disabled.status).toBe(303);
    expect(await oauthError(await pollOnTime(second.device_code))).toMatchObject({ error: "access_denied", error_description: "The agent was disabled before it got its key" });
    expect(await env.STORE.query("SELECT id FROM api_keys WHERE principal_id = ?", [row?.agent_id ?? ""])).toEqual([]);
  });

  test("the answer is a same-origin form post from someone signed in", async () => {
    const grant = await startLogin();
    expect((await answer(pat, grant.user_code, {}, { origin: "https://elsewhere.example" })).status).toBe(403);
    const signedOut = await send(new Request(`${APP}/device`, { method: "POST", headers: { origin: APP }, body: new URLSearchParams({ user_code: grant.user_code, decision: "approve" }) }));
    expect(signedOut.status).toBe(303);
    expect(new URL(signedOut.headers.get("location") ?? "", APP).searchParams.get("return")).toBe(`/device?user_code=${grant.user_code}`);
    expect(await oauthError(await pollOnTime(grant.device_code))).toMatchObject({ error: "authorization_pending" });
  });

  test("the authorization server metadata names the device endpoint and grant", async () => {
    const metadata = (await (await page("/.well-known/oauth-authorization-server")).json()) as Record<string, unknown>;
    expect(metadata.device_authorization_endpoint).toBe(`${APP}/oauth/device_authorization`);
    expect(metadata.grant_types_supported).toEqual(["authorization_code", "refresh_token", GRANT]);
  });

  test("the scheduled job disables an approved agent its device never came for, and deletes requests a day after they expire", async () => {
    const old = await startLogin();
    await startLogin();
    const late = await startLogin();
    await answer(pat, late.user_code);
    const { agent_id } = (await env.STORE.first<{ agent_id: string }>("SELECT agent_id FROM device_codes WHERE agent_id IS NOT NULL")) ?? { agent_id: "" };
    await env.STORE.run("UPDATE device_codes SET expires_at = ? WHERE agent_id IS NOT NULL", [new Date(Date.now() - 1000).toISOString()]);
    await env.STORE.run("UPDATE device_codes SET expires_at = ? WHERE device_code_hash = ?", [new Date(Date.now() - 2 * 86_400_000).toISOString(), await sha256Hex(old.device_code)]);

    expect(await pruneDeviceCodes(assertConfig(env), new Date())).toEqual({ stranded: 1, requests: 1 });
    expect(await env.STORE.query("SELECT id FROM device_codes")).toHaveLength(2);
    expect((await env.STORE.first<{ disabled_at: string | null }>("SELECT disabled_at FROM principals WHERE id = ?", [agent_id]))?.disabled_at).toBeString();
    const disabled = (await deviceEvents()).filter((event) => event.action === "agent.disable");
    expect(disabled).toHaveLength(1);
    expect(disabled[0]).toMatchObject({ actor_id: "svc_system", organization_id: "team" });
    expect(JSON.parse(disabled[0].detail)).toMatchObject({ agent_id, reason: "its device login expired before the device came for its key" });
    expect(await oauthError(await pollOnTime(late.device_code))).toMatchObject({ error: "expired_token" });
    expect(await pruneDeviceCodes(assertConfig(env), new Date())).toEqual({ stranded: 0, requests: 0 });
  });
});

describe("before migration 0031", () => {
  test("device login says it is not available yet, and everything else works", async () => {
    env = buildEnv({}, "0031_device_login.sql");
    const started = await authorizeDevice();
    expect(started.status).toBe(503);
    expect(await started.json()).toEqual({ error: "not_enabled", error_description: NOT_AVAILABLE });
    expect(await oauthError(await poll("odc_anything"))).toMatchObject({ status: 503, error: "not_enabled" });
    const pat = await person("pat@string.example", "team");
    for (const response of [await page("/device?user_code=BCDF-GHJK", pat.cookie), await answer(pat, "BCDF-GHJK"), await page("/device")]) {
      expect(response.status).toBe(503);
      expect(await response.text()).toContain("Device login is not available on this server yet");
    }
    const metadata = (await (await page("/.well-known/oauth-authorization-server")).json()) as Record<string, unknown>;
    expect(metadata).not.toHaveProperty("device_authorization_endpoint");
    expect(metadata.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    expect(await pruneDeviceCodes(assertConfig(env), new Date())).toEqual({ skipped: "migration 0031_device_login.sql is not applied" });

    expect((await tool(pat.key, "create_project", { name: "Reports" })).name).toBe("Reports");
    expect((await tool(pat.key, "create_agent", { name: "By hand" })).name).toBe("By hand");
    expect((await page("/agents", pat.cookie)).status).toBe(200);
  });

  test("before migration 0020 too, the device endpoint says so, while /oauth/token is a 404 as every OAuth endpoint is", async () => {
    env = buildEnv({}, "0020_oauth.sql");
    expect(await oauthError(await authorizeDevice())).toMatchObject({ status: 503, error: "not_enabled" });
    expect((await poll("odc_anything")).status).toBe(404);
  });
});
