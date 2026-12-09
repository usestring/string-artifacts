import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig } from "./config";
import { base64URLEncode } from "./crypto_helpers";
import { eventCursor } from "./cursor";
import { createService, createSession, mintAgentKey, mintKey, recordSignIn } from "./identity";
import { runJobs } from "./jobs";
import { migrationNames } from "./migrate";
import { PURGE_TRASH } from "./purge";
import type { KeyLimits } from "./restrictions";
import { APP, applyMigrationTo, buildEnv, FakeContext, notAllowed, readOnlyRefused } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const NO_SUCH_ARTIFACT = "No such artifact, or you cannot see it";
const NO_SUCH_PROJECT = "No such project, or you cannot see it";
const NOT_ENABLED = "Subscriptions are not enabled yet";
/** A cursor at the start of the log, so a test reads every event since. */
const START = eventCursor(0);
const NO_LIMITS: KeyLimits = { tools: null, max_visibility: null, projects: null };
const FEED_TOOLS = ["subscribe_resource", "unsubscribe_resource", "list_subscriptions", "list_events"];

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };
type Event = { id: number; at: string; type: string; actor: { kind: string; name: string; external: boolean }; artifact_id: string | null; project_id: string | null; version?: number; comment_id?: string; summary: string };

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null, scope: "read" | "write" = "write"): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, email, cookie, key: secret };
}

/** Another key acting as `holder`, limited as the key forms make one. */
async function keyFor(holder: Person, scope: "read" | "write", limits: Partial<KeyLimits> = {}): Promise<string> {
  const key = { principalID: holder.id, name: "limited", scope, canActAs: false, createdBy: holder.id, expiresAt: null, limits: { ...NO_LIMITS, ...limits } };
  return (await mintKey(env.STORE, key, NOW())).secret;
}

async function rpc(secret: string, method: string, params: Record<string, unknown>, headers: Record<string, string> = {}): Promise<any> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: unknown }).result;
}

const callTool = (secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<ToolResult> =>
  rpc(secret, "tools/call", { name, arguments: args }, headers);

const listed = async (secret: string): Promise<string[]> => (await rpc(secret, "tools/list", {})).tools.map((listedTool: { name: string }) => listedTool.name);

/** A tool call that has to succeed. */
async function tool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<any> {
  const result = await callTool(secret, name, args, headers);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

/** A tool call that has to fail, returning why. */
async function refusal(secret: string, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await callTool(secret, name, args);
  expect({ name, isError: result.isError }).toEqual({ name, isError: true });
  return result.content[0].text;
}

function rest(secret: string, method: string, path: string, body?: unknown) {
  return send(
    new Request(`${APP}${path}`, {
      method,
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  );
}

async function restError(response: Response): Promise<{ status: number; message: string }> {
  return { status: response.status, message: ((await response.json()) as { error: { message: string } }).error.message };
}

const page = async (path: string, cookie: string) => (await send(new Request(`${APP}${path}`, { headers: { cookie } }))).text();
const post = (path: string, cookie: string, fields: Record<string, string>) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { cookie, origin: APP }, body: new URLSearchParams(fields) }));

async function agentOf(sponsor: Person, name: string): Promise<{ id: string; key: string }> {
  const agent = await tool(sponsor.key, "create_agent", { name, agent_type: "claude" });
  const minted = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "write", canActAs: false, createdBy: sponsor.id, expiresAt: null }, NOW());
  if (!minted) throw new Error("no key minted");
  return { id: agent.id, key: minted.secret };
}

const share = (secret: string, type: string, id: string, principal: Record<string, string>, role: string) =>
  tool(secret, "share_resource", { resource_type: type, resource_id: id, principal, role });
const subscribe = (secret: string, type: string, id: string) => tool(secret, "subscribe_resource", { resource_type: type, resource_id: id });
const unsubscribe = (secret: string, type: string, id: string) => tool(secret, "unsubscribe_resource", { resource_type: type, resource_id: id });
const publish = async (secret: string, title: string, args: Record<string, unknown> = {}): Promise<string> =>
  (await tool(secret, "publish_artifact", { title, html: `<p>${title}</p>`, visibility: "org", ...args })).id;

/** Every event from `since` on, following has_more to the end. */
async function drain(secret: string, since = START, args: Record<string, unknown> = {}): Promise<{ events: Event[]; cursor: string }> {
  const events: Event[] = [];
  let cursor = since;
  for (;;) {
    const listing = await tool(secret, "list_events", { ...args, since: cursor });
    events.push(...listing.events);
    cursor = listing.next_cursor;
    if (!listing.has_more) return { events, cursor };
  }
}

const types = (events: Event[]) => events.map((event) => event.type);
const summaries = (events: Event[]) => events.map((event) => event.summary);
const subscribed = async (secret: string) =>
  (await tool(secret, "list_subscriptions", {})).subscriptions.map((item: { resource_type: string; name: string }) => [item.resource_type, item.name]);

describe("handing work from one agent to another", () => {
  test("one agent publishes and is subscribed, another follows the project, and each picks up the other's work from its cursor", async () => {
    const ana = await person("ana@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const writer = await agentOf(ana, "Writer");
    const reviewer = await agentOf(ana, "Reviewer");
    await share(ana.key, "project", reports.id, { principal_id: writer.id }, "editor");
    await share(ana.key, "project", reports.id, { principal_id: reviewer.id }, "commenter");

    const plan = await publish(writer.key, "Plan", { project_id: reports.id });
    expect(await subscribed(writer.key)).toEqual([["artifact", "Plan"]]);
    await subscribe(reviewer.key, "project", reports.id);
    // Without a cursor each gets the latest events: the reviewer sees its own grant, never the writer's.
    const reviewing = await tool(reviewer.key, "list_events", {});
    expect(summaries(reviewing.events)).toEqual(["ana shared the project “Reports” with Reviewer as commenter", "Writer created “Plan”"]);
    expect(reviewing.has_more).toBe(false);
    const writing = await tool(writer.key, "list_events", {});
    expect(summaries(writing.events)).toEqual(["Writer created “Plan”"]);

    await tool(writer.key, "publish_artifact", { artifact_id: plan, html: "<p>2</p>", expected_version: 1 });
    const published = await tool(reviewer.key, "list_events", { since: reviewing.next_cursor });
    expect(published.events.map((event: Event) => [event.type, event.artifact_id, event.project_id, event.version, event.actor])).toEqual([
      // An agent is never a member of an organization, so without a role on it, it acts from outside it, as comments say.
      ["artifact.published", plan, reports.id, 2, { kind: "agent", name: "Writer", external: true }]
    ]);
    const thread = await tool(reviewer.key, "create_comment", { artifact_id: plan, body: "Add the Q3 numbers" });

    const feedback = await tool(writer.key, "list_events", { since: writing.next_cursor });
    expect(feedback.events.map((event: Event) => [event.type, event.comment_id ?? null, event.summary])).toEqual([
      ["artifact.published", null, "Writer published v2 of “Plan”"],
      ["comment.created", thread.id, "Reviewer commented on “Plan”"]
    ]);
    await tool(writer.key, "reply_to_comment", { comment_id: thread.id, body: "Added" });
    await tool(writer.key, "resolve_comment", { comment_id: thread.id });

    const answered = await tool(reviewer.key, "list_events", { since: published.next_cursor });
    expect(types(answered.events)).toEqual(["comment.created", "comment.replied", "comment.resolved"]);
    expect(answered.events.slice(1).every((event: Event) => event.actor.name === "Writer")).toBe(true);
    // Nothing new is nothing new, and the cursor stays where it was.
    const quiet = await tool(reviewer.key, "list_events", { since: answered.next_cursor });
    expect([quiet.events, quiet.has_more, quiet.next_cursor, quiet.scope]).toEqual([[], false, answered.next_cursor, "subscribed"]);
  });
});

describe("events", () => {
  test("each type, in the order it happened, with a summary; reopening, deleting comments, stars and reads are not events", async () => {
    const ana = await person("ana@string.example", null);
    await person("ben@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const archive = await tool(ana.key, "create_project", { name: "Archive" });
    const plan = await publish(ana.key, "Plan", { project_id: reports.id });
    await tool(ana.key, "publish_artifact", { artifact_id: plan, html: "<p>2</p>" });
    await tool(ana.key, "restore_version", { artifact_id: plan, version: 1 });
    await tool(ana.key, "update_artifact_settings", { artifact_id: plan, title: "Plan B", visibility: "public" });
    const link = (await tool(ana.key, "list_share_links", { artifact_id: plan })).links[0];
    await tool(ana.key, "revoke_share_link", { link_id: link.id, reissue: true });
    await tool(ana.key, "move_artifact", { artifact_id: plan, project_id: archive.id });
    await share(ana.key, "artifact", plan, { email: "ben@string.example" }, "editor");
    await tool(ana.key, "unshare_resource", { resource_type: "artifact", resource_id: plan, principal: { email: "ben@string.example" } });
    const thread = await tool(ana.key, "create_comment", { artifact_id: plan, body: "Check the totals" });
    const reply = await tool(ana.key, "reply_to_comment", { comment_id: thread.id, body: "Checked" });
    await tool(ana.key, "resolve_comment", { comment_id: thread.id });
    await tool(ana.key, "resolve_comment", { comment_id: thread.id, resolved: false });
    // A reopen recorded as comment.resolve, as before comment.reopen existed, stays out too.
    await env.STORE.run("UPDATE events SET action = 'comment.resolve' WHERE action = 'comment.reopen'");
    await tool(ana.key, "delete_comment", { comment_id: thread.id });
    await tool(ana.key, "favorite_resource", { resource_type: "artifact", resource_id: plan });
    await tool(ana.key, "read_artifact", { artifact_id: plan });
    await tool(ana.key, "delete_artifact", { artifact_id: plan });
    await tool(ana.key, "restore_artifact", { artifact_id: plan });
    await tool(ana.key, "purge_artifact", { artifact_id: plan });
    await runJobs(assertConfig(env), new Date(Date.now() + 60_000), [PURGE_TRASH]);

    const { events } = await drain(ana.key);
    expect(events.map((event) => [event.type, event.summary])).toEqual([
      ["artifact.created", "ana created “Plan B”"],
      ["artifact.published", "ana published v2 of “Plan B”"],
      ["artifact.published", "ana restored v1 of “Plan B” as v3"],
      ["artifact.settings", "ana changed the title and visibility of “Plan B”"],
      ["link.created", "ana made a share link for “Plan B”"],
      ["link.revoked", "ana revoked a share link of “Plan B” and made a new one"],
      ["link.created", "ana made a share link for “Plan B”"],
      ["artifact.moved", "ana moved “Plan B” to “Archive”"],
      ["grant.created", "ana shared “Plan B” with ben as editor"],
      ["grant.revoked", "ana stopped sharing “Plan B” with ben"],
      ["comment.created", "ana commented on “Plan B”"],
      ["comment.replied", "ana replied to a comment on “Plan B”"],
      ["comment.resolved", "ana resolved a comment on “Plan B”"],
      ["artifact.deleted", "ana deleted “Plan B”"],
      ["artifact.restored", "ana restored “Plan B” from the trash"],
      ["artifact.deleted", "ana deleted “Plan B” for good"],
      ["artifact.purged", "“Plan B” was purged from the trash"]
    ]);
    expect(events.map((event) => event.version ?? null).slice(0, 3)).toEqual([1, 2, 3]);
    expect(events.filter((event) => event.comment_id).map((event) => [event.type, event.comment_id, event.version ?? null])).toEqual([
      ["comment.created", thread.id, 3],
      ["comment.replied", reply.replies[0].id, null],
      ["comment.resolved", thread.id, null]
    ]);
    // Each says the project it happened in; the move, the one it went to.
    expect(events.map((event) => event.project_id)).toEqual([...Array(7).fill(reports.id), ...Array(10).fill(archive.id)]);
    expect(events.at(-1)?.actor).toEqual({ kind: "service", name: "system", external: false });
    expect(new Set(events.map((event) => event.actor.external))).toEqual(new Set([false]));
    expect(new Set(events.map((event) => event.artifact_id))).toEqual(new Set([plan]));
    expect(events.map((event) => event.id)).toEqual([...events.map((event) => event.id)].sort((a, b) => a - b));
  });

  test("types narrows to the types named, and resource to one artifact, or one project and those inside it", async () => {
    const ana = await person("ana@string.example", null);
    const clients = await tool(ana.key, "create_project", { name: "Clients" });
    const acme = await tool(ana.key, "create_project", { name: "Acme", parent_id: clients.id });
    const brief = await publish(ana.key, "Brief", { project_id: acme.id });
    const memo = await publish(ana.key, "Memo", { project_id: clients.id });
    const elsewhere = await publish(ana.key, "Elsewhere");
    for (const id of [brief, memo, elsewhere]) await tool(ana.key, "create_comment", { artifact_id: id, body: "Note" });

    const scoped = { scope: "visible" };
    expect(summaries((await drain(ana.key, START, { ...scoped, types: ["comment.created"] })).events)).toEqual([
      "ana commented on “Brief”",
      "ana commented on “Memo”",
      "ana commented on “Elsewhere”"
    ]);
    expect(summaries((await drain(ana.key, START, { ...scoped, resource_type: "artifact", resource_id: memo })).events)).toEqual(["ana created “Memo”", "ana commented on “Memo”"]);
    expect(summaries((await drain(ana.key, START, { ...scoped, resource_type: "project", resource_id: clients.id, types: ["artifact.created"] })).events)).toEqual([
      "ana created “Brief”",
      "ana created “Memo”"
    ]);
    expect(summaries((await drain(ana.key, START, { ...scoped, resource_type: "project", resource_id: acme.id })).events)).toEqual(["ana created “Brief”", "ana commented on “Brief”"]);
    // Narrowing a subscribed scope keeps to what is subscribed.
    expect(summaries((await drain(ana.key, START, { resource_type: "project", resource_id: clients.id, types: ["artifact.created"] })).events)).toEqual([
      "ana created “Brief”",
      "ana created “Memo”"
    ]);
    await unsubscribe(ana.key, "artifact", memo);
    expect(summaries((await drain(ana.key, START, { resource_type: "project", resource_id: clients.id, types: ["artifact.created"] })).events)).toEqual(["ana created “Brief”"]);
  });

  test("reads on past events the caller may not see until it has limit of them", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    await publish(ana.key, "Shared plan");
    for (let index = 0; index < 12; index++) await publish(ana.key, `Draft ${index}`, { visibility: "private" });
    const latest = await tool(ben.key, "list_events", { scope: "visible", limit: 2 });
    expect([summaries(latest.events), latest.has_more]).toEqual([["ana created “Shared plan”"], false]);
    const all = await tool(ben.key, "list_events", { scope: "visible", since: START, limit: 2 });
    expect([summaries(all.events), all.has_more]).toEqual([["ana created “Shared plan”"], false]);
  });

  test("without since, the latest events, oldest first, with a cursor at the end of the log", async () => {
    const ana = await person("ana@string.example", null);
    for (const title of ["One", "Two", "Three", "Four"]) await publish(ana.key, title);
    const latest = await tool(ana.key, "list_events", { limit: 2 });
    expect([summaries(latest.events), latest.has_more]).toEqual([["ana created “Three”", "ana created “Four”"], false]);
    expect((await tool(ana.key, "list_events", { since: latest.next_cursor })).events).toEqual([]);
    await publish(ana.key, "Five");
    expect(summaries((await tool(ana.key, "list_events", { since: latest.next_cursor })).events)).toEqual(["ana created “Five”"]);
  });
});

describe("the cursor", () => {
  test("never repeats or skips an event when publishes and reads interleave, a page of one at a time", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const board = await publish(ana.key, "Board");
    await share(ana.key, "artifact", board, { email: ben.email }, "editor");
    await subscribe(ben.key, "artifact", board);
    let cursor = (await tool(ben.key, "list_events", { limit: 1 })).next_cursor;
    const seen: number[] = [];
    for (let round = 0; round < 8; round++) {
      await tool([ana, ben][round % 2].key, "publish_artifact", { artifact_id: board, html: `<p>${round}</p>` });
      if (round % 3 === 2) await tool(ana.key, "publish_artifact", { title: `Unrelated ${round}`, html: "x" });
      const listing = await tool(ben.key, "list_events", { since: cursor, limit: 1 });
      seen.push(...listing.events.map((event: Event) => event.id));
      cursor = listing.next_cursor;
    }
    seen.push(...(await drain(ben.key, cursor)).events.map((event) => event.id));
    const published = await env.STORE.query<{ id: number }>("SELECT id FROM events WHERE artifact_id = ? AND action = 'artifact.publish' ORDER BY id", [board]);
    expect(seen).toEqual(published.map((row) => Number(row.id)));
  });

  test("never repeats or skips an event while publishes run alongside the reader", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const desk = await tool(ana.key, "create_project", { name: "Desk" });
    await share(ana.key, "project", desk.id, { email: ben.email }, "editor");
    await subscribe(ben.key, "project", desk.id);
    let cursor = (await tool(ben.key, "list_events", { limit: 1 })).next_cursor;
    const seen: number[] = [];
    let writing = true;
    const reader = (async () => {
      while (writing) {
        const listing = await tool(ben.key, "list_events", { since: cursor, limit: 2 });
        seen.push(...listing.events.map((event: Event) => event.id));
        cursor = listing.next_cursor;
      }
    })();
    await Promise.all(
      Array.from({ length: 16 }, (_, index) => publish([ana, ben][index % 2].key, `Page ${index}`, { project_id: desk.id }))
    );
    writing = false;
    await reader;
    seen.push(...(await drain(ben.key, cursor)).events.map((event) => event.id));
    const created = await env.STORE.query<{ id: number }>("SELECT id FROM events WHERE project_id = ? AND action = 'artifact.create' ORDER BY id", [desk.id]);
    expect(created).toHaveLength(16);
    expect(seen).toEqual(created.map((row) => Number(row.id)));
  });

  test("reads at most 10,000 events of the log a call, so one far behind catches up a stretch at a time", async () => {
    const ana = await person("ana@string.example", null);
    const plan = await publish(ana.key, "Plan");
    const behind = (await tool(ana.key, "list_events", { limit: 1 })).next_cursor;
    await env.STORE.run(
      `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10050)
       INSERT INTO events (at, actor_id, action, artifact_id, detail) SELECT ?, 'svc_system', 'artifact.read', ?, '{}' FROM n`,
      [NOW(), plan]
    );
    await tool(ana.key, "publish_artifact", { artifact_id: plan, html: "<p>2</p>" });
    const first = await tool(ana.key, "list_events", { since: behind });
    expect([first.events, first.has_more]).toEqual([[], true]);
    const second = await tool(ana.key, "list_events", { since: first.next_cursor });
    expect([summaries(second.events), second.has_more]).toEqual([["ana published v2 of “Plan”"], false]);
  });

  test("a page of limit events says has_more, and the next page starts after its last event", async () => {
    const ana = await person("ana@string.example", null);
    for (let index = 0; index < 5; index++) await publish(ana.key, `Page ${index}`);
    const first = await tool(ana.key, "list_events", { since: START, limit: 2 });
    expect([summaries(first.events), first.has_more]).toEqual([["ana created “Page 0”", "ana created “Page 1”"], true]);
    const rest = await drain(ana.key, first.next_cursor, { limit: 2 });
    expect(summaries(rest.events)).toEqual(["ana created “Page 2”", "ana created “Page 3”", "ana created “Page 4”"]);
  });
});

describe("what the caller may see", () => {
  test("an event on what the caller can no longer open is left out, earlier ones too, and is back with access", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const plan = await publish(ana.key, "Plan");
    await subscribe(ben.key, "artifact", plan);
    await tool(ana.key, "publish_artifact", { artifact_id: plan, html: "<p>2</p>" });
    expect(types((await drain(ben.key)).events)).toEqual(["artifact.created", "artifact.published"]);

    await tool(ana.key, "update_artifact_settings", { artifact_id: plan, visibility: "private" });
    await tool(ana.key, "publish_artifact", { artifact_id: plan, html: "<p>3</p>" });
    expect((await drain(ben.key)).events).toEqual([]);
    expect((await tool(ben.key, "list_events", {})).events).toEqual([]);
    expect(await subscribed(ben.key)).toEqual([]);

    await share(ana.key, "artifact", plan, { email: ben.email }, "viewer");
    expect(types((await drain(ben.key)).events)).toEqual(["artifact.created", "artifact.published", "artifact.settings", "artifact.published", "grant.created"]);
    expect(await subscribed(ben.key)).toEqual([["artifact", "Plan"]]);
    await tool(ana.key, "unshare_resource", { resource_type: "artifact", resource_id: plan, principal: { email: ben.email } });
    expect((await drain(ben.key)).events).toEqual([]);
    // What he can no longer open he can still stop following.
    expect(await unsubscribe(ben.key, "artifact", plan)).toEqual({ resource_type: "artifact", resource_id: plan, subscribed: false });
    await share(ana.key, "artifact", plan, { email: ben.email }, "viewer");
    expect((await drain(ben.key)).events).toEqual([]);
  });

  test("a subscribed project gives only the pages in it the subscriber can open", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const clients = await tool(ana.key, "create_project", { name: "Clients" });
    const brief = await publish(ana.key, "Brief", { project_id: clients.id });
    const notes = await publish(ana.key, "Notes", { project_id: clients.id, visibility: "private" });
    await subscribe(ben.key, "project", clients.id);
    for (const id of [brief, notes]) await tool(ana.key, "create_comment", { artifact_id: id, body: "Note" });
    expect(summaries((await drain(ben.key)).events)).toEqual(["ana created “Brief”", "ana commented on “Brief”"]);
    expect(summaries((await drain(ana.key)).events)).toEqual(["ana created “Brief”", "ana created “Notes”", "ana commented on “Brief”", "ana commented on “Notes”"]);
    // Moving a page out of the project reaches whoever follows the project, and so does a narrower read of it.
    const archive = await tool(ana.key, "create_project", { name: "Archive" });
    await tool(ana.key, "move_artifact", { artifact_id: brief, project_id: archive.id });
    const moved = (await drain(ben.key, START, { types: ["artifact.moved"] })).events;
    expect(moved.map((event) => [event.summary, event.project_id])).toEqual([["ana moved “Brief” to “Archive”", archive.id]]);
    expect(types((await drain(ben.key, START, { scope: "visible", resource_type: "project", resource_id: clients.id, types: ["artifact.moved"] })).events)).toEqual(["artifact.moved"]);
  });

  test("an internal thread reaches only members of the artifact's organization", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const cara = await person("cara@example.com", null);
    const launch = await publish(ana.key, "Launch");
    await share(ana.key, "artifact", launch, { email: cara.email }, "commenter");
    await subscribe(ben.key, "artifact", launch);
    await subscribe(cara.key, "artifact", launch);
    const internal = await tool(ana.key, "create_comment", { artifact_id: launch, body: "Price is not final", internal: true });
    await tool(ben.key, "reply_to_comment", { comment_id: internal.id, body: "Agreed" });
    await tool(ana.key, "resolve_comment", { comment_id: internal.id });
    const open = await tool(cara.key, "create_comment", { artifact_id: launch, body: "Looks good" });

    const cursor = START;
    expect(types((await drain(ben.key, cursor, { types: ["comment.created", "comment.replied", "comment.resolved"] })).events)).toEqual([
      "comment.created",
      "comment.replied",
      "comment.resolved",
      "comment.created"
    ]);
    const outside = (await drain(cara.key, cursor, { types: ["comment.created", "comment.replied", "comment.resolved"] })).events;
    expect(outside.map((event) => [event.comment_id, event.actor])).toEqual([[open.id, { kind: "user", name: "cara", external: true }]]);
  });

  test("a grant event reaches whom it names, who made it, and the admins of what it is on", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const dee = await person("dee@string.example", null);
    const plan = await publish(ana.key, "Plan");
    for (const who of [ben, dee]) await subscribe(who.key, "artifact", plan);
    await share(ana.key, "artifact", plan, { email: dee.email }, "editor");
    const granted = ["artifact.created", "grant.created"];
    expect(types((await drain(ana.key)).events)).toEqual(granted);
    expect(types((await drain(dee.key)).events)).toEqual(granted);
    expect(types((await drain(ben.key)).events)).toEqual(["artifact.created"]);
    await share(ana.key, "artifact", plan, { email: ben.email }, "admin");
    expect(types((await drain(ben.key)).events)).toEqual(["artifact.created", "grant.created", "grant.created"]);
  });

  test("visible covers what the caller can open in its organization or was shared, and never a public page it only has the link to", async () => {
    const ana = await person("ana@string.example", null);
    const cara = await person("cara@example.com", null);
    const open = await publish(ana.key, "Open", { visibility: "public" });
    const sharedPage = await publish(ana.key, "Shared");
    await share(ana.key, "artifact", sharedPage, { email: cara.email }, "viewer");
    await publish(ana.key, "Internal");

    expect(summaries((await drain(cara.key, START, { scope: "visible" })).events)).toEqual(["ana created “Shared”", "ana shared “Shared” with cara as viewer"]);
    expect(summaries((await drain(ana.key, START, { scope: "visible", types: ["artifact.created"] })).events)).toEqual(["ana created “Open”", "ana created “Shared”", "ana created “Internal”"]);
    // Subscribing follows a public page from its link, and its project stays the organization's own business.
    await subscribe(cara.key, "artifact", open);
    const followed = (await drain(cara.key, START, { types: ["artifact.created"] })).events;
    expect(followed.map((event) => [event.summary, event.project_id])).toEqual([["ana created “Open”", null]]);
    expect(await refusal(cara.key, "list_events", { resource_type: "project", resource_id: "prj_default_team" })).toBe(NO_SUCH_PROJECT);
  });

  test("an agent reads only what its grants reach, and loses it with them", async () => {
    const ana = await person("ana@string.example", null);
    const desk = await tool(ana.key, "create_project", { name: "Desk" });
    const agent = await agentOf(ana, "Helper");
    await share(ana.key, "project", desk.id, { principal_id: agent.id }, "viewer");
    await publish(ana.key, "Inside", { project_id: desk.id });
    await publish(ana.key, "Outside");
    expect(summaries((await drain(agent.key, START, { scope: "visible", types: ["artifact.created"] })).events)).toEqual(["ana created “Inside”"]);
    await subscribe(agent.key, "project", desk.id);
    expect(summaries((await drain(agent.key)).events)).toEqual(["ana shared the project “Desk” with Helper as viewer", "ana created “Inside”"]);
    await tool(ana.key, "unshare_resource", { resource_type: "project", resource_id: desk.id, principal: { principal_id: agent.id } });
    expect((await drain(agent.key)).events).toEqual([]);
  });

  test("the payload carries none of the audit log's fields", async () => {
    const ana = await person("ana@string.example", null);
    const from = { "user-agent": "feed-test-agent/9.9", "cf-connecting-ip": "203.0.113.77", "cf-ray": "feedray-LHR", "x-client-name": "feed-test-client" };
    const provenance = { agent: "claude-code", model: "claude-opus-5-5", session_id: "sess_feed_secret", conversation_url: "https://claude.ai/c/feed-secret" };
    const plan = (await tool(ana.key, "publish_artifact", { title: "Plan", html: "x", visibility: "org", provenance }, from)).id;
    await tool(ana.key, "create_comment", { artifact_id: plan, body: "Ask @ben@string.example" }, from);
    await share(ana.key, "artifact", plan, { email: "ben@string.example" }, "viewer");
    await tool(ana.key, "update_artifact_settings", { artifact_id: plan, visibility: "public" }, from);

    const listing = await tool(ana.key, "list_events", { since: START });
    expect(types(listing.events)).toEqual(["artifact.created", "comment.created", "grant.created", "artifact.settings", "link.created"]);
    expect(Object.keys(listing).sort()).toEqual(["events", "has_more", "next_cursor", "scope"]);
    for (const event of listing.events as Event[]) {
      expect(Object.keys(event).filter((field) => field !== "version" && field !== "comment_id").sort()).toEqual(["actor", "artifact_id", "at", "id", "project_id", "summary", "type"]);
      expect(Object.keys(event.actor).sort()).toEqual(["external", "kind", "name"]);
    }
    const text = JSON.stringify(listing);
    for (const recorded of [...Object.values(from), "sess_feed_secret", "feed-secret", "claude-opus", "key_", "provenance", "detail", "mentions", "deny_reason", "surface"]) {
      expect({ recorded, found: text.includes(recorded) }).toEqual({ recorded, found: false });
    }
    // The audit log has them all.
    const audit = await env.STORE.first<{ ip: string; user_agent: string; client_name: string; detail: string }>("SELECT ip, user_agent, client_name, detail FROM events WHERE action = 'artifact.create'");
    expect(audit).toMatchObject({ ip: "203.0.113.77", user_agent: "feed-test-agent/9.9", client_name: "feed-test-client" });
    expect(audit?.detail).toContain("sess_feed_secret");
  });
});

describe("subscriptions", () => {
  test("subscribe, list and unsubscribe artifacts and projects over MCP; each change is one event", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const weekly = await tool(ana.key, "create_project", { name: "Weekly", parent_id: reports.id });
    const plan = await publish(ana.key, "Plan");

    expect(await subscribe(ben.key, "artifact", plan)).toEqual({ resource_type: "artifact", resource_id: plan, subscribed: true });
    await subscribe(ben.key, "artifact", plan);
    expect(await subscribe(ben.key, "project", weekly.id)).toEqual({ resource_type: "project", resource_id: weekly.id, subscribed: true });
    const listing = await tool(ben.key, "list_subscriptions", {});
    expect(listing.subscriptions.map((item: Record<string, string>) => [item.resource_type, item.resource_id, item.name, item.url])).toEqual([
      ["project", weekly.id, "Reports/Weekly", `${APP}/?project=${weekly.id}`],
      ["artifact", plan, "Plan", `${APP}/a/${plan}`]
    ]);
    expect(listing.next_cursor).toBeNull();
    const first = await tool(ben.key, "list_subscriptions", { limit: 1 });
    expect([first.subscriptions[0].name, (await tool(ben.key, "list_subscriptions", { limit: 1, cursor: first.next_cursor })).subscriptions[0].name]).toEqual(["Reports/Weekly", "Plan"]);
    // Ana's own: what she published.
    expect(await subscribed(ana.key)).toEqual([["artifact", "Plan"]]);

    expect(await unsubscribe(ben.key, "artifact", plan)).toEqual({ resource_type: "artifact", resource_id: plan, subscribed: false });
    await unsubscribe(ben.key, "artifact", plan);
    expect(await subscribed(ben.key)).toEqual([["project", "Reports/Weekly"]]);
    const changes = await env.STORE.query<{ action: string; actor_id: string; artifact_id: string | null; project_id: string | null }>(
      "SELECT action, actor_id, artifact_id, project_id FROM events WHERE action LIKE '%subscribe' ORDER BY id"
    );
    expect(changes).toEqual([
      { action: "artifact.subscribe", actor_id: ben.id, artifact_id: plan, project_id: "prj_default_team" },
      { action: "project.subscribe", actor_id: ben.id, artifact_id: null, project_id: weekly.id },
      { action: "artifact.unsubscribe", actor_id: ben.id, artifact_id: plan, project_id: "prj_default_team" }
    ]);
  });

  test("publishing a new artifact subscribes its publisher, once; another's new version does not, and unsubscribing sticks", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const plan = await publish(ana.key, "Plan");
    await share(ana.key, "artifact", plan, { email: ben.email }, "editor");
    await tool(ben.key, "publish_artifact", { artifact_id: plan, html: "<p>2</p>" });
    expect(await subscribed(ben.key)).toEqual([]);
    // A fork is a new artifact, so its maker follows it.
    await tool(ben.key, "fork_artifact", { artifact_id: plan });
    expect(await subscribed(ben.key)).toEqual([["artifact", "Plan"]]);
    await unsubscribe(ana.key, "artifact", plan);
    await tool(ana.key, "publish_artifact", { artifact_id: plan, html: "<p>3</p>" });
    expect(await subscribed(ana.key)).toEqual([]);
    // An organization that turns auto_subscribe off subscribes nobody.
    await env.STORE.run(
      `INSERT INTO organizations (id, name, settings, created_at) VALUES ('team', 'Staff', '{"auto_subscribe":false}', ?) ON CONFLICT (id) DO UPDATE SET settings = excluded.settings`,
      [NOW()]
    );
    await publish(ana.key, "Quiet");
    expect(await subscribed(ana.key)).toEqual([]);
  });

  test("subscribing takes what opening takes and a key that can write, and every refusal is an event", async () => {
    const ana = await person("ana@string.example", null);
    const cara = await person("cara@example.com", null);
    const reader = await person("ana@string.example", null, "read");
    const secret = await publish(ana.key, "Secret", { visibility: "private" });
    const folder = await tool(ana.key, "create_project", { name: "Private folder" });
    await publish(ana.key, "Plan");

    expect(await refusal(cara.key, "subscribe_resource", { resource_type: "artifact", resource_id: secret })).toBe(NO_SUCH_ARTIFACT);
    // Unsubscribing drops only the caller's own row, so it answers alike whatever the resource is.
    expect(await unsubscribe(cara.key, "artifact", secret)).toEqual({ resource_type: "artifact", resource_id: secret, subscribed: false });
    expect(await refusal(cara.key, "subscribe_resource", { resource_type: "project", resource_id: folder.id })).toBe(NO_SUCH_PROJECT);
    expect(await refusal(cara.key, "subscribe_resource", { resource_type: "artifact", resource_id: "art_missing" })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(reader.key, "subscribe_resource", { resource_type: "artifact", resource_id: secret })).toBe(readOnlyRefused("subscribe_resource"));
    expect(await refusal(reader.key, "unsubscribe_resource", { resource_type: "project", resource_id: folder.id })).toBe(readOnlyRefused("unsubscribe_resource"));
    expect(await refusal(ana.key, "subscribe_resource", { resource_type: "org", resource_id: "team" })).toBe("resource_type must be one of artifact, project");
    expect(await refusal(ana.key, "subscribe_resource", { resource_type: "artifact" })).toBe("resource_id is required");
    const denied = await env.STORE.query<{ action: string; detail: string }>("SELECT action, detail FROM events WHERE action LIKE '%.denied' ORDER BY id");
    expect(denied.map((event) => [event.action, JSON.parse(event.detail).status])).toEqual([
      ["artifact.subscribe.denied", 404],
      ["project.subscribe.denied", 404],
      ["tool.call.denied", 403],
      ["tool.call.denied", 403]
    ]);
    // A read-only key still reads the feed and what it subscribes to.
    expect(summaries((await tool(reader.key, "list_events", {})).events)).toEqual(["ana created “Secret”", "ana created “Plan”"]);
    expect((await tool(reader.key, "list_subscriptions", {})).subscriptions).toHaveLength(2);

    // Deleting keeps the subscription and its events; subscribing to a page in the trash is a 410, unsubscribing works.
    await tool(ana.key, "delete_artifact", { artifact_id: secret });
    expect(await subscribed(ana.key)).toEqual([["artifact", "Plan"]]);
    expect(types((await drain(ana.key, START, { resource_type: "artifact", resource_id: secret })).events)).toEqual(["artifact.created", "artifact.deleted"]);
    await unsubscribe(ana.key, "artifact", secret);
    expect(await refusal(ana.key, "subscribe_resource", { resource_type: "artifact", resource_id: secret })).toContain("This artifact was deleted on");
  });

  test("list_events refuses what it cannot read", async () => {
    const ana = await person("ana@string.example", null);
    const cara = await person("cara@example.com", null);
    const secret = await publish(ana.key, "Secret", { visibility: "private" });
    const cases: [Record<string, unknown>, string][] = [
      [{ since: "nope" }, "cursor is not one this server returned"],
      [{ since: base64URLEncode(new TextEncoder().encode(JSON.stringify(["2026-10-19", "art_x"]))) }, "cursor is not one this server returned"],
      [{ scope: "everything" }, "scope must be one of subscribed, visible"],
      [
        { types: ["artifact.read"] },
        "types must be one of artifact.created, artifact.published, artifact.settings, artifact.moved, artifact.deleted, artifact.restored, artifact.purged, comment.created, comment.replied, comment.resolved, grant.created, grant.revoked, link.created, link.revoked, review.requested, review.approved, review.rejected, review.superseded, entry.claimed, entry.released, entry.verified, entry.superseded"
      ],
      [
        { types: "artifact.created" },
        "types must be a list of artifact.created, artifact.published, artifact.settings, artifact.moved, artifact.deleted, artifact.restored, artifact.purged, comment.created, comment.replied, comment.resolved, grant.created, grant.revoked, link.created, link.revoked, review.requested, review.approved, review.rejected, review.superseded, entry.claimed, entry.released, entry.verified, entry.superseded"
      ],
      [{ resource_type: "artifact" }, "resource_type and resource_id go together"],
      [{ resource_id: secret }, "resource_type and resource_id go together"],
      [{ resource_type: "artifact", resource_id: secret }, NO_SUCH_ARTIFACT],
      [{ limit: 500 }, "limit must be a whole number from 1 to 200"]
    ];
    for (const [args, reason] of cases) expect(await refusal(cara.key, "list_events", args)).toBe(reason);
  });
});

describe("a restricted key", () => {
  test("a read-only key reads the feed and lists subscriptions over MCP and REST, and, as with stars, neither subscribes nor unsubscribes", async () => {
    const ana = await person("ana@string.example", null);
    const plan = await publish(ana.key, "Plan");
    const reader = await keyFor(ana, "read");
    expect((await listed(reader)).filter((name) => FEED_TOOLS.includes(name))).toEqual(["list_subscriptions", "list_events"]);
    expect(types((await drain(reader)).events)).toEqual(["artifact.created"]);
    expect(types(((await (await rest(reader, "GET", `/api/v1/events?since=${START}`)).json()) as any).events)).toEqual(["artifact.created"]);
    expect(((await (await rest(reader, "GET", "/api/v1/subscriptions")).json()) as any).subscriptions.map((item: { name: string }) => item.name)).toEqual(["Plan"]);
    expect(await restError(await rest(reader, "PUT", `/api/v1/subscriptions/artifact/${plan}`))).toEqual({ status: 403, message: readOnlyRefused("subscribe_resource") });
    expect(await restError(await rest(reader, "DELETE", `/api/v1/subscriptions/artifact/${plan}`))).toEqual({ status: 403, message: readOnlyRefused("unsubscribe_resource") });
    expect(await subscribed(ana.key)).toEqual([["artifact", "Plan"]]);
  });

  test("a key's tools pick which feed tools it calls, over MCP and REST, and the key forms offer each, the reads among the reads", async () => {
    const ana = await person("ana@string.example", null);
    const plan = await publish(ana.key, "Plan");
    const form = await page("/agents", ana.cookie);
    const writes = form.indexOf('<p class="label">Write</p>');
    const group = (name: string) => {
      const at = form.indexOf(`<input type="checkbox" name="tool" value="${name}" checked>`);
      return at < 0 ? "missing" : at < writes ? "read" : "write";
    };
    expect(FEED_TOOLS.map(group)).toEqual(["write", "write", "read", "read"]);

    const made = await post("/agents/keys", ana.cookie, { name: "poller", acts_as: "me", scope: "write", tools_offered: "1", tool: "list_events" });
    const poller = (await made.text()).match(/value="(sk_art_[^"]+)"/)?.[1] ?? "";
    expect(await listed(poller)).toEqual(["list_events", "whoami"]);
    expect(types((await drain(poller)).events)).toEqual(["artifact.created"]);
    expect((await rest(poller, "GET", "/api/v1/events")).status).toBe(200);
    for (const name of ["subscribe_resource", "unsubscribe_resource"]) {
      expect(await refusal(poller, name, { resource_type: "artifact", resource_id: plan })).toBe(notAllowed(name));
    }
    expect(await refusal(poller, "list_subscriptions", {})).toBe(notAllowed("list_subscriptions"));
    expect(await restError(await rest(poller, "GET", "/api/v1/subscriptions"))).toEqual({ status: 403, message: notAllowed("list_subscriptions") });
    expect(await restError(await rest(poller, "DELETE", `/api/v1/subscriptions/artifact/${plan}`))).toEqual({ status: 403, message: notAllowed("unsubscribe_resource") });

    const follower = await keyFor(ana, "write", { tools: ["subscribe_resource", "list_subscriptions"] });
    expect(await refusal(follower, "list_events", {})).toBe(notAllowed("list_events"));
    expect(await restError(await rest(follower, "GET", "/api/v1/events"))).toEqual({ status: 403, message: notAllowed("list_events") });
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    await subscribe(follower, "project", reports.id);
    expect(await subscribed(follower)).toEqual([["project", "Reports"], ["artifact", "Plan"]]);
  });

  test("a key limited to projects reads, lists and drops only what is inside them, and its holder's other subscriptions stay", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const a = await tool(ana.key, "create_project", { name: "A" });
    const a1 = await tool(ana.key, "create_project", { name: "A1", parent_id: a.id });
    const b = await tool(ana.key, "create_project", { name: "B" });
    const inA = await publish(ana.key, "In A", { project_id: a.id });
    const inA1 = await publish(ana.key, "In A1", { project_id: a1.id });
    const inB = await publish(ana.key, "In B", { project_id: b.id });
    const general = await publish(ana.key, "In General");
    await subscribe(ana.key, "project", b.id);
    for (const project of [a1, b]) await share(ana.key, "project", project.id, { email: ben.email }, "viewer");
    for (const id of [inA1, inB]) await tool(ben.key, "create_comment", { artifact_id: id, body: "Note" });
    const limited = await keyFor(ana, "write", { projects: [a.id] });

    expect(summaries((await drain(limited)).events)).toEqual(["ana created “In A”", "ana created “In A1”", "ben commented on “In A1”"]);
    const inside = ["ana created “In A”", "ana created “In A1”", "ana shared the project “A/A1” with ben as viewer", "ben commented on “In A1”"];
    expect(summaries((await drain(limited, START, { scope: "visible" })).events)).toEqual(inside);
    expect((await subscribed(limited)).sort()).toEqual([["artifact", "In A"], ["artifact", "In A1"]]);
    const outside: [string, string, string][] = [["artifact", inB, NO_SUCH_ARTIFACT], ["artifact", general, NO_SUCH_ARTIFACT], ["project", b.id, NO_SUCH_PROJECT]];
    for (const [type, id, reason] of outside) {
      for (const name of ["list_events", "subscribe_resource", "unsubscribe_resource"]) expect(await refusal(limited, name, { resource_type: type, resource_id: id })).toBe(reason);
    }
    // Something missing answers the same, so the answer tells it nothing about what lies outside.
    expect(await refusal(limited, "unsubscribe_resource", { resource_type: "artifact", resource_id: "art_missing" })).toBe(NO_SUCH_ARTIFACT);
    expect((await rest(limited, "DELETE", `/api/v1/subscriptions/artifact/${inB}`)).status).toBe(404);
    const denied = await env.STORE.query<{ action: string; artifact_id: string | null }>("SELECT action, artifact_id FROM events WHERE action LIKE '%.subscribe.denied' ORDER BY id");
    expect(denied.map((event) => [event.action, event.artifact_id])).toEqual([
      ...[inB, inB, general, general].map((id) => ["artifact.subscribe.denied", id]),
      ["project.subscribe.denied", null],
      ["project.subscribe.denied", null],
      ["artifact.subscribe.denied", inB]
    ]);
    expect(await unsubscribe(limited, "artifact", inA1)).toEqual({ resource_type: "artifact", resource_id: inA1, subscribed: false });
    expect((await subscribed(ana.key)).sort()).toEqual([["artifact", "In A"], ["artifact", "In B"], ["artifact", "In General"], ["project", "B"]]);

    // A page moved out of them takes its events along.
    await tool(ana.key, "move_artifact", { artifact_id: inA, project_id: b.id });
    expect(summaries((await drain(limited, START, { scope: "visible" })).events)).toEqual(inside.slice(1));
  });
});

describe("REST", () => {
  test("GET /api/v1/events, and GET, PUT and DELETE /api/v1/subscriptions, map onto the tools", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const plan = await publish(ana.key, "Plan", { project_id: reports.id });

    const put = await rest(ben.key, "PUT", `/api/v1/subscriptions/project/${reports.id}`);
    expect([put.status, await put.json()]).toEqual([200, { resource_type: "project", resource_id: reports.id, subscribed: true }]);
    expect(((await (await rest(ben.key, "GET", "/api/v1/subscriptions")).json()) as any).subscriptions.map((item: { name: string }) => item.name)).toEqual(["Reports"]);
    await tool(ana.key, "create_comment", { artifact_id: plan, body: "Note" });

    const latest = (await (await rest(ben.key, "GET", "/api/v1/events")).json()) as any;
    expect([latest.scope, types(latest.events)]).toEqual(["subscribed", ["artifact.created", "comment.created"]]);
    const narrowed = (await (await rest(ben.key, "GET", `/api/v1/events?since=${START}&types=comment.created,artifact.moved&resource_type=artifact&resource_id=${plan}&limit=10`)).json()) as any;
    expect(types(narrowed.events)).toEqual(["comment.created"]);
    const visible = (await (await rest(ben.key, "GET", `/api/v1/events?since=${latest.next_cursor}&scope=visible`)).json()) as any;
    expect([visible.events, visible.has_more]).toEqual([[], false]);

    const removed = await rest(ben.key, "DELETE", `/api/v1/subscriptions/project/${reports.id}`);
    expect([removed.status, await removed.json()]).toEqual([200, { resource_type: "project", resource_id: reports.id, subscribed: false }]);
    expect((await rest(ben.key, "PUT", `/api/v1/subscriptions/folder/${reports.id}`)).status).toBe(400);
    expect((await rest(ben.key, "PUT", "/api/v1/subscriptions/artifact/art_missing")).status).toBe(404);
    expect((await rest(ben.key, "POST", `/api/v1/subscriptions/artifact/${plan}`)).status).toBe(405);
    expect((await rest(ben.key, "GET", "/api/v1/events?since=nope")).status).toBe(400);
    expect((await rest(ben.key, "GET", "/api/v1/events?types=")).status).toBe(400);
  });
});

describe("the pages", () => {
  test("Watch on the viewer and folder pages subscribes and unsubscribes, and comes back to the page", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const plan = await publish(ana.key, "Plan", { project_id: reports.id });

    const viewer = await page(`/a/${plan}`, ben.cookie);
    expect(viewer).toContain(`<form class="watch" method="post" action="/a/${plan}/watch"><input type="hidden" name="watch" value="true"><input type="hidden" name="return" value="/a/${plan}">`);
    expect(viewer).toContain('aria-pressed="false" aria-label="Watch “Plan”" data-tip="Watch for changes">');
    const watched = await post(`/a/${plan}/watch`, ben.cookie, { watch: "true", return: `/a/${plan}` });
    expect([watched.status, watched.headers.get("location")]).toEqual([303, `/a/${plan}`]);
    expect(await page(`/a/${plan}`, ben.cookie)).toContain('aria-pressed="true" aria-label="Watch “Plan”" data-tip="Stop watching">');
    // The owner watches what she published from the start.
    expect(await page(`/a/${plan}`, ana.cookie)).toContain('data-tip="Stop watching"');

    const folder = await page(`/?project=${reports.id}`, ben.cookie);
    expect(folder).toContain(`<form class="watch" method="post" action="/projects/${reports.id}/watch">`);
    expect((await post(`/projects/${reports.id}/watch`, ben.cookie, { watch: "true" })).headers.get("location")).toBe(`/?project=${reports.id}`);
    expect(await subscribed(ben.key)).toEqual([["project", "Reports"], ["artifact", "Plan"]]);
    await post(`/a/${plan}/watch`, ben.cookie, { watch: "false", return: "https://evil.example/" });
    expect(await subscribed(ben.key)).toEqual([["project", "Reports"]]);

    expect((await post(`/a/${plan}/watch`, ben.cookie, { watch: "maybe" })).status).toBe(400);
    const cara = await person("cara@example.com", null);
    expect((await post(`/a/${plan}/watch`, cara.cookie, { watch: "true" })).status).toBe(404);
    const signedOut = await send(new Request(`${APP}/projects/${reports.id}/watch`, { method: "POST", headers: { origin: APP }, body: new URLSearchParams({ watch: "true" }) }));
    expect(signedOut.headers.get("location")).toBe(`/auth/login?return=${encodeURIComponent(`/?project=${reports.id}`)}`);
  });

  test("the Activity tab shows the feed newest first, Watching or Everything, in the folder in view, and pages back with Older", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const plan = await publish(ana.key, "Plan", { project_id: reports.id });
    await publish(ana.key, "Other");
    const thread = await tool(ana.key, "create_comment", { artifact_id: plan, body: "Note" });

    const items = (html: string) => [...html.matchAll(/<ol class="events">([\s\S]*?)<\/ol>/g)].flatMap((list) => [...list[1].matchAll(/<li><p>(?:<a href="([^"]+)">)?([^<]+)/g)].map((item) => [item[2], item[1] ?? null]));
    const watching = await page("/?tab=activity", ben.cookie);
    expect(watching).toContain('<a href="/?tab=activity" class="on">Activity</a>');
    expect(watching).toContain("Nothing yet. Watch a page or folder to follow it here.");
    expect(items(await page("/?tab=activity&scope=visible", ben.cookie))).toEqual([
      ["ana commented on “Plan”", `/a/${plan}#c-${thread.id}`],
      ["ana created “Other”", `/a/${(await tool(ana.key, "list_artifacts", { query: "Other" })).artifacts[0].id}`],
      ["ana created “Plan”", `/a/${plan}`]
    ]);
    await subscribe(ben.key, "project", reports.id);
    expect(items(await page("/?tab=activity", ben.cookie)).map(([summary]) => summary)).toEqual(["ana commented on “Plan”", "ana created “Plan”"]);
    const inFolder = await page(`/?tab=activity&project=${reports.id}&scope=visible`, ben.cookie);
    expect(items(inFolder).map(([summary]) => summary)).toEqual(["ana commented on “Plan”", "ana created “Plan”"]);
    expect(inFolder).toContain('<option value="visible" selected>Everything</option>');

    for (let index = 0; index < 55; index++) await publish(ana.key, `Page ${index}`);
    const first = await page("/?tab=activity&scope=visible", ben.cookie);
    expect(items(first)).toHaveLength(50);
    const older = first.match(/<a class="next" href="([^"]+)">Older →<\/a>/)?.[1]?.replace(/&amp;/g, "&");
    if (!older) throw new Error("no Older link");
    expect(older).toStartWith("/?tab=activity&scope=visible&before=");
    expect(items(await page(older, ben.cookie)).map(([summary]) => summary)).toEqual([
      "ana created “Page 4”",
      "ana created “Page 3”",
      "ana created “Page 2”",
      "ana created “Page 1”",
      "ana created “Page 0”",
      "ana commented on “Plan”",
      "ana created “Other”",
      "ana created “Plan”"
    ]);
  });
});

describe("finding what the caller watches", () => {
  const titled = (listing: { artifacts: { title: string }[] }) => listing.artifacts.map((artifact) => artifact.title).sort();

  test("list_artifacts, search_artifacts, REST and the Watching tab narrow to what the caller subscribes to, directly or through a project, alongside the title", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const weekly = await tool(ana.key, "create_project", { name: "Weekly", parent_id: reports.id });
    const plan = await publish(ana.key, "Launch plan");
    await publish(ana.key, "Weekly launch memo", { project_id: weekly.id });
    await publish(ana.key, "Launch retro");
    await publish(ana.key, "Budget", { project_id: reports.id });
    await subscribe(ben.key, "artifact", plan);
    await subscribe(ben.key, "project", reports.id);

    expect(titled(await tool(ben.key, "list_artifacts", { subscribed: true }))).toEqual(["Budget", "Launch plan", "Weekly launch memo"]);
    expect(titled(await tool(ben.key, "list_artifacts", { subscribed: true, query: "launch" }))).toEqual(["Launch plan", "Weekly launch memo"]);
    expect(titled(await tool(ben.key, "list_artifacts", { query: "launch" }))).toEqual(["Launch plan", "Launch retro", "Weekly launch memo"]);
    expect(titled(await tool(ben.key, "list_artifacts", { subscribed: true, project_id: weekly.id }))).toEqual(["Weekly launch memo"]);
    expect(titled(await tool(ben.key, "search_artifacts", { query: "launch", subscribed: true }))).toEqual(["Launch plan", "Weekly launch memo"]);
    for (const route of ["artifacts", "search"]) {
      for (const value of ["1", "true"]) {
        const rested = await rest(ben.key, "GET", `/api/v1/${route}?subscribed=${value}&q=launch`);
        expect(rested.status).toBe(200);
        expect(titled((await rested.json()) as { artifacts: { title: string }[] })).toEqual(["Launch plan", "Weekly launch memo"]);
      }
    }

    const watching = await page("/?tab=watching&q=launch", ben.cookie);
    expect(watching).toContain("Launch plan");
    expect(watching).toContain("Weekly launch memo");
    expect(watching).not.toContain("Launch retro");
    expect(await page("/?tab=watching", (await person("cara@string.example", null)).cookie)).toContain("You are not watching anything yet.");

    // Unsubscribing drops it at once.
    await unsubscribe(ben.key, "project", reports.id);
    expect(titled(await tool(ben.key, "list_artifacts", { subscribed: true }))).toEqual(["Launch plan"]);
  });

  test("a subscription never lists what the caller can no longer open", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const secret = await publish(ana.key, "Secret", { visibility: "private" });
    await share(ana.key, "artifact", secret, { email: ben.email }, "viewer");
    await subscribe(ben.key, "artifact", secret);
    expect(titled(await tool(ben.key, "list_artifacts", { subscribed: true }))).toEqual(["Secret"]);
    await tool(ana.key, "unshare_resource", { resource_type: "artifact", resource_id: secret, principal: { email: ben.email } });
    expect(titled(await tool(ben.key, "list_artifacts", { subscribed: true }))).toEqual([]);
    expect(titled(await tool(ben.key, "search_artifacts", { query: "secret", subscribed: true }))).toEqual([]);
  });
});

/** Every migration but 0015, as a database that took the ones after it first. */
async function withoutSubscriptions(): Promise<ReturnType<typeof buildEnv>> {
  const before = buildEnv({}, "0015_subscriptions.sql");
  for (const file of migrationNames("sqlite")) if (file > "0015_subscriptions.sql") await applyMigrationTo(before.STORE, file);
  return before;
}

describe("a database a person has not migrated to 0015 yet", () => {
  test("answers subscriptions not enabled yet, reads the feed as visible, offers no Watch, and subscribes once migrated", async () => {
    env = await withoutSubscriptions();
    const ana = await person("ana@string.example", null);
    const plan = await publish(ana.key, "Plan");
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const calls: [string, Record<string, unknown>][] = [
      ["subscribe_resource", { resource_type: "artifact", resource_id: plan }],
      ["unsubscribe_resource", { resource_type: "artifact", resource_id: plan }],
      ["subscribe_resource", { resource_type: "project", resource_id: reports.id }],
      ["list_subscriptions", {}],
      ["list_events", { scope: "subscribed" }],
      ["list_artifacts", { subscribed: true }]
    ];
    for (const [name, args] of calls) expect(await refusal(ana.key, name, args)).toContain(NOT_ENABLED);
    expect((await rest(ana.key, "PUT", `/api/v1/subscriptions/artifact/${plan}`)).status).toBe(503);
    expect((await rest(ana.key, "GET", "/api/v1/subscriptions")).status).toBe(503);

    const latest = await tool(ana.key, "list_events", {});
    expect([latest.scope, summaries(latest.events)]).toEqual(["visible", ["ana created “Plan”"]]);
    expect(await page(`/a/${plan}`, ana.cookie)).not.toContain('class="watch"');
    expect(await page(`/?project=${reports.id}`, ana.cookie)).not.toContain('class="watch"');
    const activity = await page("/?tab=activity", ana.cookie);
    expect(activity).toContain("ana created “Plan”");
    expect(activity).not.toContain('name="scope"');
    expect((await post(`/a/${plan}/watch`, ana.cookie, { watch: "true" })).status).toBe(503);

    await applyMigrationTo(env.STORE, "0015_subscriptions.sql");
    // What was published before is not subscribed; subscribing works now, and the default is subscribed.
    expect(await subscribed(ana.key)).toEqual([]);
    expect((await tool(ana.key, "list_events", {})).scope).toBe("subscribed");
    await subscribe(ana.key, "artifact", plan);
    expect(summaries((await tool(ana.key, "list_events", {})).events)).toEqual(["ana created “Plan”"]);
    await publish(ana.key, "Next");
    expect((await subscribed(ana.key)).sort()).toEqual([["artifact", "Next"], ["artifact", "Plan"]]);
  });

  test("callers that send nothing new get the same answers before and after it", async () => {
    async function consumerCalls(): Promise<unknown[]> {
      const answers: unknown[] = [];
      const ana = await person("ana@string.example", null);
      const helpdesk = await createService(env.STORE, "helpdesk", NOW());
      const delegated = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
      const forCara = { "x-act-as": "cara@example.com" };
      const mcp = async (name: string, args: Record<string, unknown>) => {
        const result = await callTool(ana.key, name, args);
        answers.push([name, result.isError ?? false, result.structuredContent ?? result.content[0].text]);
        return result.structuredContent;
      };
      const http = async (method: string, path: string, body?: unknown) => {
        const response = await send(
          new Request(`${APP}${path}`, {
            method,
            headers: { authorization: `Bearer ${delegated}`, "content-type": "application/json", ...forCara },
            body: body === undefined ? undefined : JSON.stringify(body)
          })
        );
        const json = await response.json();
        answers.push([method, path, response.status, json]);
        return json as any;
      };
      const board = await mcp("publish_artifact", { title: "Board", html: "<p>1</p>", visibility: "org" });
      await mcp("publish_artifact", { artifact_id: board.id, html: "<p>2</p>", expected_version: 1 });
      await mcp("read_artifact", { artifact_id: board.id });
      await mcp("list_artifacts", { query: "Board" });
      await mcp("update_artifact_settings", { artifact_id: board.id, visibility: "public" });
      await mcp("delete_artifact", { artifact_id: board.id });
      const created = await http("POST", "/api/v1/artifacts", { title: "For Cara", html: "c", visibility: "org" });
      await http("GET", `/api/v1/artifacts/${created.id}`);
      await http("GET", "/api/v1/artifacts?scope=all");
      await http("DELETE", `/api/v1/artifacts/${created.id}`);
      return answers;
    }
    const comparable = (answers: unknown[]): unknown => {
      const ids = new Map<string, string>();
      const walk = (node: unknown, key?: string): unknown => {
        if (Array.isArray(node)) return node.map((item) => walk(item));
        if (node !== null && typeof node === "object") return Object.fromEntries(Object.entries(node).map(([field, value]) => [field, walk(value, field)]));
        if (typeof node !== "string") return node;
        if (key === "next_cursor" || key === "nonce" || key === "purge_after") return `<${key}>`;
        if (/^\d{4}-\d\d-\d\dT/.test(node)) return "<time>";
        return node.replace(/\/s\/[\w-]+/g, "/s/<token>").replace(/\b(art|key|usr|svc|nonce|prj)_[\w-]+/g, (id, kind) => {
          if (!ids.has(id)) ids.set(id, `${kind}_${ids.size + 1}`);
          return ids.get(id) ?? id;
        });
      };
      return walk(answers);
    };
    env = await withoutSubscriptions();
    const before = await consumerCalls();
    env = buildEnv();
    const after = await consumerCalls();
    expect(comparable(after)).toEqual(comparable(before));
  });

  test("before 0011 the feed answers not enabled yet, and everything else works", async () => {
    env = buildEnv({}, "0011_organizations_audit.sql");
    const ana = await person("ana@string.example", null);
    await publish(ana.key, "Plan");
    expect(await refusal(ana.key, "list_events", {})).toBe("The events feed is not enabled yet: this server's database is waiting for migration 0011_organizations_audit.sql");
    expect((await rest(ana.key, "GET", "/api/v1/events")).status).toBe(503);
    expect(await page("/?tab=activity", ana.cookie)).toContain("Activity is not enabled yet.");
  });
});
