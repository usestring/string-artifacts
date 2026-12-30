import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig, type Config, TEAM } from "./config";
import { createSession, mintAgentKey, mintKey, recordSignIn } from "./identity";
import { MailError } from "./mail";
import { notify } from "./notifications";
import type { KeyLimits } from "./restrictions";
import { APP, applyMigrationTo, buildEnv, FakeContext } from "./testing/fakes";
import { FakeMailer, FakeSlack } from "./testing/fake_services";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
let slack: FakeSlack;
let mailer: FakeMailer;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();
const MINUTE = 60_000;
const DAY = 86_400_000;
const NOT_ENABLED = "Notifications are not enabled yet: this server's database is waiting for migration 0024_notifications.sql";
const NO_LIMITS: KeyLimits = { tools: null, max_visibility: null, projects: null };

type Person = { id: string; email: string; cookie: string; key: string };
type ToolResult = { isError?: boolean; structuredContent: any; content: { text: string }[] };

function setUp(overrides: Parameters<typeof buildEnv>[0] = {}, before?: string): void {
  slack = new FakeSlack("T_STRING", [
    { id: "U_ANA", email: "ana@string.example" },
    { id: "U_MAYA", email: "maya@string.example" }
  ]);
  mailer = new FakeMailer();
  env = buildEnv({ SLACK_API: slack, MAILER: mailer, ...overrides }, before);
  ctx = new FakeContext();
}

beforeEach(() => setUp());

async function person(email: string, organizationID: string | null = TEAM.id, scope: "read" | "write" = "write"): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, email, cookie, key: secret };
}

async function callTool(secret: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  return ((await response.json()) as { result: ToolResult }).result;
}

async function tool(secret: string, name: string, args: Record<string, unknown>): Promise<any> {
  const result = await callTool(secret, name, args);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

const rest = (secret: string, method: string, path: string, body?: unknown) =>
  send(new Request(`${APP}${path}`, { method, headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
const post = (path: string, cookie: string, fields: Record<string, string>) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { cookie, origin: APP }, body: new URLSearchParams(fields) }));
const publish = (owner: Person, visibility: "private" | "org" | "public", title = "Q3 plan") => tool(owner.key, "publish_artifact", { title, html: "<h1>Plan</h1>", visibility });
const share = (owner: Person, id: string, email: string, role = "viewer", type = "artifact") =>
  tool(owner.key, "share_resource", { resource_type: type, resource_id: id, principal: { email }, role });

/** One run of the notify job, now or at `at`. */
const run = (at = new Date(), config: Config = assertConfig(env)) => notify(config, at, Date.now() + 30_000);
const posted = () => slack.made("chat.postMessage");
const outbox = () =>
  env.STORE.query<{ principal_id: string; kind: string; status: string; channel: string | null; reason: string | null; attempts: number }>(
    "SELECT principal_id, kind, status, channel, reason, attempts FROM notifications ORDER BY created_at, id"
  );
/** A Slack message's text, as a person reads it. */
const slackText = (message: Record<string, unknown>) => (message.blocks as { text?: { text: string } }[])[0].text?.text ?? "";

describe("settings", () => {
  test("are the default for every kind until a person changes them, over MCP, REST and the page", async () => {
    const ana = await person("ana@string.example");
    const defaults = { channels: ["slack", "email"], settings: { shared: "default", comment: "default", mention: "default", review: "default", expiring: "default" } };
    expect(await tool(ana.key, "get_notification_settings", {})).toEqual(defaults);

    const changed = await tool(ana.key, "update_notification_settings", { settings: { comment: "email", expiring: "off" } });
    expect(changed.settings).toEqual({ ...defaults.settings, comment: "email", expiring: "off" });
    const read = await rest(ana.key, "GET", "/api/v1/me/notifications");
    expect(await read.json()).toEqual(changed);
    const patched = await rest(ana.key, "PATCH", "/api/v1/me/notifications", { settings: { comment: "default", mention: "slack" } });
    expect((await patched.json()).settings).toEqual({ ...defaults.settings, mention: "slack", expiring: "off" });

    const page = await (await send(new Request(`${APP}/settings`, { headers: { cookie: ana.cookie } }))).text();
    expect(page).toContain('<select name="mention" aria-label="Mentions"><option value="default">Slack, or email</option><option value="slack" selected>Slack</option>');
    expect(page).toContain('<option value="off" selected>Off</option>');
    const saved = await post("/settings/notifications", ana.cookie, { shared: "off", comment: "default", mention: "default", review: "email", expiring: "default" });
    expect(saved.status).toBe(303);
    expect(saved.headers.get("location")).toBe("/settings");
    expect((await tool(ana.key, "get_notification_settings", {})).settings).toEqual({ ...defaults.settings, shared: "off", review: "email" });
    const events = await env.STORE.query<{ action: string }>("SELECT action FROM events WHERE action = 'notification.settings'");
    expect(events).toHaveLength(3);
  });

  test("offer only the ways this server reaches people, and are a person's own", async () => {
    setUp({ SLACK_API: undefined });
    const ana = await person("ana@string.example");
    const refused = await callTool(ana.key, "update_notification_settings", { settings: { shared: "slack" } });
    expect(refused).toMatchObject({ isError: true, content: [{ text: "This server runs no Slack app, so nothing reaches you in Slack" }] });
    expect((await callTool(ana.key, "update_notification_settings", { settings: { shared: "sms" } })).content[0].text).toBe(
      "settings.shared must be one of default, slack, email, off"
    );
    const page = await (await send(new Request(`${APP}/settings`, { headers: { cookie: ana.cookie } }))).text();
    expect(page).toContain('<select name="shared" aria-label="Shared with you"><option value="default" selected>Email</option><option value="off">Off</option></select>');

    const reader = await person("reader@string.example", TEAM.id, "read");
    expect((await callTool(reader.key, "update_notification_settings", { settings: { shared: "off" } })).content[0].text).toContain("read-only");
    expect((await tool(reader.key, "get_notification_settings", {})).channels).toEqual(["email"]);
    const agent = await tool(ana.key, "create_agent", { name: "Helper", agent_type: "claude" });
    const minted = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null }, NOW());
    expect((await callTool(minted!.secret, "get_notification_settings", {})).content[0].text).toBe("Notifications go to people, and this key acts as an agent or a service");
    const project = await tool(ana.key, "create_project", { name: "Launch" });
    const inProject = await mintKey(env.STORE, { principalID: ana.id, name: "launch", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null, limits: { ...NO_LIMITS, projects: [project.id] } }, NOW());
    for (const [name, args] of [["get_notification_settings", {}], ["update_notification_settings", { settings: { shared: "off" } }]] as const) {
      expect((await callTool(inProject.secret, name, args)).content[0].text).toBe("A key limited to projects or artifacts cannot read or change notification settings, which lie outside them");
    }
    expect((await rest(inProject.secret, "GET", "/api/v1/me/notifications")).status).toBe(403);
    expect(await env.STORE.query("SELECT action FROM events WHERE action = 'notification.settings.denied'")).toHaveLength(3);

    setUp({ SLACK_API: undefined, MAILER: undefined });
    const ben = await person("ben@string.example");
    expect(await (await send(new Request(`${APP}/settings`, { headers: { cookie: ben.cookie } }))).text()).toContain('<p class="section-note">This server sends no notifications yet.</p>');
  });

  test("before migration 0024 answer not enabled yet, and the page says so", async () => {
    setUp({}, "0024_notifications.sql");
    const ana = await person("ana@string.example");
    expect(await callTool(ana.key, "get_notification_settings", {})).toMatchObject({ isError: true, content: [{ text: NOT_ENABLED }] });
    const answer = await rest(ana.key, "PATCH", "/api/v1/me/notifications", { settings: { shared: "off" } });
    expect(answer.status).toBe(503);
    expect(await (await send(new Request(`${APP}/settings`, { headers: { cookie: ana.cookie } }))).text()).toContain("Notifications are not enabled yet.");
    expect(await run()).toEqual({ skipped: "notifications wait for migration 0024_notifications.sql" });
  });
});

describe("what tells whom", () => {
  test("a page shared with a person tells them in Slack with its title linked, and a role changed or an agent's grant tells no one", async () => {
    const ana = await person("ana@string.example");
    const maya = await person("maya@string.example");
    const { id } = await publish(ana, "private", "Q3 <plan>");
    await share(ana, id, maya.email, "editor");
    expect(await run()).toMatchObject({ queued: 1, sent: 1 });
    expect(posted()).toEqual([
      {
        channel: "U_MAYA",
        text: "ana shared “Q3 &lt;plan&gt;” with you as editor",
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: `ana shared <${APP}/a/${id}|Q3 &lt;plan&gt;> with you as editor` } },
          { type: "context", elements: [{ type: "mrkdwn", text: `String Artifacts · <${APP}/settings|Notification settings>` }] }
        ],
        unfurl_links: false,
        unfurl_media: false
      }
    ]);
    expect(await outbox()).toEqual([{ principal_id: maya.id, kind: "shared", status: "sent", channel: "slack", reason: null, attempts: 1 }]);
    await share(ana, id, maya.email, "viewer");
    const agent = await tool(ana.key, "create_agent", { name: "Helper", agent_type: "claude" });
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { principal_id: agent.id }, role: "viewer" });
    expect(await run()).toMatchObject({ queued: 0, sent: 0 });
    expect(mailer.sent).toEqual([]);
  });

  test("someone outside the organization the Slack workspace serves hears by email, and a folder shared says it is a folder", async () => {
    const ana = await person("ana@string.example");
    const ben = await person("ben@example.com", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    await share(ana, reports.id, ben.email, "viewer", "project");
    expect(await run()).toMatchObject({ queued: 1, sent: 1 });
    expect(posted()).toEqual([]);
    expect(slack.made("users.lookupByEmail")).toEqual([]);
    const [mail] = mailer.sent;
    expect(mail).toMatchObject({ to: "ben@example.com", subject: "ana shared the folder “Reports” with you as viewer" });
    expect(mail.text).toBe(`ana shared the folder “Reports” with you as viewer\n\n${APP}/?project=${reports.id}\n\nChange what you hear about: ${APP}/settings\n`);
    expect(mail.html).toContain(`<a href="${APP}/?project=${reports.id}">“Reports”</a>`);
    expect(mail.idempotencyKey).toStartWith("ntf_");
  });

  test("a comment tells the page's owner, a reply the thread's author too, and a mention whom it names, each once", async () => {
    const ana = await person("ana@string.example");
    const maya = await person("maya@string.example");
    const ben = await person("ben@example.com", null);
    const { id } = await publish(ana, "org");
    await share(ana, id, ben.email, "commenter");
    await run();
    mailer.sent.length = 0;
    const thread = await tool(maya.key, "create_comment", { artifact_id: id, body: "Numbers look low, @ana@string.example" });
    expect(await run()).toMatchObject({ queued: 1, sent: 1 });
    expect(posted().map((message) => [message.channel, slackText(message)])).toEqual([["U_ANA", `maya mentioned you on <${APP}/a/${id}#c-${thread.id}|Q3 plan>\n>Numbers look low, @ana@string.example`]]);

    await tool(ben.key, "reply_to_comment", { comment_id: thread.id, body: "Fixed in v2" });
    expect(await run()).toMatchObject({ queued: 2, sent: 2 });
    expect(posted().slice(1).map((message) => [message.channel, String(message.text)]).sort()).toEqual([
      ["U_ANA", "ben replied on “Q3 plan”"],
      ["U_MAYA", "ben replied on “Q3 plan”"]
    ]);
    const kinds = await outbox();
    // Whoever replies hears nothing of their own reply; ben's one notification is of the page shared with him.
    expect(kinds.filter((row) => row.principal_id === ben.id).map((row) => row.kind)).toEqual(["shared"]);
    expect(kinds.map((row) => row.kind)).toEqual(["shared", "mention", "comment", "comment"]);
  });

  test("an agent's thread tells the person who made the agent", async () => {
    const ana = await person("ana@string.example");
    const maya = await person("maya@string.example");
    const { id } = await publish(ana, "org");
    await share(ana, id, maya.email, "commenter");
    const agent = await tool(maya.key, "create_agent", { name: "Reviewer", agent_type: "claude" });
    await tool(maya.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { principal_id: agent.id }, role: "commenter" });
    const minted = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "write", canActAs: false, createdBy: maya.id, expiresAt: null }, NOW());
    const thread = await tool(minted!.secret, "create_comment", { artifact_id: id, body: "Checked the sums" });
    await run();
    slack.calls.length = 0;
    await tool(ana.key, "reply_to_comment", { comment_id: thread.id, body: "Thanks" });
    await run();
    expect(posted().map((message) => [message.channel, String(message.text)])).toEqual([["U_MAYA", "ana replied on “Q3 plan”"]]);
  });

  test("a change waiting for review tells the person who may decide it, and only while it waits", async () => {
    const ana = await person("ana@string.example");
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const agent = await tool(ana.key, "create_agent", { name: "Writer", agent_type: "claude" });
    const minted = await mintAgentKey(
      env.STORE,
      { principalID: agent.id, name: "laptop", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null, limits: { ...NO_LIMITS, review: ["public"] } },
      NOW()
    );
    await tool(ana.key, "share_resource", { resource_type: "project", resource_id: reports.id, principal: { principal_id: agent.id }, role: "admin" });
    const held = await callTool(minted!.secret, "publish_artifact", { title: "Q3", html: "<p>Q3</p>", visibility: "public", project_id: reports.id });
    const review = held.structuredContent.pending_review;
    expect(await run()).toMatchObject({ queued: 1, sent: 1 });
    expect(posted().map((message) => [message.channel, slackText(message)])).toEqual([["U_ANA", `Writer asks you to review <${APP}/reviews/${review.id}|Q3>: making it public`]]);

    // A request decided before its notification goes out says nothing.
    const again = await callTool(minted!.secret, "publish_artifact", { title: "Q4", html: "<p>Q4</p>", visibility: "public", project_id: reports.id });
    await send(new Request(`${APP}/reviews/${again.structuredContent.pending_review.id}`, { method: "POST", headers: { cookie: ana.cookie, origin: APP }, body: new URLSearchParams({ decision: "reject", note: "" }) }));
    expect(await run()).toMatchObject({ queued: 0, sent: 0 });
  });

  test("an agent's request about its own page reaches the person who made the agent, who alone may decide it", async () => {
    const ana = await person("ana@string.example");
    await env.STORE.run("INSERT INTO organizations (id, name, created_at) VALUES (?, 'Staff', ?) ON CONFLICT (id) DO NOTHING", [TEAM.id, NOW()]);
    await env.STORE.run("INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES (?, ?, 'admin', ?) ON CONFLICT DO NOTHING", [TEAM.id, ana.id, NOW()]);
    await env.STORE.run("UPDATE organization_members SET role = 'admin' WHERE organization_id = ? AND principal_id = ?", [TEAM.id, ana.id]);
    const agent = await tool(ana.key, "create_agent", { name: "Writer", agent_type: "claude" });
    const minted = await mintAgentKey(
      env.STORE,
      { principalID: agent.id, name: "laptop", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null, limits: { ...NO_LIMITS, review: ["public"] } },
      NOW()
    );
    // A private page of the agent's own, in General, which ana does not open: the request is hers only as its maker.
    await tool(ana.key, "share_resource", { resource_type: "org", resource_id: TEAM.id, principal: { principal_id: agent.id }, role: "editor" });
    const page = await tool(minted!.secret, "publish_artifact", { title: "Draft", html: "<p>Draft</p>", visibility: "private" });
    await run();
    const held = await callTool(minted!.secret, "update_artifact_settings", { artifact_id: page.id, visibility: "public" });
    const review = held.structuredContent.pending_review;
    expect(await run()).toMatchObject({ queued: 1, sent: 1 });
    expect(posted().map((message) => [message.channel, slackText(message)])).toEqual([["U_ANA", `Writer asks you to review <${APP}/reviews/${review.id}|Draft>: making it public`]]);
  });

  test("a person who can no longer see what happened by the time it is sent hears nothing", async () => {
    const ana = await person("ana@string.example");
    const ben = await person("ben@example.com", null);
    const { id } = await publish(ana, "private");
    await share(ana, id, ben.email);
    await tool(ana.key, "unshare_resource", { resource_type: "artifact", resource_id: id, principal: { email: ben.email } });
    expect(await run()).toMatchObject({ queued: 1, sent: 0, skipped: 1 });
    expect(await outbox()).toMatchObject([{ status: "skipped", reason: "they can no longer see it" }]);
    expect(mailer.sent).toEqual([]);
  });
});

describe("delivery", () => {
  test("goes where each person's settings say: Slack, email, or nowhere", async () => {
    const ana = await person("ana@string.example");
    const maya = await person("maya@string.example");
    const pages = await Promise.all(["One", "Two", "Three"].map((title) => publish(ana, "private", title)));
    await tool(maya.key, "update_notification_settings", { settings: { shared: "email" } });
    await share(ana, pages[0].id, maya.email);
    await run();
    await tool(maya.key, "update_notification_settings", { settings: { shared: "off" } });
    await share(ana, pages[1].id, maya.email);
    await run();
    await tool(maya.key, "update_notification_settings", { settings: { shared: "default" } });
    await share(ana, pages[2].id, maya.email);
    await run();
    expect(mailer.sent.map((mail) => mail.subject)).toEqual(["ana shared “One” with you as viewer"]);
    expect(posted().map((message) => message.text)).toEqual(["ana shared “Three” with you as viewer"]);
    expect((await outbox()).map((row) => [row.status, row.channel, row.reason])).toEqual([
      ["sent", "email", null],
      ["skipped", null, "turned off"],
      ["sent", "slack", null]
    ]);
  });

  test("email goes only to an address its owner signed in with, and Slack only to a full member, never a guest", async () => {
    const ana = await person("ana@string.example");
    const guest = await person("guest@string.example");
    slack.members.push({ id: "U_GUEST", email: "guest@string.example", guest: true });
    await share(ana, (await publish(ana, "private", "One")).id, guest.email);
    await share(ana, (await publish(ana, "private", "Two")).id, "stranger@example.com");
    await run();
    expect(posted()).toEqual([]);
    expect(mailer.sent.map((mail) => [mail.to, mail.subject])).toEqual([["guest@string.example", "ana shared “One” with you as viewer"]]);
    expect((await outbox()).map((row) => [row.status, row.reason]).sort()).toEqual([
      ["sent", null],
      ["skipped", "nothing reaches them"]
    ]);
    // Once they sign in, the address is theirs.
    await recordSignIn(env.STORE, "stranger@example.com", "Stranger", null, NOW());
    await share(ana, (await publish(ana, "private", "Three")).id, "stranger@example.com");
    await run();
    expect(mailer.sent.map((mail) => mail.to)).toEqual(["guest@string.example", "stranger@example.com"]);
  });

  test("a choice of a way the server no longer has falls back to the default", async () => {
    const ana = await person("ana@string.example");
    const maya = await person("maya@string.example");
    await tool(maya.key, "update_notification_settings", { settings: { shared: "email" } });
    await share(ana, (await publish(ana, "private")).id, maya.email);
    await run(new Date(), { ...assertConfig(env), mailer: null });
    expect(posted().map((message) => message.channel)).toEqual(["U_MAYA"]);
  });

  test("with no Slack app and no mail, what was waiting is settled, so nothing old goes out once one is back", async () => {
    const ana = await person("ana@string.example");
    const maya = await person("maya@string.example");
    slack.overrides.set("chat.postMessage", { ok: false, error: "ratelimited" });
    await share(ana, (await publish(ana, "private")).id, maya.email);
    expect(await run()).toMatchObject({ queued: 1, retried: 1 });
    expect(await run(new Date(), { ...assertConfig(env), slack: null, mailer: null })).toMatchObject({ skipped: "no Slack app and no mail" });
    slack.overrides.clear();
    expect(await run(new Date(Date.now() + 10 * MINUTE))).toMatchObject({ sent: 0 });
    expect(await outbox()).toMatchObject([{ status: "skipped", reason: "nothing reaches them" }]);
  });

  test("tries again after a minute, then 5, 30, 120 and 600, and gives up after that", async () => {
    const ana = await person("ana@string.example");
    const maya = await person("maya@string.example");
    slack.overrides.set("chat.postMessage", { ok: false, error: "ratelimited" });
    await share(ana, (await publish(ana, "private")).id, maya.email);
    let at = new Date();
    expect(await run(at)).toMatchObject({ queued: 1, retried: 1 });
    expect(await run(at)).toMatchObject({ retried: 0 });
    for (const minutes of [1, 5, 30, 120, 600]) {
      at = new Date(at.getTime() + minutes * MINUTE + 1000);
      await run(at);
    }
    expect(await outbox()).toMatchObject([{ status: "failed", reason: "Slack: ratelimited", attempts: 6 }]);
    expect(posted()).toHaveLength(6);
  });

  test("falls back to email when Slack refuses for good, and records a mail that will never send as failed", async () => {
    const ana = await person("ana@string.example");
    const maya = await person("maya@string.example");
    slack.overrides.set("chat.postMessage", { ok: false, error: "channel_not_found" });
    await share(ana, (await publish(ana, "private", "One")).id, maya.email);
    await run();
    expect(mailer.sent.map((mail) => [mail.to, mail.subject])).toEqual([["maya@string.example", "ana shared “One” with you as viewer"]]);
    mailer.failWith = new MailError("Resend answered 422: invalid to", true);
    await share(ana, (await publish(ana, "private", "Two")).id, maya.email);
    await run();
    expect((await outbox()).map((row) => [row.status, row.reason])).toEqual([
      ["sent", null],
      ["failed", "Resend answered 422: invalid to"]
    ]);
  });

  test("runs at the same moment send each notification once", async () => {
    const ana = await person("ana@string.example");
    const maya = await person("maya@string.example");
    await share(ana, (await publish(ana, "private")).id, maya.email);
    await Promise.all([run(), run(), run()]);
    expect(posted()).toHaveLength(1);
  });

  test("starts after the newest event, so nothing from before the migration is sent, and reads on without queueing while nothing can be sent", async () => {
    setUp({}, "0024_notifications.sql");
    const ana = await person("ana@string.example");
    const maya = await person("maya@string.example");
    await share(ana, (await publish(ana, "private", "Old")).id, maya.email);
    await applyMigrationTo(env.STORE, "0024_notifications.sql");
    expect(await run()).toMatchObject({ queued: 0, sent: 0 });

    const silent = { ...assertConfig(env), slack: null, mailer: null };
    await share(ana, (await publish(ana, "private", "Unsent")).id, maya.email);
    expect(await run(new Date(), silent)).toEqual({ skipped: "no Slack app and no mail", pruned: 0 });
    await share(ana, (await publish(ana, "private", "New")).id, maya.email);
    await run();
    expect(posted().map((message) => message.text)).toEqual(["ana shared “New” with you as viewer"]);
  });
});

describe("shares about to expire", () => {
  test("warn a page's owner of its link and a person of their access two days ahead, once, and not a share made that short", async () => {
    const ana = await person("ana@string.example");
    const maya = await person("maya@string.example");
    const { id } = await publish(ana, "public", "Launch");
    const soon = new Date(Date.now() + DAY).toISOString();
    const [link] = (await tool(ana.key, "list_share_links", { artifact_id: id })).links;
    await tool(ana.key, "update_share_link", { link_id: link.id, expires_at: soon });
    const shortLived = (await publish(ana, "private", "Brief")).id;
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: shortLived, principal: { email: maya.email }, role: "viewer", expires_at: soon });
    const longLived = (await publish(ana, "private", "Long")).id;
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: longLived, principal: { email: maya.email }, role: "viewer", expires_at: soon });
    // The link and the second role were made long ago; the first role was made to last a day.
    const weekAgo = new Date(Date.now() - 7 * DAY).toISOString();
    await env.STORE.run("UPDATE share_links SET created_at = ? WHERE id = ?", [weekAgo, link.id]);
    await env.STORE.run("UPDATE grants SET created_at = ? WHERE resource_id = ?", [weekAgo, longLived]);

    expect(await run()).toMatchObject({ expiring: 2 });
    const when = `${soon.slice(0, 16).replace("T", " ")} UTC`;
    expect(posted().map((message) => [message.channel, message.text])).toEqual(
      expect.arrayContaining([
        ["U_ANA", `The share link of “Launch” expires ${when}`],
        ["U_MAYA", `Your access to “Long” ends ${when}`]
      ])
    );
    expect(posted().filter((message) => String(message.text).startsWith("The share link") || String(message.text).startsWith("Your access"))).toHaveLength(2);
    expect(await run()).toMatchObject({ expiring: 0 });
    expect((await outbox()).filter((row) => row.kind === "expiring").map((row) => row.status).sort()).toEqual(["sent", "sent", "skipped"]);
  });
});
