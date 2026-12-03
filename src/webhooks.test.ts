import { createHmac, timingSafeEqual } from "node:crypto";
import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig, TEAM } from "./config";
import { EVENT_TYPES } from "./feed";
import { createSession, mintKey, recordSignIn } from "./identity";
import { runJobs } from "./jobs";
import type { KeyLimits } from "./restrictions";
import { APP, applyMigrationTo, buildEnv, FakeContext, notAllowed, readOnlyRefused, type TestEnv } from "./testing/fakes";
import { DELIVER_WEBHOOKS, HIDDEN, KEEP_DAYS, RETRY_MINUTES, SENDS_PER_RUN } from "./webhooks/deliver";
import { endpointRefusal, isPublicAddress, NOT_PUBLIC, type Network } from "./network";
import { MAX_WEBHOOKS, WEBHOOKS_NOT_ENABLED } from "./webhooks/webhooks";
import worker from "./worker";

let env: TestEnv;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();
const MINUTE = 60_000;
const DAY = 86_400_000;

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; key: string; reader: string; cookie: string };
type Request_ = { url: string; headers: Headers; body: string };

const NO_LIMITS: KeyLimits = { tools: null, max_visibility: null, projects: null };
const NO_SUCH_WEBHOOK = "No such webhook, or you cannot see it";
const HOOKS = "https://hooks.example.com/artifacts";
const OTHER = "https://other.example.net/in";

/** What each name resolves to here; a name it does not hold does not resolve. */
let dns: Record<string, string[]>;
/** How every endpoint answers, until a test says otherwise. */
let answer: (request: Request_) => Response | Promise<Response>;
let sent: Request_[];
const network: Network = {
  resolve: async (host) => dns[host] ?? [],
  fetch: async (url, init) => {
    const request = { url, headers: new Headers(init.headers), body: String(init.body) };
    sent.push(request);
    return answer(request);
  }
};

beforeEach(() => {
  dns = { "hooks.example.com": ["93.184.216.34"], "other.example.net": ["2606:2800:220:1::248"] };
  answer = () => new Response("thanks", { status: 200 });
  sent = [];
  env = buildEnv({ NETWORK: network });
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const key = async (scope: "read" | "write") =>
    (await mintKey(env.STORE, { principalID: user.id, name: scope, scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW())).secret;
  return { id: user.id, email, key: await key("write"), reader: await key("read"), cookie: `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}` };
}

/** A membership as a sign-in records it, an admin's as an operator appoints one. */
async function join(who: Person, organizationID: string, role: "member" | "admin"): Promise<void> {
  await env.STORE.run("INSERT INTO organizations (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING", [organizationID, `Org ${organizationID}`, NOW()]);
  await env.STORE.run("INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES (?, ?, ?, ?)", [organizationID, who.id, role, NOW()]);
}

async function callTool(secret: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
}

async function tool(secret: string, name: string, args: Record<string, unknown>): Promise<any> {
  const result = await callTool(secret, name, args);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

async function refusal(secret: string, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await callTool(secret, name, args);
  expect({ name, isError: result.isError }).toEqual({ name, isError: true });
  return result.content[0].text;
}

const rest = (secret: string, method: string, path: string, body?: unknown) =>
  send(new Request(`${APP}${path}`, { method, headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));

const page = (path: string, cookie: string) => send(new Request(`${APP}${path}`, { headers: { cookie } }));
const post = (path: string, cookie: string, fields: [string, string][]) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { cookie, origin: APP }, body: new URLSearchParams(fields) }));

const publish = async (who: Person, title: string, args: Record<string, unknown> = {}): Promise<string> =>
  (await tool(who.key, "publish_artifact", { title, html: `<p>${title}</p>`, visibility: "org", ...args })).id;

/** One scheduled run of the webhook job, at `at`. */
const deliver = (at = new Date()) => runJobs(assertConfig(env), at, [DELIVER_WEBHOOKS]).then((results) => results.webhooks);

const deliveries = async (secret: string, webhookID: string, args: Record<string, unknown> = {}) =>
  (await tool(secret, "list_webhook_deliveries", { webhook_id: webhookID, ...args })).deliveries;

const auditOf = (action: string) =>
  env.STORE.query<{ organization_id: string | null; project_id: string | null; result: string; detail: string }>(
    "SELECT organization_id, project_id, result, detail FROM events WHERE action = ? ORDER BY id",
    [action]
  );

/** The check docs/webhooks.md gives receivers, for TypeScript. */
function verify(secret: string, header: string, body: string, toleranceSeconds = 300): boolean {
  const fields = Object.fromEntries(header.split(",").map((part) => part.split("=", 2)));
  const timestamp = Number(fields.t);
  if (!Number.isInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();
  const given = Buffer.from(fields.v1 ?? "", "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Ana and Ben are staff in the staff organization, which Ana administers; Cy administers organization 42.
let ana: Person;
let ben: Person;
let cy: Person;

beforeEach(async () => {
  ana = await person("ana@string.example", TEAM.id);
  ben = await person("ben@string.example", TEAM.id);
  // Someone outside the team, as someone an admin removed from it is.
  cy = await person("cy@example.com", null);
  await join(ana, TEAM.id, "admin");
  await join(ben, TEAM.id, "member");
});

describe("which addresses are public", () => {
  test("refuses loopback, private, link-local, metadata, shared, reserved and documentation addresses, and IPv6 forms of them", () => {
    const refused = [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.100.100.200",
      "0.0.0.0",
      "192.0.2.10",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
      "64:ff9b::a9fe:a9fe",
      "2002:c0a8:101::1",
      "fd00:ec2::254",
      "fe80::1%eth0",
      "fc00::1",
      "ff02::1",
      "2001:db8::1",
      "2001::1",
      "3fff::1",
      "not an address",
      "1.2.3",
      "1:2:3:4:5:6:7:8:9"
    ];
    expect(refused.filter(isPublicAddress)).toEqual([]);
    const allowed = ["93.184.216.34", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:2800:220:1::248", "[2a00:1450:4001:82b::200e]", "::ffff:93.184.216.34", "64:ff9b::808:808", "2002:0808:0808::1"];
    expect(allowed.filter((address) => !isPublicAddress(address))).toEqual([]);
  });

  test("an endpoint must be https without credentials, at a host that is, or resolves only to, public addresses", async () => {
    dns["internal.example.com"] = ["10.0.0.7"];
    dns["mixed.example.com"] = ["93.184.216.34", "127.0.0.1"];
    dns.localhost = ["127.0.0.1", "::1"];
    const why = (url: string) => endpointRefusal(network, url);
    expect(await why("http://hooks.example.com/a")).toBe("url must be an https address");
    expect(await why("ftp://hooks.example.com/a")).toBe("url must be an https address");
    expect(await why("not a url")).toBe("url must be an https address");
    expect(await why("https://user:pass@hooks.example.com/a")).toBe("url must not hold a user name or password");
    expect(await why("https://hooks.example.com/a#top")).toBe("url must not have a fragment");
    expect(await why(`https://hooks.example.com/${"a".repeat(2000)}`)).toBe("url must be at most 2000 characters");
    for (const url of [
      "https://127.0.0.1/",
      "https://2130706433/",
      "https://[::1]:8443/",
      "https://169.254.169.254/latest/meta-data",
      "https://[::ffff:127.0.0.1]/",
      "https://[fd00:ec2::254]/",
      "https://localhost/",
      "https://internal.example.com/",
      "https://mixed.example.com/",
      "https://nowhere.example.com/"
    ]) {
      expect({ url, refusal: await why(url) }).toEqual({ url, refusal: NOT_PUBLIC });
    }
    expect(await why("https://hooks.example.com:8443/in?team=ops")).toBeNull();
    expect(await why("https://93.184.216.34/in")).toBeNull();
    expect(await why("https://[2606:2800:220:1::248]/in")).toBeNull();
    // A lookup that fails is a host that does not resolve.
    expect(await endpointRefusal({ ...network, resolve: () => Promise.reject(new Error("SERVFAIL")) }, HOOKS)).toBe(NOT_PUBLIC);
  });
});

describe("managing webhooks", () => {
  test("an organization's admin makes, lists, changes and deletes one over MCP and REST, and each change is in its audit log", async () => {
    const { secret, ...made } = await tool(ana.key, "create_webhook", { url: HOOKS });
    expect(secret).toMatch(/^whsec_[\w-]{43}$/);
    expect(made).toMatchObject({ organization_id: TEAM.id, project_id: null, url: HOOKS, event_types: null, active: true, secret_hint: secret.slice(-4) });
    expect(made.created_by).toMatchObject({ id: ana.id, kind: "user" });

    const listed = await tool(ana.key, "list_webhooks", {});
    expect(listed).toEqual({ organization_id: TEAM.id, project_id: null, webhooks: [made] });
    const response = await rest(ana.key, "GET", "/api/v1/webhooks");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(listed);

    const changed = await rest(ana.key, "PATCH", `/api/v1/webhooks/${made.id}`, { event_types: ["comment.created", "artifact.created", "comment.created"], active: false });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ event_types: ["artifact.created", "comment.created"], active: false });
    const rotated = await tool(ana.key, "update_webhook", { webhook_id: made.id, rotate_secret: true, event_types: null });
    expect(rotated.secret).toMatch(/^whsec_/);
    expect(rotated.secret).not.toBe(secret);
    expect(rotated).toMatchObject({ event_types: null, secret_hint: rotated.secret.slice(-4) });
    // A change that changes nothing records nothing.
    expect(await tool(ana.key, "update_webhook", { webhook_id: made.id, url: HOOKS })).not.toHaveProperty("secret");

    const removed = await rest(ana.key, "DELETE", `/api/v1/webhooks/${made.id}`);
    expect(await removed.json()).toEqual({ id: made.id, deleted: true, organization_id: TEAM.id, project_id: null });
    expect((await tool(ana.key, "list_webhooks", {})).webhooks).toEqual([]);
    expect(await refusal(ana.key, "update_webhook", { webhook_id: made.id, active: true })).toBe(NO_SUCH_WEBHOOK);
    expect((await rest(ana.key, "DELETE", `/api/v1/webhooks/${made.id}`)).status).toBe(404);

    const logged = [...(await auditOf("webhook.create")), ...(await auditOf("webhook.update")), ...(await auditOf("webhook.delete"))];
    expect(logged.map((event) => [event.organization_id, event.result])).toEqual(Array(4).fill([TEAM.id, "ok"]));
    expect(logged.map((event) => JSON.parse(event.detail))).toMatchObject([
      { webhook_id: made.id, url_host: "hooks.example.com", event_types: null },
      { webhook_id: made.id, event_types: ["artifact.created", "comment.created"], active: false },
      { webhook_id: made.id, event_types: null, secret_rotated: true },
      { webhook_id: made.id, url_host: "hooks.example.com" }
    ]);
    // The url may hold a token of its own, so the log keeps only its host.
    expect(logged.some((event) => event.detail.includes("/artifacts"))).toBe(false);
  });

  test("refuses whoever is not an admin of its organization or project, as missing when they have no role there", async () => {
    const made = await tool(ana.key, "create_webhook", { url: HOOKS });
    const needs = "Managing the webhooks of this team needs the admin role";
    expect(await refusal(ben.key, "create_webhook", { url: HOOKS })).toStartWith(`${needs}, and you have editor`);
    expect(await refusal(ben.key, "list_webhooks", {})).toStartWith("Seeing the webhooks of this team needs the admin role, and you have editor");
    expect(await refusal(cy.key, "list_webhooks", { organization_id: TEAM.id })).toStartWith("Seeing the webhooks of this team needs the admin role, and you have no role on it");
    for (const [name, args] of [
      ["update_webhook", { webhook_id: made.id, active: false }],
      ["delete_webhook", { webhook_id: made.id }],
      ["list_webhook_deliveries", { webhook_id: made.id }],
      ["replay_webhook_delivery", { webhook_id: made.id, delivery_id: "whd_x" }]
    ] as const) {
      expect({ name, as: "cy", refusal: await refusal(cy.key, name, args) }).toEqual({ name, as: "cy", refusal: NO_SUCH_WEBHOOK });
      expect({ name, as: "ben", refusal: await refusal(ben.key, name, args) }).toMatchObject({ name, as: "ben", refusal: expect.stringContaining("needs the admin role, and you have editor") });
    }
    expect((await rest(cy.key, "GET", `/api/v1/webhooks/${made.id}/deliveries`)).status).toBe(404);
    // Each refusal is recorded, in the organization it was about.
    expect((await auditOf("org.webhooks.denied")).every((event) => event.organization_id === TEAM.id && event.result === "denied")).toBe(true);
    expect(await auditOf("org.list_webhooks.denied")).toHaveLength(5);

    // A project's admin, its maker here, keeps its webhooks; the organization's admin gets a member's view of it.
    const reports = await tool(ben.key, "create_project", { name: "Reports" });
    const hook = await tool(ben.key, "create_webhook", { url: OTHER, project_id: reports.id });
    expect(hook).toMatchObject({ organization_id: TEAM.id, project_id: reports.id });
    expect((await tool(ben.key, "list_webhooks", { project_id: reports.id })).webhooks.map((webhook: { id: string }) => webhook.id)).toEqual([hook.id]);
    expect((await tool(ana.key, "list_webhooks", {})).webhooks.map((webhook: { id: string }) => webhook.id)).toEqual([made.id]);
    expect(await refusal(ana.key, "update_webhook", { webhook_id: hook.id, active: false })).toStartWith("Managing the webhooks of this project needs the admin role, and you have viewer");
    expect(await refusal(cy.key, "list_webhooks", { project_id: reports.id })).toStartWith("No such project, or you cannot see it");
    expect(await refusal(ana.key, "create_webhook", { url: HOOKS, project_id: reports.id, organization_id: TEAM.id })).toBe("Send project_id or organization_id, not both");
    expect(await auditOf("project.webhooks.denied")).toMatchObject([{ project_id: reports.id, result: "denied" }]);
  });

  test("a key's restrictions hold: read-only lists, a tool allowlist refuses the rest, and folders reach only their webhooks", async () => {
    const made = await tool(ana.key, "create_webhook", { url: HOOKS });
    expect((await tool(ana.reader, "list_webhooks", {})).webhooks).toHaveLength(1);
    expect(await tool(ana.reader, "list_webhook_deliveries", { webhook_id: made.id })).toEqual({ webhook_id: made.id, deliveries: [], next_cursor: null });
    for (const name of ["create_webhook", "update_webhook", "delete_webhook", "replay_webhook_delivery"]) {
      expect(await refusal(ana.reader, name, { url: HOOKS, webhook_id: made.id, delivery_id: "whd_x" })).toBe(readOnlyRefused(name));
    }
    const listedTools = async (secret: string): Promise<string[]> => {
      const request = { jsonrpc: "2.0", id: 1, method: "tools/list" };
      const response = await send(new Request(`${APP}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify(request) }));
      const { result } = (await response.json()) as { result: { tools: { name: string }[] } };
      return result.tools.map((listed) => listed.name).filter((name) => name.includes("webhook"));
    };
    expect(await listedTools(ana.reader)).toEqual(["list_webhooks", "list_webhook_deliveries"]);
    expect(await listedTools(ana.key)).toEqual(["list_webhooks", "create_webhook", "update_webhook", "delete_webhook", "list_webhook_deliveries", "replay_webhook_delivery"]);

    const keyOf = async (limits: Partial<KeyLimits>) =>
      (await mintKey(env.STORE, { principalID: ana.id, name: "limited", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null, limits: { ...NO_LIMITS, ...limits } }, NOW())).secret;
    const listing = await keyOf({ tools: ["list_webhooks"] });
    expect((await tool(listing, "list_webhooks", {})).webhooks).toHaveLength(1);
    expect(await refusal(listing, "delete_webhook", { webhook_id: made.id })).toBe(notAllowed("delete_webhook"));
    expect((await rest(listing, "DELETE", `/api/v1/webhooks/${made.id}`)).status).toBe(403);

    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const folders = await keyOf({ projects: [reports.id] });
    expect(await refusal(folders, "list_webhooks", {})).toStartWith("This API key reaches only the projects it is limited to");
    expect(await refusal(folders, "update_webhook", { webhook_id: made.id, active: false })).toBe(NO_SUCH_WEBHOOK);
    expect(await tool(folders, "create_webhook", { url: HOOKS, project_id: reports.id })).toMatchObject({ project_id: reports.id });
  });

  test("checks the url as every send will, and an organization holds at most 25", async () => {
    dns["internal.example.com"] = ["10.0.0.7"];
    expect(await refusal(ana.key, "create_webhook", { url: "http://hooks.example.com/a" })).toBe("url must be an https address");
    expect(await refusal(ana.key, "create_webhook", { url: "https://internal.example.com/a" })).toBe(NOT_PUBLIC);
    expect(await refusal(ana.key, "create_webhook", { url: "https://169.254.169.254/" })).toBe(NOT_PUBLIC);
    expect(await refusal(ana.key, "create_webhook", { url: HOOKS, event_types: [] })).toStartWith("event_types must be a list of artifact.created");
    expect(await refusal(ana.key, "create_webhook", { url: HOOKS, event_types: ["artifact.read"] })).toStartWith("event_types must be one of");
    const made = await tool(ana.key, "create_webhook", { url: HOOKS });
    expect(await refusal(ana.key, "update_webhook", { webhook_id: made.id, url: "https://internal.example.com/a" })).toBe(NOT_PUBLIC);
    // A refused url is the caller's mistake, not a refusal of access, so it records nothing.
    expect(await auditOf("org.webhooks.denied")).toEqual([]);

    for (let count = 1; count < MAX_WEBHOOKS; count++) await tool(ana.key, "create_webhook", { url: `${HOOKS}/${count}` });
    expect(await refusal(ana.key, "create_webhook", { url: HOOKS })).toBe("A team has at most 25 webhooks; delete one first");
    await tool(ana.key, "delete_webhook", { webhook_id: made.id });
    expect(await tool(ana.key, "create_webhook", { url: HOOKS })).toHaveProperty("secret");
  });
});

describe("delivering", () => {
  test("posts each event of the organization to its webhook once, signed, in the feed's shape, and logs it delivered", async () => {
    const { id, secret } = await tool(ana.key, "create_webhook", { url: HOOKS });
    const plan = await publish(ben, "Plan");
    const thread = await tool(ben.key, "create_comment", { artifact_id: plan, body: "Check the totals" });

    expect(await deliver()).toMatchObject({ webhooks: 1, queued: 2, due: 2, delivered: 2, failed: 0, dead: 0 });
    const feed = (await tool(ana.key, "list_events", { scope: "visible", limit: 10 })).events.filter((event: { artifact_id: string }) => event.artifact_id === plan);
    expect(sent.map((request) => JSON.parse(request.body))).toEqual(feed.map((event: { id: number; type: string; at: string }) => ({ id: event.id, type: event.type, at: event.at, data: event })));
    expect(feed.map((event: { type: string; comment_id?: string }) => [event.type, event.comment_id ?? null])).toEqual([
      ["artifact.created", null],
      ["comment.created", thread.id]
    ]);
    const logged = await deliveries(ana.key, id);
    for (const [index, request] of sent.entries()) {
      expect(request.url).toBe(HOOKS);
      expect(request.headers.get("content-type")).toBe("application/json");
      expect(request.headers.get("x-artifacts-event")).toBe(feed[index].type);
      expect(request.headers.get("x-artifacts-delivery")).toBe(logged.find((delivery: { event_id: number }) => delivery.event_id === feed[index].id).id);
      expect(verify(secret, request.headers.get("x-artifacts-signature") ?? "", request.body)).toBe(true);
      expect(verify("whsec_someone-else", request.headers.get("x-artifacts-signature") ?? "", request.body)).toBe(false);
    }
    const byEvent = [...logged].sort((a: { event_id: number }, b: { event_id: number }) => a.event_id - b.event_id);
    expect(byEvent.map((delivery: any) => [delivery.event_type, delivery.status, delivery.attempt, delivery.response_status, delivery.error, delivery.next_attempt_at, delivery.replay_of])).toEqual([
      ["artifact.created", "delivered", 1, 200, null, null, null],
      ["comment.created", "delivered", 1, 200, null, null, null]
    ]);

    // Nothing new is nothing sent, and a run that finds an event already queued queues it once.
    expect(await deliver()).toMatchObject({ webhooks: 0, queued: 0, due: 0 });
    await env.STORE.run("UPDATE webhooks SET cursor = 0");
    expect(await deliver()).toMatchObject({ webhooks: 1, queued: 0, due: 0 });
    expect(sent).toHaveLength(2);
  });

  test("sends only what its creator can see, checked again before each send", async () => {
    const { id } = await tool(ana.key, "create_webhook", { url: HOOKS });
    await publish(ben, "Ben's draft", { visibility: "private" });
    const plan = await publish(ben, "Plan");
    answer = () => new Response("down", { status: 503 });
    const now = new Date();
    expect(await deliver(now)).toMatchObject({ queued: 1, failed: 1 });
    expect(sent.map((request) => JSON.parse(request.body).data.summary)).toEqual(["ben created “Plan”"]);

    // Ben makes it private before the retry: Ana can no longer see it, so it is never sent again.
    await tool(ben.key, "update_artifact_settings", { artifact_id: plan, visibility: "private" });
    answer = () => new Response(null, { status: 204 });
    expect(await deliver(new Date(now.getTime() + MINUTE))).toMatchObject({ due: 1, dead: 1 });
    expect(sent).toHaveLength(1);
    expect((await deliveries(ana.key, id))[0]).toMatchObject({ status: "dead", attempt: 2, error: HIDDEN, response_status: null });
    // Nor is a replay, which is checked the same way.
    const [dead] = await deliveries(ana.key, id);
    await tool(ana.key, "replay_webhook_delivery", { webhook_id: id, delivery_id: dead.id });
    await deliver(new Date(now.getTime() + 2 * MINUTE));
    expect(sent).toHaveLength(1);

    // A creator who is disabled has nothing sent for them.
    await publish(ben, "Plan B");
    await env.STORE.run("UPDATE principals SET disabled_at = ? WHERE id = ?", [NOW(), ana.id]);
    expect(await deliver(new Date(now.getTime() + 3 * MINUTE))).toMatchObject({ webhooks: 1, queued: 0 });
    expect(sent).toHaveLength(1);
  });

  test("retries a failed send after 1, 5, 30, 120 and 600 minutes, then gives it up as dead", async () => {
    const { id } = await tool(ana.key, "create_webhook", { url: HOOKS });
    await publish(ben, "Plan");
    answer = () => new Response("nope", { status: 500 });
    let at = new Date();
    await deliver(at);
    for (const [index, minutes] of RETRY_MINUTES.entries()) {
      const [delivery] = await deliveries(ana.key, id);
      expect(delivery).toMatchObject({ status: "failed", attempt: index + 1, response_status: 500, error: null, next_attempt_at: new Date(at.getTime() + minutes * MINUTE).toISOString() });
      // Not due a moment before.
      expect(await deliver(new Date(at.getTime() + minutes * MINUTE - 1000))).toMatchObject({ due: 0 });
      at = new Date(at.getTime() + minutes * MINUTE);
      await deliver(at);
    }
    expect(sent).toHaveLength(RETRY_MINUTES.length + 1);
    expect((await deliveries(ana.key, id))[0]).toMatchObject({ status: "dead", attempt: 6, response_status: 500, next_attempt_at: null });
    expect(await deliver(new Date(at.getTime() + DAY))).toMatchObject({ due: 0 });
    expect((await deliveries(ana.key, id, { status: "dead" })).length).toBe(1);
    expect(await deliveries(ana.key, id, { status: "delivered" })).toEqual([]);
  });

  test("a redirect, a timeout and a refused connection fail, and a failure holds back only that webhook's other sends", async () => {
    const first = await tool(ana.key, "create_webhook", { url: HOOKS });
    const second = await tool(ana.key, "create_webhook", { url: OTHER });
    await publish(ben, "One");
    await publish(ben, "Two");
    answer = (request) => (request.url === HOOKS ? new Response(null, { status: 302, headers: { location: "https://169.254.169.254/" } }) : new Response(null, { status: 200 }));
    const now = new Date();
    expect(await deliver(now)).toMatchObject({ queued: 4, due: 4, delivered: 2, failed: 1 });
    expect(sent.filter((request) => request.url === HOOKS)).toHaveLength(1);
    expect((await deliveries(ana.key, first.id)).map((delivery: any) => [delivery.status, delivery.attempt, delivery.response_status, delivery.error]).sort()).toEqual([
      ["failed", 1, 302, "redirects are not followed"],
      ["pending", 0, null, null]
    ]);
    expect((await deliveries(ana.key, second.id)).map((delivery: any) => delivery.status)).toEqual(["delivered", "delivered"]);

    answer = () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    };
    await deliver(new Date(now.getTime() + MINUTE));
    expect((await deliveries(ana.key, first.id, { status: "failed" })).map((delivery: any) => delivery.error)).toContain("no answer within 10 seconds");
    answer = () => {
      throw new TypeError("Unable to connect");
    };
    await deliver(new Date(now.getTime() + 7 * MINUTE));
    expect((await deliveries(ana.key, first.id, { status: "failed" })).map((delivery: any) => delivery.error)).toContain("could not connect: Unable to connect");
  });

  test("looks the endpoint up again before sending, and sends nothing to one that now resolves to a private address", async () => {
    const { id } = await tool(ana.key, "create_webhook", { url: HOOKS });
    await publish(ben, "Plan");
    dns["hooks.example.com"] = ["93.184.216.34", "10.0.0.7"];
    expect(await deliver()).toMatchObject({ due: 1, failed: 1 });
    expect(sent).toEqual([]);
    expect((await deliveries(ana.key, id))[0]).toMatchObject({ status: "failed", attempt: 1, error: NOT_PUBLIC });
  });

  test("sends to an address the run's check found, so a name that answers a private one to a later lookup reaches nothing", async () => {
    await tool(ana.key, "create_webhook", { url: HOOKS });
    await publish(ben, "One");
    await publish(ben, "Two");
    let lookups = 0;
    const addresses: string[] = [];
    env = {
      ...env,
      NETWORK: {
        resolve: async () => (lookups++ === 0 ? ["93.184.216.34"] : ["10.0.0.7"]),
        fetch: (url) => Promise.reject(new Error(`sent to ${url} by name`)),
        fetchAt: (url, address, init) => (addresses.push(address), network.fetch(url, init))
      }
    };
    expect(await deliver()).toMatchObject({ due: 2, delivered: 2 });
    expect([lookups, addresses]).toEqual([1, ["93.184.216.34", "93.184.216.34"]]);
  });

  test("a delivery goes on to the endpoint's next address when one fails, as a retry would", async () => {
    await tool(ana.key, "create_webhook", { url: HOOKS });
    await publish(ben, "One");
    dns["hooks.example.com"] = ["93.184.216.34", "93.184.216.35"];
    const addresses: string[] = [];
    env = {
      ...env,
      NETWORK: {
        ...network,
        fetchAt: async (url, address, init) => {
          addresses.push(address);
          if (address === "93.184.216.34") throw new TypeError("connection reset");
          return network.fetch(url, init);
        }
      }
    };
    expect(await deliver()).toMatchObject({ due: 1, delivered: 1 });
    expect(addresses).toEqual(["93.184.216.34", "93.184.216.35"]);
  });

  test("replays a delivered or dead delivery as a new one, and refuses one still being sent", async () => {
    const { id } = await tool(ana.key, "create_webhook", { url: HOOKS });
    await publish(ben, "Plan");
    await deliver();
    const [original] = await deliveries(ana.key, id);
    const replayed = await rest(ana.key, "POST", `/api/v1/webhooks/${id}/deliveries/${original.id}/replay`);
    expect(replayed.status).toBe(201);
    const replay = (await replayed.json()) as any;
    expect(replay).toMatchObject({ webhook_id: id, event_id: original.event_id, event_type: "artifact.created", replay_of: original.id, status: "pending", attempt: 0 });
    await deliver(new Date(Date.now() + 1000));
    expect(sent.map((request) => [JSON.parse(request.body).id, request.headers.get("x-artifacts-delivery")])).toEqual([
      [original.event_id, original.id],
      [original.event_id, replay.id]
    ]);
    expect((await deliveries(ana.key, id)).map((delivery: any) => [delivery.id, delivery.status])).toEqual([
      [replay.id, "delivered"],
      [original.id, "delivered"]
    ]);
    expect(await auditOf("webhook.replay")).toMatchObject([{ organization_id: TEAM.id, result: "ok" }]);

    answer = () => new Response(null, { status: 500 });
    await publish(ben, "Plan B");
    await deliver(new Date(Date.now() + 2000));
    const [failing] = await deliveries(ana.key, id, { status: "failed" });
    expect(await refusal(ana.key, "replay_webhook_delivery", { webhook_id: id, delivery_id: failing.id })).toBe("This delivery is still being sent; replay it once it is delivered or dead");
    expect(await refusal(ana.key, "replay_webhook_delivery", { webhook_id: id, delivery_id: "whd_nothing" })).toBe("No such delivery, or you cannot see it");
  });

  test("paused it sends nothing and skips what happens meanwhile; deleted it stops at once", async () => {
    const { id } = await tool(ana.key, "create_webhook", { url: HOOKS });
    await publish(ben, "Queued");
    answer = () => new Response(null, { status: 500 });
    await deliver();
    await tool(ana.key, "update_webhook", { webhook_id: id, active: false });
    await publish(ben, "While paused");
    answer = () => new Response(null, { status: 200 });
    expect(await deliver(new Date(Date.now() + MINUTE))).toMatchObject({ webhooks: 0, due: 0 });

    await tool(ana.key, "update_webhook", { webhook_id: id, active: true });
    await publish(ben, "After");
    await deliver(new Date(Date.now() + 2 * MINUTE));
    expect(sent.map((request) => JSON.parse(request.body).data.summary)).toEqual(["ben created “Queued”", "ben created “Queued”", "ben created “After”"]);

    answer = () => new Response(null, { status: 500 });
    await publish(ben, "Retried");
    await deliver(new Date(Date.now() + 3 * MINUTE));
    await tool(ana.key, "delete_webhook", { webhook_id: id });
    await publish(ben, "Never sent");
    answer = () => new Response(null, { status: 200 });
    const before = sent.length;
    expect(await deliver(new Date(Date.now() + 10 * MINUTE))).toMatchObject({ webhooks: 0, due: 0 });
    expect(sent.length).toBe(before);
  });

  test("a project's webhook takes what happens in it and the projects inside it, a move out of it too, and only the types it names", async () => {
    const reports = await tool(ben.key, "create_project", { name: "Reports" });
    const weekly = await tool(ben.key, "create_project", { name: "Weekly", parent_id: reports.id });
    const other = await tool(ben.key, "create_project", { name: "Other" });
    const hook = await tool(ben.key, "create_webhook", { url: HOOKS, project_id: reports.id, event_types: ["artifact.created", "artifact.moved"] });
    const inside = await publish(ben, "Inside", { project_id: weekly.id });
    await publish(ben, "Elsewhere", { project_id: other.id });
    await tool(ben.key, "create_comment", { artifact_id: inside, body: "Not a type it takes" });
    await tool(ben.key, "move_artifact", { artifact_id: inside, project_id: other.id });
    await deliver();
    expect(sent.map((request) => [JSON.parse(request.body).type, JSON.parse(request.body).data.summary])).toEqual([
      ["artifact.created", "ben created “Inside”"],
      ["artifact.moved", "ben moved “Inside” to “Other”"]
    ]);
    expect((await deliveries(ben.key, hook.id)).every((delivery: { status: string }) => delivery.status === "delivered")).toBe(true);
  });

  test("sends at most 10 a webhook and 50 a run, so a backlog leaves room for the rest", async () => {
    const hooks: { url: string }[] = [];
    for (let count = 1; count <= 6; count++) hooks.push(await tool(ana.key, "create_webhook", { url: `${HOOKS}/${count}` }));
    const plan = await publish(ben, "Plan");
    for (let count = 0; count < 14; count++) await tool(ben.key, "create_comment", { artifact_id: plan, body: `Comment ${count}` });
    const now = new Date();
    expect(await deliver(now)).toMatchObject({ queued: 90, due: SENDS_PER_RUN, delivered: SENDS_PER_RUN });
    const perWebhook = () => hooks.map((hook) => sent.filter((request) => request.url === hook.url).length).sort((a, b) => a - b);
    // Every webhook gets a share of the first run, and none more than 10.
    expect(perWebhook()).toEqual([8, 8, 8, 8, 9, 9]);
    expect(await deliver(now)).toMatchObject({ delivered: 40 });
    expect(await deliver(now)).toMatchObject({ due: 0 });
    expect(perWebhook()).toEqual([15, 15, 15, 15, 15, 15]);
    expect(new Set(sent.map((request) => `${request.url} ${JSON.parse(request.body).id}`)).size).toBe(90);
  });

  test("older backlogs at failing endpoints leave room for a fresh webhook", async () => {
    const hooks: { id: string; url: string }[] = [];
    for (let count = 1; count <= 6; count++) hooks.push(await tool(ana.key, "create_webhook", { url: `${HOOKS}/${count}` }));
    const plan = await publish(ben, "Plan");
    for (let count = 0; count < 14; count++) await tool(ben.key, "create_comment", { artifact_id: plan, body: `Comment ${count}` });
    answer = () => new Response(null, { status: 500 });
    const now = new Date();
    expect(await deliver(now)).toMatchObject({ queued: 90, due: SENDS_PER_RUN });
    const fresh = await tool(ana.key, "create_webhook", { url: OTHER });
    const event = await publish(ben, "Fresh");
    sent = [];
    answer = (request) => new Response(null, { status: request.url === OTHER ? 200 : 500 });
    expect(await deliver(new Date(now.getTime() + MINUTE))).toMatchObject({ due: SENDS_PER_RUN, delivered: 1, failed: 6 });
    expect(sent.filter((request) => request.url === OTHER).map((request) => JSON.parse(request.body).data.artifact_id)).toEqual([event]);
    expect((await deliveries(ana.key, fresh.id))[0]).toMatchObject({ status: "delivered", attempt: 1 });
    for (const hook of hooks) expect(sent.filter((request) => request.url === hook.url)).toHaveLength(1);
  });

  test("deliveries go 30 days after they were queued", async () => {
    const { id } = await tool(ana.key, "create_webhook", { url: HOOKS });
    await publish(ben, "Plan");
    await publish(ben, "Plan B");
    const now = new Date();
    expect(await deliver(now)).toMatchObject({ queued: 2, delivered: 2 });
    expect(await deliver(new Date(now.getTime() + KEEP_DAYS * DAY - 1000))).toMatchObject({ pruned: 0 });
    expect(await deliver(new Date(now.getTime() + KEEP_DAYS * DAY + 1000))).toMatchObject({ pruned: 2 });
    expect(await deliveries(ana.key, id)).toEqual([]);
  });

  test("whoever points a webhook elsewhere or takes its new secret becomes its creator, and it sends only what they can see", async () => {
    await env.STORE.run("UPDATE organization_members SET role = 'admin' WHERE principal_id = ?", [ben.id]);
    const { id } = await tool(ana.key, "create_webhook", { url: HOOKS });
    const moved = await tool(ben.key, "update_webhook", { webhook_id: id, url: OTHER });
    expect(moved.created_by).toMatchObject({ id: ben.id });
    await publish(ana, "Ana's draft", { visibility: "private" });
    await publish(ana, "Ana's plan");
    await deliver();
    expect(sent.map((request) => [request.url, JSON.parse(request.body).data.summary])).toEqual([[OTHER, "ana created “Ana's plan”"]]);
    expect(JSON.parse((await auditOf("webhook.update"))[0].detail)).toMatchObject({ created_by: ben.id, url_host: "other.example.net" });
    // Changing only what it sends, or pausing it, leaves its creator as it was.
    expect((await tool(ana.key, "update_webhook", { webhook_id: id, event_types: ["comment.created"] })).created_by).toMatchObject({ id: ben.id });
    expect((await tool(ana.key, "update_webhook", { webhook_id: id, rotate_secret: true })).created_by).toMatchObject({ id: ana.id });
  });

  test("a webhook whose project was deleted is gone, and leaves room under the cap", async () => {
    const empty = await tool(ana.key, "create_project", { name: "Empty" });
    const hook = await tool(ana.key, "create_webhook", { url: HOOKS, project_id: empty.id });
    for (let count = 1; count < MAX_WEBHOOKS; count++) await tool(ana.key, "create_webhook", { url: `${HOOKS}/${count}` });
    await tool(ana.key, "delete_project", { project_id: empty.id });
    expect(await refusal(ana.key, "delete_webhook", { webhook_id: hook.id })).toBe(NO_SUCH_WEBHOOK);
    expect(await tool(ana.key, "create_webhook", { url: OTHER })).toHaveProperty("secret");
  });

  test("runs from the Worker's scheduled handler", async () => {
    await tool(ana.key, "create_webhook", { url: HOOKS });
    await publish(ben, "Plan");
    await worker.scheduled({ scheduledTime: Date.now() }, env);
    expect(sent).toHaveLength(1);
  });
});

describe("the pages", () => {
  const EVENT_TYPES_ALL = EVENT_TYPES.map((type): [string, string] => ["event_type", type]);
  const ids = (html: string) => [...html.matchAll(/href="\/webhooks\/(whk_[\w-]+)"/g)].map((match) => match[1]);

  test("a team admin adds a webhook on /admin/webhooks, sees its secret once, and manages it and its deliveries", async () => {
    expect(await (await page("/admin/audit", ana.cookie)).text()).toContain('href="/admin/webhooks"');
    const types = ["artifact.created", "comment.created"].map((type): [string, string] => ["event_type", type]);
    const created = await post("/admin/webhooks", ana.cookie, [["url", HOOKS], ...types]);
    expect(created.status).toBe(200);
    const html = await created.text();
    const secret = html.match(/value="(whsec_[\w-]+)"/)?.[1] ?? "";
    expect(secret).toMatch(/^whsec_/);
    const [id] = (await tool(ana.key, "list_webhooks", {})).webhooks.map((webhook: { id: string }) => webhook.id);
    expect(ids(await (await page("/admin/webhooks", ana.cookie)).text())).toEqual([id, id]);

    const view = await (await page(`/webhooks/${id}`, ana.cookie)).text();
    expect(view).toContain("hooks.example.com");
    expect(view).toContain(`secret …${secret.slice(-4)}`);
    expect(view).not.toContain(secret);
    expect(view).toContain("2 event types");

    await publish(ben, "Plan");
    await deliver();
    const logged = await (await page(`/webhooks/${id}`, ana.cookie)).text();
    expect(logged).toContain("artifact.created");
    expect(logged).toContain('class="status status-added">Delivered');
    const [delivery] = await deliveries(ana.key, id);
    expect((await post(`/webhooks/${id}/deliveries/${delivery.id}/replay`, ana.cookie, [])).status).toBe(303);
    expect(await deliveries(ana.key, id)).toHaveLength(2);

    expect((await post(`/webhooks/${id}/active`, ana.cookie, [["active", "false"]])).status).toBe(303);
    expect(await (await page(`/webhooks/${id}`, ana.cookie)).text()).toContain("Paused");
    expect((await post(`/webhooks/${id}`, ana.cookie, [["url", OTHER], ...EVENT_TYPES_ALL])).status).toBe(303);
    expect((await tool(ana.key, "list_webhooks", {})).webhooks[0]).toMatchObject({ url: OTHER, event_types: null, active: false });
    const rotated = await (await post(`/webhooks/${id}/rotate`, ana.cookie, [])).text();
    expect(rotated.match(/value="(whsec_[\w-]+)"/)?.[1]).not.toBe(secret);
    const deleted = await post(`/webhooks/${id}/delete`, ana.cookie, []);
    expect(deleted.headers.get("location")).toBe("/admin/webhooks");
    expect(ids(await (await page("/admin/webhooks", ana.cookie)).text())).toEqual([]);
  });

  test("a folder's admin finds its webhooks on the folder, and nobody else gets them", async () => {
    const reports = await tool(ben.key, "create_project", { name: "Reports" });
    expect(await (await page(`/?project=${reports.id}`, ben.cookie)).text()).toContain(`href="/projects/${reports.id}/webhooks"`);
    expect(await (await page(`/?project=${reports.id}`, ana.cookie)).text()).not.toContain(`/projects/${reports.id}/webhooks`);
    const created = await post(`/projects/${reports.id}/webhooks`, ben.cookie, [["url", HOOKS], ...EVENT_TYPES_ALL]);
    expect(created.status).toBe(200);
    const [hook] = (await tool(ben.key, "list_webhooks", { project_id: reports.id })).webhooks;
    expect(hook).toMatchObject({ project_id: reports.id, event_types: null });
    expect((await page(`/projects/${reports.id}/webhooks`, ana.cookie)).status).toBe(403);
    expect((await page(`/webhooks/${hook.id}`, cy.cookie)).status).toBe(404);
    expect((await post(`/webhooks/${hook.id}/delete`, cy.cookie, [])).status).toBe(404);
    expect((await post(`/projects/${reports.id}/webhooks`, ben.cookie, [["url", "http://hooks.example.com/"], ...EVENT_TYPES_ALL])).status).toBe(400);
    expect((await post(`/projects/${reports.id}/webhooks`, ben.cookie, [["url", HOOKS]])).status).toBe(400);
    expect((await post(`/webhooks/${hook.id}/delete`, ben.cookie, [])).headers.get("location")).toBe(`/projects/${reports.id}/webhooks`);
  });
});

describe("a database a person has not migrated to 0016 yet", () => {
  test("answers not enabled yet to every webhook tool and page, offers no link to them, and the job skips; once migrated it all works", async () => {
    env = buildEnv({ NETWORK: network }, "0016_webhooks.sql");
    ana = await person("ana@string.example", TEAM.id);
    await join(ana, TEAM.id, "admin");
    for (const [name, args] of [
      ["list_webhooks", {}],
      ["create_webhook", { url: HOOKS }],
      ["update_webhook", { webhook_id: "whk_x", active: false }],
      ["delete_webhook", { webhook_id: "whk_x" }],
      ["list_webhook_deliveries", { webhook_id: "whk_x" }],
      ["replay_webhook_delivery", { webhook_id: "whk_x", delivery_id: "whd_x" }]
    ] as const) {
      expect({ name, refusal: await refusal(ana.key, name, args) }).toEqual({ name, refusal: WEBHOOKS_NOT_ENABLED });
    }
    expect((await rest(ana.key, "GET", "/api/v1/webhooks")).status).toBe(503);
    expect((await page("/admin/webhooks", ana.cookie)).status).toBe(503);
    expect((await page("/webhooks/whk_x", ana.cookie)).status).toBe(503);
    expect(await (await page("/admin/audit", ana.cookie)).text()).not.toContain("/admin/webhooks");
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    expect(await (await page(`/?project=${reports.id}`, ana.cookie)).text()).not.toContain("/webhooks");
    expect(await deliver()).toEqual({ skipped: "migration 0016_webhooks.sql is not applied" });

    await applyMigrationTo(env.STORE, "0016_webhooks.sql");
    await tool(ana.key, "create_webhook", { url: HOOKS });
    await publish(ana, "Plan");
    expect(await deliver()).toMatchObject({ queued: 1, delivered: 1 });
    expect(JSON.parse(sent[0].body).data.summary).toBe("ana created “Plan”");
  });
});
