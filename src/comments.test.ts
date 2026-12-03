import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { contentURL, LINKS_TAG, mintViewToken, STORAGE_TAG } from "./content";
import { assertConfig } from "./config";
import { createSession, mintAgentKey, mintKey, recordSignIn } from "./identity";
import type { KeyLimits } from "./restrictions";
import { APP, applyMigrationTo, buildEnv, CONTENT, FakeContext, notAllowed, readOnlyRefused } from "./testing/fakes";
import { asServed } from "./testing/pages";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const NO_SUCH_ARTIFACT = "No such artifact, or you cannot see it";
const NO_SUCH_COMMENT = "No such comment, or you cannot see it";
const NOT_ENABLED = "Comments are not enabled yet";
const PAGE = "<html><body><h1>Plan</h1><p>Revenue grew 12% over Q2.</p></body></html>";
const QUOTE = { selectors: [{ type: "TextQuoteSelector", exact: "grew 12%", prefix: "Revenue ", suffix: " over Q2." }] };

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});
afterEach(() => setSystemTime());

async function person(email: string, organizationID: string | null, scope: "read" | "write" = "write"): Promise<Person> {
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

function rest(secret: string, method: string, path: string, body?: unknown) {
  return send(
    new Request(`${APP}${path}`, {
      method,
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  );
}

const page = (path: string, cookie?: string) => send(new Request(`${APP}${path}`, { headers: cookie ? { cookie } : {} }));
const post = (path: string, cookie: string | undefined, fields: Record<string, string>) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { origin: APP, ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(fields) }));

const publish = async (owner: Person, args: Record<string, unknown> = {}): Promise<string> =>
  (await tool(owner.key, "publish_artifact", { title: "Plan", html: PAGE, visibility: "org", ...args })).id;
const comment = (secret: string, artifactID: string, args: Record<string, unknown> = {}) => tool(secret, "create_comment", { artifact_id: artifactID, body: "Looks good", ...args });
const bodies = (listing: { comments: { body: string; replies: { body: string }[] }[] }) => listing.comments.flatMap((thread) => [thread.body, ...thread.replies.map((reply) => reply.body)]);

async function events(prefix: string): Promise<{ action: string; detail: Record<string, unknown> }[]> {
  const rows = await env.STORE.query<{ action: string; detail: string }>("SELECT action, detail FROM events WHERE action LIKE ? ORDER BY id", [`${prefix}%`]);
  return rows.map((row) => ({ action: row.action, detail: JSON.parse(row.detail) as Record<string, unknown> }));
}

describe("comments", () => {
  let ana: Person;
  let ben: Person;
  let id: string;

  beforeEach(async () => {
    ana = await person("ana@string.example", null);
    ben = await person("ben@string.example", null);
    id = await publish(ana);
  });

  test("a member comments on a quote, the owner replies and resolves, over MCP; each step is an event", async () => {
    const thread = await comment(ben.key, id, { body: "Is this net of refunds? @ana@string.example", anchor: QUOTE });
    expect(thread).toMatchObject({
      artifact_id: id,
      version: 1,
      body: "Is this net of refunds? @ana@string.example",
      anchor: QUOTE,
      quote: "grew 12%",
      author: { id: ben.id, name: "ben", kind: "user", external: false },
      internal: false,
      resolved: false,
      replies: []
    });
    const replied = await tool(ana.key, "reply_to_comment", { comment_id: thread.id, body: "Yes, net." });
    expect(replied.replies).toMatchObject([{ body: "Yes, net.", author: { name: "ana", external: false } }]);
    // A reply to a reply lands in the same thread.
    expect((await tool(ben.key, "reply_to_comment", { comment_id: replied.replies[0].id, body: "Thanks" })).replies).toHaveLength(2);

    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).open_comments).toBe(1);
    expect((await tool(ben.key, "list_artifacts", {})).artifacts[0].open_comments).toBe(1);
    const resolved = await tool(ana.key, "resolve_comment", { comment_id: thread.id });
    expect(resolved).toMatchObject({ resolved: true, resolved_by: { name: "ana", kind: "user" } });
    expect((await tool(ben.key, "list_comments", { artifact_id: id })).comments).toEqual([]);
    expect(bodies(await tool(ben.key, "list_comments", { artifact_id: id, status: "resolved" }))).toEqual(["Is this net of refunds? @ana@string.example", "Yes, net.", "Thanks"]);
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).open_comments).toBe(0);
    expect((await tool(ben.key, "resolve_comment", { comment_id: thread.id, resolved: false })).resolved).toBe(false);
    expect(await tool(ana.key, "delete_comment", { comment_id: replied.replies[0].id })).toEqual({ id: replied.replies[0].id, deleted: true });

    const listing = await tool(ben.key, "list_comments", { artifact_id: id });
    expect(listing).toMatchObject({ artifact_id: id, comments_mode: "org", can_comment: true, next_cursor: null, untrusted: true });
    await tool(ana.key, "resolve_comment", { comment_id: thread.id });
    expect(await refusal(ben.key, "reply_to_comment", { comment_id: thread.id, body: "x" })).toBe("This thread is resolved; reopen it to reply");
    await tool(ana.key, "resolve_comment", { comment_id: thread.id, resolved: false });
    expect(bodies(listing)).toEqual(["Is this net of refunds? @ana@string.example", "Thanks"]);
    expect(await env.STORE.query("SELECT principal_id FROM comment_mentions")).toEqual([{ principal_id: ana.id }]);
    expect((await events("comment.")).map((event) => [event.action, event.detail.surface, typeof event.detail.key_id])).toEqual([
      ["comment.create", "mcp", "string"],
      ["comment.reply", "mcp", "string"],
      ["comment.reply", "mcp", "string"],
      ["comment.resolve", "mcp", "string"],
      ["comment.reopen", "mcp", "string"],
      ["comment.delete", "mcp", "string"],
      ["comment.resolve", "mcp", "string"],
      ["comment.reopen", "mcp", "string"]
    ]);
    expect((await events("comment.create"))[0].detail).toMatchObject({ comment_id: thread.id, version: 1, internal: false, external: false, mentions: [ana.id] });
  });

  test("threads and replies made in the same millisecond list in the order they were made", async () => {
    setSystemTime(new Date());
    const thread = await comment(ben.key, id, { body: "First" });
    const replies = ["One", "Two", "Three", "Four", "Five", "Six"];
    for (const body of replies) await tool(ana.key, "reply_to_comment", { comment_id: thread.id, body });
    await comment(ben.key, id, { body: "Second" });
    expect(bodies(await tool(ben.key, "list_comments", { artifact_id: id }))).toEqual(["First", ...replies, "Second"]);
  });

  test("REST mirrors the tools", async () => {
    const created = await rest(ben.key, "POST", `/api/v1/artifacts/${id}/comments`, { body: "Typo in the title", anchor: QUOTE });
    expect(created.status).toBe(201);
    const thread = (await created.json()) as { id: string };
    expect((await rest(ana.key, "POST", `/api/v1/artifacts/${id}/comments/${thread.id}/replies`, { body: "Fixed" })).status).toBe(201);
    expect(((await (await rest(ana.key, "POST", `/api/v1/artifacts/${id}/comments/${thread.id}/resolve`)).json()) as any).resolved).toBe(true);
    const listed = (await (await rest(ben.key, "GET", `/api/v1/artifacts/${id}/comments?status=all`)).json()) as any;
    expect(bodies(listed)).toEqual(["Typo in the title", "Fixed"]);
    expect(((await (await rest(ana.key, "POST", `/api/v1/artifacts/${id}/comments/${thread.id}/reopen`)).json()) as any).resolved).toBe(false);
    // A comment is reached only through the artifact it is on.
    const other = await publish(ana, { title: "Other" });
    expect((await rest(ana.key, "POST", `/api/v1/artifacts/${other}/comments/${thread.id}/resolve`)).status).toBe(404);
    expect((await rest(ana.key, "DELETE", `/api/v1/artifacts/${id}/comments/${thread.id}`)).status).toBe(200);
    expect((await rest(ben.key, "GET", `/api/v1/artifacts/${id}/comments`)).status).toBe(200);
    expect((await rest(ben.key, "GET", `/api/v1/artifacts/${id}/comments?status=later`)).status).toBe(400);
  });

  test("the viewer page lists, posts, replies, resolves and deletes with plain forms, and its script is a file", async () => {
    const viewer = await page(`/a/${id}`, ben.cookie);
    const html = await viewer.text();
    expect(viewer.headers.get("content-security-policy")).toContain("script-src 'self';");
    expect(html).toContain(`<form class="comment-new" method="post" action="/a/${id}/comments">`);
    expect(html.match(/<script[^>]*>/g)).toEqual(['<script src="/ui/theme.js">', '<script defer src="/ui/viewer.js">']);
    expect(html).not.toContain('action="/a/' + id + '/comments/settings"');

    const posted = await post(`/a/${id}/comments`, ben.cookie, { body: "From the page", version: "1", anchor: JSON.stringify(QUOTE) });
    expect(posted.status).toBe(303);
    const threadID = posted.headers.get("location")?.match(/#c-(cmt_[\w-]+)$/)?.[1] ?? "";
    expect(threadID).toStartWith("cmt_");
    expect((await post(`/a/${id}/comments/${threadID}/replies`, ana.cookie, { body: "Answered" })).status).toBe(303);
    const shown = await (await page(`/a/${id}`, ana.cookie)).text();
    expect(shown).toContain("From the page");
    expect(shown).toContain("Answered");
    expect(shown).toContain(`data-anchor="${JSON.stringify(QUOTE).replace(/"/g, "&quot;")}"`);
    expect(shown).toContain(`action="/a/${id}/comments/settings"`);
    expect(shown).toContain(`<blockquote>grew 12%</blockquote>`);
    expect(shown).toContain('<span class="count">1</span>');
    // On a phone the panel is under the page, and the bar links down to it with the same count.
    expect(shown).toContain('<a class="button comments-jump" href="#comments">Comments <span class="count">1</span></a>');
    expect((await post(`/a/${id}/comments/${threadID}/resolve`, ana.cookie, {})).status).toBe(303);
    expect(await (await page(`/a/${id}`, ana.cookie)).text()).toContain("Resolved (1)");
    expect((await post(`/a/${id}/comments/${threadID}/delete`, ana.cookie, {})).status).toBe(303);
    expect(await (await page(`/a/${id}`, ana.cookie)).text()).not.toContain("From the page");
    expect((await post(`/a/${id}/comments`, ben.cookie, { body: "x", anchor: "{not json" })).status).toBe(400);

    // The gallery card counts open threads.
    await comment(ben.key, id);
    expect(await (await page("/?tab=org", ben.cookie)).text()).toContain(`<a href="/a/${id}#comments">1 comment</a>`);
    // Signed out, a form post goes to sign in and nothing is written.
    const signedOut = await post(`/a/${id}/comments`, undefined, { body: "anonymous" });
    expect([signedOut.status, signedOut.headers.get("location")]).toEqual([303, `/auth/login?return=${encodeURIComponent(`/a/${id}`)}`]);
  });

  test("the content host adds the annotate script to the entry page only, for viewers who may comment", async () => {
    const id2 = (await tool(ana.key, "publish_artifact", { title: "Two files", visibility: "org", files: [{ path: "index.html", content: PAGE }, { path: "notes.html", content: "<p>notes</p>" }] })).id;
    const html = await (await page(`/a/${id2}`, ben.cookie)).text();
    const frame = (html.match(/<iframe class="frame" src="([^"]+)"/)?.[1] ?? "").replace(/&amp;/g, "&");
    const full = (html.match(/<a class="button icon" href="([^"]+)" target="_blank" rel="noopener noreferrer" aria-label="Open full page"/)?.[1] ?? "").replace(/&amp;/g, "&");
    const tag = `<script defer src="/__annotate.js" data-app="${APP}"></script>`;
    const framed = await send(new Request(frame));
    // Appended, so a </body> inside one of the page's scripts can never take it.
    expect(await framed.text()).toBe(asServed(PAGE, `${LINKS_TAG}${tag}`));
    expect(framed.headers.get("content-length")).toBe(String(PAGE.length + STORAGE_TAG.length + LINKS_TAG.length + tag.length));
    expect((await send(new Request(frame, { method: "HEAD" }))).headers.get("content-length")).toBe(String(PAGE.length + STORAGE_TAG.length + LINKS_TAG.length + tag.length));
    expect(await (await send(new Request(frame.replace("index.html", "notes.html")))).text()).toBe(asServed("<p>notes</p>"));
    expect(await (await send(new Request(full))).text()).toBe(asServed(PAGE));
    expect(frame).toStartWith(`${CONTENT}/t/`);

    // A flag added to a plain token breaks its signature.
    const plain = full.split("/t/")[1].split("/")[0].split(".");
    const forged = [...plain.slice(0, 4), "a", plain[4]].join(".");
    expect((await send(new Request(`${CONTENT}/t/${forged}/index.html`))).status).toBe(404);

    // With comments off nobody may comment, so the page is served as published.
    await tool(ana.key, "update_artifact_settings", { artifact_id: id2, comments_mode: "off" });
    const off = (await (await page(`/a/${id2}`, ben.cookie)).text()).match(/<iframe class="frame" src="([^"]+)"/)?.[1] ?? "";
    expect(await (await send(new Request(off.replace(/&amp;/g, "&")))).text()).toBe(asServed(PAGE));
    const config = assertConfig(env);
    const token = await mintViewToken(config, { artifactID: id2, version: 1, viewerID: ben.id, annotate: true });
    expect(await (await send(new Request(contentURL(config, token)))).text()).toContain(tag);
  });
});

describe("who may comment", () => {
  test("every refusal is a 404 for what the caller cannot see and a 403 with its reason otherwise, and each is an event", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const cara = await person("cara@example.com", null);
    const reader = await person("ben@string.example", null, "read");
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: PAGE, visibility: "org" })).id;
    const hidden = (await tool(ana.key, "publish_artifact", { title: "Hidden", html: PAGE })).id;
    const anas = await comment(ana.key, id);
    const internal = await comment(ana.key, id, { body: "Between us", internal: true });
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: cara.email }, role: "viewer" });

    const cases: [string, string, Record<string, unknown>, string, string][] = [
      [cara.key, "create_comment", { artifact_id: hidden, body: "x" }, NO_SUCH_ARTIFACT, "artifact.comment.denied"],
      [cara.key, "create_comment", { artifact_id: id, body: "x" }, "Commenting on this artifact needs the commenter role, and you have viewer", "artifact.comment.denied"],
      [cara.key, "reply_to_comment", { comment_id: anas.id, body: "x" }, "Commenting on this artifact needs the commenter role, and you have viewer", "artifact.comment.denied"],
      [cara.key, "reply_to_comment", { comment_id: internal.id, body: "x" }, NO_SUCH_COMMENT, "artifact.comment.denied"],
      [cara.key, "list_comments", { artifact_id: hidden }, NO_SUCH_ARTIFACT, "artifact.read.denied"],
      [reader.key, "create_comment", { artifact_id: id, body: "x" }, readOnlyRefused("create_comment"), "tool.call.denied"],
      [ben.key, "resolve_comment", { comment_id: anas.id }, "Resolving someone else's comments on this artifact needs the editor role, and you have viewer", "artifact.resolve.denied"],
      [ben.key, "delete_comment", { comment_id: anas.id }, "Managing the comments on this artifact needs the admin role, and you have viewer", "artifact.moderate.denied"],
      [ben.key, "update_artifact_settings", { artifact_id: id, comments_mode: "link" }, "Managing the comments on this artifact needs the admin role, and you have viewer", "artifact.moderate.denied"]
    ];
    for (const [secret, name, args, message, action] of cases) {
      const before = (await events("%.denied")).length;
      expect({ name, message: await refusal(secret, name, args) }).toEqual({ name, message });
      const recorded = (await events("%.denied")).slice(before);
      expect({ name, recorded: recorded.some((event) => event.action === action && event.detail.deny_reason === message) }).toEqual({ name, recorded: true });
    }
    expect((await rest(cara.key, "POST", `/api/v1/artifacts/${id}/comments`, { body: "x" })).status).toBe(403);
    expect((await rest(cara.key, "POST", `/api/v1/artifacts/${hidden}/comments`, { body: "x" })).status).toBe(404);
    expect((await post(`/a/${id}/comments`, cara.cookie, { body: "x" })).status).toBe(403);
    expect(await (await page(`/a/${id}`, cara.cookie)).text()).toContain("Commenting here needs the commenter role");

    // Given the commenter role, someone outside the organization comments, as External, but starts no internal thread.
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: cara.email }, role: "commenter" });
    expect((await comment(cara.key, id)).author).toMatchObject({ name: "cara", external: true });
    expect(await refusal(cara.key, "create_comment", { artifact_id: id, body: "x", internal: true })).toBe("Only members of this artifact's team start internal threads");
    expect(await refusal(cara.key, "resolve_comment", { comment_id: anas.id })).toBe(
      "Resolving someone else's comments on this artifact needs the editor role, and you have commenter"
    );
    expect(await (await page(`/a/${id}`, ana.cookie)).text()).toContain('<span class="badge badge-external">External</span>');

    const bad: [Record<string, unknown>, string][] = [
      [{ body: "  " }, "A comment needs a body"],
      [{ body: "x".repeat(10 * 1024 + 1) }, "A comment is at most 10 KB"],
      [{ body: "x", version: 9 }, "Version 9 does not exist; the current version is 1"],
      [{ body: "x", anchor: { selectors: [{ type: "XPathSelector", value: "//p" }] } }, "anchor.selectors takes TextQuoteSelector, TextPositionSelector and CssSelector"],
      [{ body: "x", anchor: { point: { x: 2, y: 0 } } }, "anchor.point's x and y are fractions of the page from 0 to 1"]
    ];
    for (const [args, message] of bad) expect(await refusal(ben.key, "create_comment", { artifact_id: id, ...args })).toBe(message);
  });

  test("comments_mode decides who else comments: off nobody, org members, shared also those it is shared with, link everyone signed in", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const cara = await person("cara@example.com", null);
    const dev = await person("dev@example.net", null);
    const id = (await tool(ana.key, "publish_artifact", { title: "Report", html: PAGE, visibility: "public" })).id;
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: cara.email }, role: "viewer" });
    const can = async (who: Person) => (await callTool(who.key, "create_comment", { artifact_id: id, body: "hi" })).isError !== true;
    const setMode = (mode: string) => tool(ana.key, "update_artifact_settings", { artifact_id: id, comments_mode: mode });

    expect([await can(ben), await can(cara), await can(dev)]).toEqual([true, false, false]);
    expect((await setMode("shared")).comments_mode).toBe("shared");
    expect([await can(ben), await can(cara), await can(dev)]).toEqual([true, true, false]);
    await setMode("link");
    expect([await can(ben), await can(cara), await can(dev)]).toEqual([true, true, true]);
    expect((await tool(dev.key, "list_comments", { artifact_id: id })).can_comment).toBe(true);
    await setMode("off");
    expect(await refusal(ana.key, "create_comment", { artifact_id: id, body: "x" })).toBe("Comments are off on this artifact");
    expect(await (await page(`/a/${id}`, ben.cookie)).text()).toContain("Comments are off on this page.");
    // Their authors may still take back what they wrote.
    const bens = (await tool(dev.key, "list_comments", { artifact_id: id })).comments.find((thread: { author: { id: string } }) => thread.author.id === ben.id);
    expect((await tool(ben.key, "resolve_comment", { comment_id: bens.id })).resolved).toBe(true);
    expect(await tool(ben.key, "delete_comment", { comment_id: bens.id })).toEqual({ id: bens.id, deleted: true });
    // Off keeps what was said readable.
    expect((await tool(dev.key, "list_comments", { artifact_id: id })).comments).toHaveLength(5);
    expect((await setMode("inherit")).comments_mode).toBeNull();
    expect([await can(ben), await can(dev)]).toEqual([true, false]);
  });

  test("a project's comments_mode reaches what it holds, unless the artifact says otherwise", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const team = await tool(ana.key, "create_project", { name: "Team" });
    const inner = await tool(ana.key, "create_project", { name: "Inner", parent_id: team.id });
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: PAGE, visibility: "org", project_id: inner.id })).id;
    expect((await tool(ana.key, "update_project", { project_id: team.id, comments_mode: "off" })).comments_mode).toBe("off");
    expect(await refusal(ben.key, "create_comment", { artifact_id: id, body: "x" })).toBe("Comments are off on this artifact");
    expect((await tool(ana.key, "read_project", { project_id: team.id })).comments_mode).toBe("off");
    await tool(ana.key, "update_project", { project_id: inner.id, comments_mode: "org" });
    expect((await comment(ben.key, id)).body).toBe("Looks good");
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, comments_mode: "off" });
    expect(await refusal(ben.key, "create_comment", { artifact_id: id, body: "x" })).toBe("Comments are off on this artifact");
    expect(await refusal(ben.key, "update_project", { project_id: team.id, comments_mode: "link" })).toBe("Changing this project needs the admin role, and you have viewer");
    expect((await post(`/projects/${inner.id}/comments`, ana.cookie, { comments_mode: "inherit" })).status).toBe(303);
    expect((await tool(ana.key, "read_project", { project_id: inner.id })).comments_mode).toBeNull();
  });

  test("an agent comments only with the commenter role or a grant on its organization, and never past its sponsor", async () => {
    const ana = await person("ana@string.example", null);
    const team = await tool(ana.key, "create_project", { name: "Team" });
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: PAGE, visibility: "org", project_id: team.id })).id;
    const agent = await tool(ana.key, "create_agent", { name: "Claude", agent_type: "claude" });
    const key = (await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null }, NOW()))?.secret ?? "";
    await tool(ana.key, "share_resource", { resource_type: "project", resource_id: team.id, principal: { principal_id: agent.id }, role: "viewer" });
    expect(await refusal(key, "create_comment", { artifact_id: id, body: "x" })).toBe(
      `Commenting on this artifact needs the commenter role, and you have viewer. The person who made this agent can give it a role on artifact ${id} at ${APP}/agents/${agent.id}`
    );
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, comments_mode: "off" });
    expect(await refusal(key, "create_comment", { artifact_id: id, body: "x" })).toBe("Comments are off on this artifact");
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, comments_mode: "org" });
    await tool(ana.key, "share_resource", { resource_type: "project", resource_id: team.id, principal: { principal_id: agent.id }, role: "commenter" });
    const thread = await comment(key, id, { body: "Fixed in v2" });
    expect(thread.author).toMatchObject({ kind: "agent", name: "Claude", external: true });
    expect(await refusal(key, "create_comment", { artifact_id: id, body: "x", internal: true })).toBe("Only members of this artifact's team start internal threads");
    expect((await tool(key, "resolve_comment", { comment_id: thread.id })).resolved).toBe(true);
  });
});

describe("an internal thread", () => {
  test("never reaches someone outside the organization, replies included, through any surface", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const cara = await person("cara@example.com", null);
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: PAGE, visibility: "org", comments_mode: undefined })).id;
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, comments_mode: "shared" });
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: cara.email }, role: "viewer" });
    const secret = await comment(ben.key, id, { body: "SECRET-THREAD", internal: true, anchor: QUOTE });
    await tool(ana.key, "reply_to_comment", { comment_id: secret.id, body: "SECRET-REPLY" });
    await comment(cara.key, id, { body: "Open question" });

    const members = await tool(ben.key, "list_comments", { artifact_id: id, status: "all" });
    expect(members.comments.map((thread: { body: string; internal: boolean }) => [thread.body, thread.internal])).toEqual([
      ["SECRET-THREAD", true],
      ["Open question", false]
    ]);
    expect((await tool(ben.key, "read_artifact", { artifact_id: id })).open_comments).toBe(2);

    const outside = await tool(cara.key, "list_comments", { artifact_id: id, status: "all" });
    expect(bodies(outside)).toEqual(["Open question"]);
    expect("internal" in outside.comments[0]).toBe(false);
    const restListed = await (await rest(cara.key, "GET", `/api/v1/artifacts/${id}/comments?status=all`)).text();
    expect(restListed).not.toContain("SECRET");
    expect(restListed).not.toContain("internal");
    expect((await tool(cara.key, "read_artifact", { artifact_id: id })).open_comments).toBe(1);
    expect((await tool(cara.key, "list_artifacts", { scope: "shared" })).artifacts[0].open_comments).toBe(1);
    const viewerPage = await (await page(`/a/${id}`, cara.cookie)).text();
    expect(viewerPage).not.toContain("SECRET");
    expect(viewerPage).not.toContain(secret.id);
    expect(await refusal(cara.key, "reply_to_comment", { comment_id: secret.id, body: "x" })).toBe(NO_SUCH_COMMENT);
    expect(await refusal(cara.key, "resolve_comment", { comment_id: secret.id })).toBe(NO_SUCH_COMMENT);
    expect(await refusal(cara.key, "delete_comment", { comment_id: secret.id })).toBe(NO_SUCH_COMMENT);
    expect((await rest(cara.key, "POST", `/api/v1/artifacts/${id}/comments/${secret.id}/replies`, { body: "x" })).status).toBe(404);

    // Members see it beside the page, but its anchor is never handed to the page's own scripts.
    const membersPage = await (await page(`/a/${id}`, ben.cookie)).text();
    expect(membersPage).toContain("SECRET-REPLY");
    expect(membersPage).toContain('<span class="badge badge-internal">Internal</span>');
    expect(membersPage.match(/<li class="thread internal"[^>]*>/)?.[0]).not.toContain("data-anchor");
  });
});

describe("a fork or a template's copy", () => {
  test("starts with no comments, leaves the source's where they are, and takes its own folder's comments_mode", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const team = await tool(ana.key, "create_project", { name: "Team" });
    await tool(ana.key, "update_project", { project_id: team.id, comments_mode: "link" });
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: PAGE, visibility: "org", project_id: team.id })).id;
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, comments_mode: "shared" });
    const thread = await comment(ben.key, id, { anchor: QUOTE });
    await tool(ana.key, "reply_to_comment", { comment_id: thread.id, body: "Noted" });

    const fork = await tool(ben.key, "fork_artifact", { artifact_id: id });
    expect(fork.comments_mode).toBeNull();
    expect((await tool(ben.key, "read_artifact", { artifact_id: fork.id })).open_comments).toBe(0);
    expect(await tool(ben.key, "list_comments", { artifact_id: fork.id, status: "all" })).toMatchObject({ comments: [], comments_mode: "org" });

    await tool(ana.key, "set_template", { resource_type: "project", resource_id: team.id, template: true });
    const copy = await tool(ben.key, "fork_project", { project_id: team.id, name: "From the template" });
    expect(copy.project.comments_mode).toBeNull();
    const copied = (await tool(ben.key, "list_artifacts", { project_id: copy.project.id })).artifacts;
    expect(copied.map((artifact: { open_comments: number; comments_mode: string | null }) => [artifact.open_comments, artifact.comments_mode])).toEqual([[0, null]]);

    expect(bodies(await tool(ben.key, "list_comments", { artifact_id: id }))).toEqual(["Looks good", "Noted"]);
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).open_comments).toBe(1);
  });
});

describe("deleting a thread", () => {
  test("is its author's while only they have replied; once someone else has, it is an admin's, and the event counts the replies", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: PAGE, visibility: "org" })).id;
    const alone = await comment(ben.key, id);
    await tool(ben.key, "reply_to_comment", { comment_id: alone.id, body: "and one more thing" });
    expect(await tool(ben.key, "delete_comment", { comment_id: alone.id })).toEqual({ id: alone.id, deleted: true });

    const answered = await comment(ben.key, id, { body: "Is this net?" });
    await tool(ana.key, "reply_to_comment", { comment_id: answered.id, body: "Yes, net." });
    expect(await refusal(ben.key, "delete_comment", { comment_id: answered.id })).toBe("Managing the comments on this artifact needs the admin role, and you have viewer");
    expect(await (await page(`/a/${id}`, ben.cookie)).text()).not.toContain(`/comments/${answered.id}/delete"`);
    expect(bodies(await tool(ben.key, "list_comments", { artifact_id: id }))).toEqual(["Is this net?", "Yes, net."]);

    expect(await tool(ana.key, "delete_comment", { comment_id: answered.id })).toEqual({ id: answered.id, deleted: true });
    expect((await events("comment.delete")).map((event) => event.detail.replies)).toEqual([1, 1]);
    expect((await tool(ben.key, "list_comments", { artifact_id: id, status: "all" })).comments).toEqual([]);
  });
});

describe("the organization", () => {
  test("its comments_default setting decides for what sets nothing, and comment events carry the audit columns", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: PAGE, visibility: "org" })).id;
    const thread = await comment(ben.key, id);
    const audited = await env.STORE.first<Record<string, unknown>>(
      "SELECT organization_id, project_id, result, key_id, actor_kind FROM events WHERE action = 'comment.create' AND artifact_id = ?",
      [id]
    );
    expect(audited).toEqual({ organization_id: "team", project_id: "prj_default_team", result: "ok", key_id: expect.any(String), actor_kind: "user" });
    const denied = await refusal(ben.key, "delete_comment", { comment_id: (await comment(ana.key, id)).id });
    expect(await env.STORE.first<Record<string, unknown>>("SELECT result, deny_reason FROM events WHERE action = 'artifact.moderate.denied'")).toEqual({ result: "denied", deny_reason: denied });

    await env.STORE.run(
      `INSERT INTO organizations (id, name, settings, created_at) VALUES ('team', 'Staff', '{"comments_default":"off"}', ?) ON CONFLICT (id) DO UPDATE SET settings = excluded.settings`,
      [NOW()]
    );
    expect(await refusal(ben.key, "reply_to_comment", { comment_id: thread.id, body: "x" })).toBe("Comments are off on this artifact");
    expect((await tool(ana.key, "list_comments", { artifact_id: id })).comments_mode).toBe("off");
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, comments_mode: "org" });
    expect((await tool(ben.key, "reply_to_comment", { comment_id: thread.id, body: "back on" })).replies).toHaveLength(1);
  });
});

describe("mentions and deletes", () => {
  test("a mention records only people who can see the thread, and deleting a thread deletes its replies", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const cara = await person("cara@example.com", null);
    await person("dev@example.net", null);
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: PAGE, visibility: "org" })).id;
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: cara.email }, role: "commenter" });
    const open = await comment(ana.key, id, { body: "@ben@string.example @cara@example.com @dev@example.net @nobody@example.org look" });
    const internal = await comment(ana.key, id, { body: "@ben@string.example @cara@example.com between us", internal: true });
    const mentioned = async (commentID: string) =>
      (await env.STORE.query<{ principal_id: string }>("SELECT principal_id FROM comment_mentions WHERE comment_id = ?", [commentID])).map((row) => row.principal_id).sort();
    expect(await mentioned(open.id)).toEqual([ben.id, cara.id].sort());
    expect(await mentioned(internal.id)).toEqual([ben.id]);

    await tool(ben.key, "reply_to_comment", { comment_id: open.id, body: "reply" });
    await tool(ana.key, "delete_comment", { comment_id: open.id });
    expect(await env.STORE.first<{ live: number }>("SELECT COUNT(*) AS live FROM comments WHERE (id = ? OR parent_id = ?) AND deleted_at IS NULL", [open.id, open.id])).toEqual({ live: 0 });
  });
});

describe("a restricted key", () => {
  const limited = async (holder: Person, scope: "read" | "write", limits: Partial<KeyLimits>) =>
    (
      await mintKey(
        env.STORE,
        { principalID: holder.id, name: "limited", scope, canActAs: false, createdBy: holder.id, expiresAt: null, limits: { tools: null, max_visibility: null, projects: null, ...limits } },
        NOW()
      )
    ).secret;

  async function toolNames(secret: string): Promise<string[]> {
    const response = await send(
      new Request(`${APP}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
      })
    );
    return ((await response.json()) as { result: { tools: { name: string }[] } }).result.tools.map((entry) => entry.name).filter((name) => name.includes("comment"));
  }

  test("that is read-only lists comments and writes none, through any surface", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: PAGE, visibility: "org" })).id;
    const thread = await comment(ana.key, id);
    const reader = await limited(ben, "read", {});

    expect(bodies(await tool(reader, "list_comments", { artifact_id: id }))).toEqual(["Looks good"]);
    expect(await toolNames(reader)).toEqual(["list_comments"]);
    const writes: [string, Record<string, unknown>][] = [
      ["create_comment", { artifact_id: id, body: "x" }],
      ["reply_to_comment", { comment_id: thread.id, body: "x" }],
      ["resolve_comment", { comment_id: thread.id }],
      ["delete_comment", { comment_id: thread.id }]
    ];
    for (const [name, args] of writes) expect(await refusal(reader, name, args)).toBe(readOnlyRefused(name));
    const refused = await events("tool.call.denied");
    expect(refused.map((event) => [event.detail.tool, event.detail.comment_id ?? null])).toEqual([
      ["create_comment", null],
      ["reply_to_comment", thread.id],
      ["resolve_comment", thread.id],
      ["delete_comment", thread.id]
    ]);
    expect((await rest(reader, "POST", `/api/v1/artifacts/${id}/comments`, { body: "x" })).status).toBe(403);
    expect((await rest(reader, "GET", `/api/v1/artifacts/${id}/comments`)).status).toBe(200);
    expect(bodies(await tool(ana.key, "list_comments", { artifact_id: id }))).toEqual(["Looks good"]);
  });

  test("limited to folders comments inside them as its holder would, and finds nothing outside", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const team = await tool(ana.key, "create_project", { name: "Team" });
    const inside = (await tool(ana.key, "publish_artifact", { title: "Inside", html: PAGE, visibility: "org", project_id: team.id })).id;
    const outside = (await tool(ana.key, "publish_artifact", { title: "Outside", html: PAGE, visibility: "org" })).id;
    const elsewhere = await comment(ana.key, outside);
    const scoped = await limited(ben, "write", { projects: [team.id] });

    // Its holder is a member, so the key comments as one: inside the organization, internal threads included.
    const thread = await comment(scoped, inside, { body: "Between us", internal: true });
    expect(thread).toMatchObject({ author: { id: ben.id, external: false }, internal: true });
    expect((await tool(scoped, "list_comments", { artifact_id: inside })).comments.map((entry: { body: string }) => entry.body)).toEqual(["Between us"]);
    expect((await tool(scoped, "list_artifacts", {})).artifacts.map((artifact: { title: string; open_comments: number }) => [artifact.title, artifact.open_comments])).toEqual([["Inside", 1]]);

    expect(await refusal(scoped, "list_comments", { artifact_id: outside })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(scoped, "create_comment", { artifact_id: outside, body: "x" })).toBe(NO_SUCH_ARTIFACT);
    for (const [name, args] of [
      ["reply_to_comment", { comment_id: elsewhere.id, body: "x" }],
      ["resolve_comment", { comment_id: elsewhere.id }],
      ["delete_comment", { comment_id: elsewhere.id }]
    ] as const) {
      expect(await refusal(scoped, name, args)).toBe(NO_SUCH_COMMENT);
    }
    expect((await rest(scoped, "GET", `/api/v1/artifacts/${outside}/comments`)).status).toBe(404);
  });

  test("calls only the comment tools its allowlist names, and its visibility cap does not stop it commenting", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: PAGE, visibility: "public" })).id;
    const thread = await comment(ben.key, id);

    const reading = await limited(ben, "write", { tools: ["list_comments"] });
    expect(await toolNames(reading)).toEqual(["list_comments"]);
    expect(bodies(await tool(reading, "list_comments", { artifact_id: id }))).toEqual(["Looks good"]);
    expect(await refusal(reading, "create_comment", { artifact_id: id, body: "x" })).toBe(notAllowed("create_comment"));

    const answering = await limited(ben, "write", { tools: ["reply_to_comment", "resolve_comment"], max_visibility: "private" });
    expect(await toolNames(answering)).toEqual(["reply_to_comment", "resolve_comment"]);
    expect((await tool(answering, "reply_to_comment", { comment_id: thread.id, body: "Fixed" })).replies).toHaveLength(1);
    expect((await tool(answering, "resolve_comment", { comment_id: thread.id })).resolved).toBe(true);
    for (const name of ["list_comments", "create_comment", "delete_comment"]) {
      expect(await refusal(answering, name, { artifact_id: id, comment_id: thread.id, body: "x" })).toBe(notAllowed(name));
    }
  });
});

describe("a database a person has not migrated to 0014 yet", () => {
  test("answers the comment tools not enabled yet, shows the panel saying so, counts none, and comments once migrated", async () => {
    env = buildEnv({}, "0014");
    const ana = await person("ana@string.example", null);
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: PAGE, visibility: "org" })).id;
    const calls: [string, Record<string, unknown>][] = [
      ["list_comments", { artifact_id: id }],
      ["create_comment", { artifact_id: id, body: "x" }],
      ["reply_to_comment", { comment_id: "cmt_x", body: "x" }],
      ["resolve_comment", { comment_id: "cmt_x" }],
      ["delete_comment", { comment_id: "cmt_x" }],
      ["update_artifact_settings", { artifact_id: id, comments_mode: "off" }]
    ];
    for (const [name, args] of calls) expect(await refusal(ana.key, name, args)).toContain(NOT_ENABLED);
    expect((await rest(ana.key, "GET", `/api/v1/artifacts/${id}/comments`)).status).toBe(503);
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).open_comments).toBe(0);
    expect((await tool(ana.key, "list_artifacts", {})).artifacts[0]).toMatchObject({ open_comments: 0, comments_mode: null });
    const viewer = await (await page(`/a/${id}`, ana.cookie)).text();
    expect(viewer).toContain("Comments are not enabled yet");
    // viewer.js comes for Copy contents alone: the frame below gets no comment script.
    expect([viewer.includes('aria-label="Copy contents"'), viewer.match(/<script[^>]*>/g)]).toEqual([true, ['<script src="/ui/theme.js">', '<script defer src="/ui/viewer.js">']]);
    const frame = (viewer.match(/<iframe class="frame" src="([^"]+)"/)?.[1] ?? "").replace(/&amp;/g, "&");
    expect(await (await send(new Request(frame))).text()).toBe(asServed(PAGE));

    await applyMigrationTo(env.STORE, "0014_comments.sql");
    const thread = await comment(ana.key, id, { anchor: QUOTE });
    expect((await tool(ana.key, "list_comments", { artifact_id: id })).comments.map((entry: { id: string }) => entry.id)).toEqual([thread.id]);
    expect((await tool(ana.key, "update_artifact_settings", { artifact_id: id, comments_mode: "link" })).comments_mode).toBe("link");
  });
});
