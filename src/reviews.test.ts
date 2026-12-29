import { beforeEach, describe, expect, test } from "bun:test";

import { assertKeyCaller, SESSION_COOKIE } from "./auth";
import { assertConfig } from "./config";
import { LINKS_TAG } from "./content";
import { sha256Hex } from "./crypto_helpers";
import { eventCursor } from "./cursor";
import { createService, createSession, mintAgentKey, mintKey, recordSignIn } from "./identity";
import { migrationNames } from "./migrate";
import type { KeyLimits, ReviewKind } from "./restrictions";
import { holdStatements } from "./reviews";
import { APP, applyMigrationTo, blobKeys, buildEnv, CONTENT, FakeContext, readOnlyRefused } from "./testing/fakes";
import { asServed } from "./testing/pages";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const NOT_ENABLED = "Reviews are not enabled yet: this server's database is waiting for migration 0023_review_requests.sql";
const NO_SUCH_REQUEST = "No such review request, or you cannot see it";
const NO_LIMITS: KeyLimits = { tools: null, max_visibility: null, projects: null };

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };
type Agent = { id: string; key: string };

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null, limits?: Partial<KeyLimits>): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const key = { principalID: user.id, name: "laptop", scope: "write" as const, canActAs: false, createdBy: user.id, expiresAt: null, ...(limits ? { limits: { ...NO_LIMITS, ...limits } } : {}) };
  return { id: user.id, email, cookie, key: (await mintKey(env.STORE, key, NOW())).secret };
}

/** Another key of `holder`'s, asking for `review`. */
async function keyOf(holder: Person, review: ReviewKind[], scope: "read" | "write" = "write"): Promise<string> {
  const key = { principalID: holder.id, name: "reviewed", scope, canActAs: false, createdBy: holder.id, expiresAt: null, limits: { ...NO_LIMITS, review } };
  return (await mintKey(env.STORE, key, NOW())).secret;
}

async function agentOf(sponsor: Person, name: string, review: ReviewKind[] = []): Promise<Agent> {
  const agent = await tool(sponsor.key, "create_agent", { name, agent_type: "claude" });
  const limits = review.length ? { limits: { ...NO_LIMITS, review } } : {};
  const minted = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "write", canActAs: false, createdBy: sponsor.id, expiresAt: null, ...limits }, NOW());
  if (!minted) throw new Error("no key minted");
  return { id: agent.id, key: minted.secret };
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

async function tool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<any> {
  const result = await callTool(secret, name, args, headers);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

async function refusal(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<string> {
  const result = await callTool(secret, name, args, headers);
  expect({ name, isError: result.isError }).toEqual({ name, isError: true });
  return result.content[0].text;
}

function rest(secret: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return send(
    new Request(`${APP}${path}`, {
      method,
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  );
}

const page = async (path: string, cookie: string) => send(new Request(`${APP}${path}`, { headers: { cookie } }));
const html = async (path: string, cookie: string) => (await page(path, cookie)).text();
const post = (path: string, cookie: string, fields: Record<string, string> | [string, string][]) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { cookie, origin: APP }, body: new URLSearchParams(fields) }));

const publish = (secret: string, args: Record<string, unknown>) => tool(secret, "publish_artifact", { html: "<p>page</p>", ...args });
const approve = (cookie: string, id: string, note = "") => post(`/reviews/${id}`, cookie, { decision: "approve", note });
const reject = (cookie: string, id: string, note = "") => post(`/reviews/${id}`, cookie, { decision: "reject", note });
const read = async (secret: string, id: string) => {
  const result = await tool(secret, "read_artifact", { artifact_id: id });
  return { ...result, version: result.version.version };
};

/** Makes `who` an admin of the staff organization, which a sign-in through the login provider would. */
async function admin(who: Person): Promise<void> {
  await env.STORE.run("INSERT INTO organizations (id, name, created_at) VALUES ('team', 'Staff', ?) ON CONFLICT (id) DO NOTHING", [NOW()]);
  await env.STORE.run("INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES ('team', ?, 'admin', ?) ON CONFLICT DO NOTHING", [who.id, NOW()]);
}
const actions = async (artifactID: string) =>
  (await env.STORE.query<{ action: string }>("SELECT action FROM events WHERE artifact_id = ? ORDER BY id", [artifactID])).map((row) => row.action);
const statusOf = async (id: string) => (await env.STORE.first<{ status: string }>("SELECT status FROM review_requests WHERE id = ?", [id]))?.status;

describe("a key that asks a person to review what it makes public", () => {
  test("publishes the page privately, asks for it to go public, and the person who made the agent approves it in the browser", async () => {
    const ana = await person("ana@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const writer = await agentOf(ana, "Writer", ["public"]);
    await tool(ana.key, "share_resource", { resource_type: "project", resource_id: reports.id, principal: { principal_id: writer.id }, role: "admin" });

    const result = await callTool(writer.key, "publish_artifact", { title: "Q3", html: "<p>Q3</p>", visibility: "public", project_id: reports.id });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toStartWith("Waiting for review: a person must approve this before it goes live (request rvw_");
    const held = result.structuredContent;
    expect([held.visibility, held.version, held.public_url]).toEqual(["private", 1, null]);
    expect(held.pending_review).toMatchObject({ status: "pending", change: "visibility", version: 1, visibility: "public", reasons: [{ kind: "public", by: "key", project_id: null }] });
    expect(held.pending_review.url).toBe(`${APP}/reviews/${held.pending_review.id}`);
    // Signed out, the page is still nobody's to open.
    expect((await send(new Request(`${APP}/a/${held.id}`))).status).toBe(302);

    const mine = await tool(writer.key, "list_review_requests", {});
    expect(mine.requests.map((request: any) => [request.id, request.status, request.can_decide, request.outdated])).toEqual([[held.pending_review.id, "pending", false, false]]);
    expect(await refusal(writer.key, "approve_review_request", { review_id: held.pending_review.id })).toBe("An agent cannot approve or reject a review request; a person does");

    const reviewing = await html("/?tab=reviews", ana.cookie);
    expect(reviewing).toContain(`<a href="/reviews/${held.pending_review.id}">Q3</a>`);
    expect(reviewing).toContain("Make v1 public");
    const detail = await html(`/reviews/${held.pending_review.id}`, ana.cookie);
    expect(detail).toContain('name="decision" value="approve"');
    expect(detail).toContain("its key: Public pages");
    expect(await html(`/a/${held.id}`, ana.cookie)).toContain(`href="/reviews/${held.pending_review.id}">Waiting for review</a>`);

    expect((await approve(ana.cookie, held.pending_review.id, "Fine to share")).status).toBe(303);
    const live = await read(ana.key, held.id);
    expect([live.visibility, live.version, live.public_url?.startsWith(`${APP}/s/`)]).toEqual(["public", 1, true]);
    expect((await send(new Request(`${APP}/a/${held.id}`))).status).toBe(200);
    const decided = await tool(writer.key, "get_review_request", { review_id: held.pending_review.id });
    expect([decided.status, decided.note, decided.decided_by.name, decided.can_decide]).toEqual(["approved", "Fine to share", "ana", false]);

    // Who approved is in the audit log beside the change it made, which is the agent's own.
    await admin(ana);
    const log = await tool(ana.key, "list_audit_events", { action: "review.*" });
    expect(log.events.map((event: any) => [event.action, event.actor.name, event.target?.name ?? null])).toEqual([
      ["review.approve", "ana", "Writer"],
      ["review.request", "Writer", "Writer"]
    ]);
    const settings = (await tool(ana.key, "list_audit_events", { action: "artifact.settings", artifact_id: held.id })).events;
    expect(settings.map((event: any) => [event.actor.name, event.detail.visibility])).toEqual([["Writer", "public"]]);

    // The agent learns the outcome from its feed without subscribing to anything.
    const feed = await tool(writer.key, "list_events", { since: eventCursor(0) });
    expect(feed.events.filter((event: any) => event.type.startsWith("review.")).map((event: any) => event.summary)).toEqual([
      "Writer asked to make “Q3” public",
      "ana approved making “Q3” public"
    ]);
  });

  test("a newer version of a public page needs an approval of its own, and an outdated request can only be rejected", async () => {
    const ana = await person("ana@string.example", null);
    const careful = await keyOf(ana, ["public"]);
    const page = await publish(ana.key, { title: "Board", visibility: "public" });
    const v2 = await tool(careful, "publish_artifact", { artifact_id: page.id, html: "<p>v2</p>", message: "second" });
    expect([v2.version, v2.visibility, v2.pending_review.change, v2.pending_review.version]).toEqual([1, "public", "publish", 2]);
    // Nobody sees the waiting version: the page still serves v1 everywhere.
    expect((await read(ana.key, page.id)).version).toBe(1);
    expect((await tool(ana.key, "list_versions", { artifact_id: page.id })).versions.map((version: any) => version.version)).toEqual([1]);
    // The same person's other key, and the browser, decide; the key that asked does not.
    expect(await refusal(careful, "approve_review_request", { review_id: v2.pending_review.id })).toBe(
      "The key that asked cannot decide its own request; decide it in the browser or with another key"
    );

    // Publishing straight from another key makes the waiting request outdated.
    await publish(ana.key, { artifact_id: page.id, html: "<p>v2 by hand</p>" });
    const outdated = await tool(ana.key, "get_review_request", { review_id: v2.pending_review.id });
    expect([outdated.status, outdated.outdated, outdated.can_decide]).toEqual(["pending", true, true]);
    expect(await refusal(ana.key, "approve_review_request", { review_id: v2.pending_review.id })).toBe(
      "This was asked of version 1, and the page is at version 2 now; it can only be rejected"
    );
    expect(await html(`/reviews/${v2.pending_review.id}`, ana.cookie)).not.toContain('value="approve"');
    const files = (await blobKeys(env.FILES)).length;
    const rejected = await tool(ana.key, "reject_review_request", { review_id: v2.pending_review.id, note: "Superseded by hand" });
    expect([rejected.review.status, rejected.review.note]).toEqual(["rejected", "Superseded by hand"]);
    // Its files go with it.
    expect((await blobKeys(env.FILES)).length).toBe(files - 1);

    const v3 = await tool(careful, "publish_artifact", { artifact_id: page.id, html: "<p>v3</p>", expected_version: 2 });
    const approved = await tool(ana.key, "approve_review_request", { review_id: v3.pending_review.id });
    expect([approved.review.status, approved.result.version]).toEqual(["approved", 3]);
    const read3 = await read(ana.key, page.id);
    expect([read3.version, read3.file.content, read3.provenance.key.name]).toEqual([3, "<p>v3</p>", "reviewed"]);
    expect(await refusal(ana.key, "approve_review_request", { review_id: v3.pending_review.id })).toStartWith("This request was approved on ");
  });
});

describe("embeds", () => {
  test("a page waiting to go public is embedded nowhere until a person approves it, and an embed shows only approved versions", async () => {
    const ana = await person("ana@string.example", "team");
    const careful = await keyOf(ana, ["public"]);
    const plan = await publish(ana.key, { title: "Plan", html: "<p>v1</p>" });
    const embedding = await tool(careful, "update_artifact_settings", { artifact_id: plan.id, visibility: "public", embed_sites: ["*"] });
    expect([embedding.pending_review.change, embedding.visibility, embedding.embed]).toEqual(["visibility", "private", null]);
    expect((await send(new Request(`${APP}/embed/${plan.id}`))).status).toBe(404);

    expect((await approve(ana.cookie, embedding.pending_review.id)).status).toBe(303);
    expect((await read(ana.key, plan.id)).embed.sites).toEqual(["*"]);
    const v2 = await tool(careful, "publish_artifact", { artifact_id: plan.id, html: "<p>v2</p>" });
    expect([v2.pending_review.change, v2.pending_review.version]).toEqual(["publish", 2]);
    const embedded = await send(new Request(`${APP}/embed/${plan.id}`));
    expect(embedded.status).toBe(302);
    expect(await (await send(new Request(embedded.headers.get("location") ?? ""))).text()).toBe(asServed("<p>v1</p>"));
  });
});

describe("a folder that reviews every publish", () => {
  test("holds a new page back whole; its reviewers preview it, and approving makes it at the id it was given", async () => {
    const ana = await person("ana@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    expect((await post(`/projects/${reports.id}/review`, ana.cookie, [["review", "publish"]])).status).toBe(303);
    expect((await tool(ana.key, "read_project", { project_id: reports.id })).review).toEqual(["publish"]);
    const writer = await agentOf(ana, "Writer");
    await tool(ana.key, "share_resource", { resource_type: "project", resource_id: reports.id, principal: { principal_id: writer.id }, role: "editor" });

    const result = await callTool(writer.key, "publish_artifact", { title: "Draft", html: "<h1>Draft</h1>", project_id: reports.id });
    expect(result.isError).toBeUndefined();
    expect(result).not.toHaveProperty("_meta.view_url");
    const held = result.structuredContent;
    expect(Object.keys(held).sort()).toEqual(["id", "pending_review", "warnings"]);
    expect(held.pending_review).toMatchObject({ change: "publish", version: 1, visibility: "private", reasons: [{ kind: "publish", by: "project", project_id: reports.id }] });
    expect(await refusal(ana.key, "read_artifact", { artifact_id: held.id })).toBe("No such artifact, or you cannot see it");
    expect((await tool(ana.key, "list_artifacts", { project_id: reports.id })).artifacts).toEqual([]);

    // The request's page frames the waiting files from the content host, for whoever may see the request alone.
    const review = await html(`/reviews/${held.pending_review.id}`, ana.cookie);
    const frame = review.match(/<iframe class="frame" src="([^"]+)"/)?.[1].replaceAll("&amp;", "&") ?? "";
    expect(frame).toStartWith(`${CONTENT}/r/`);
    const served = await send(new Request(frame));
    expect([served.status, await served.text(), served.headers.get("content-security-policy")?.startsWith("sandbox ")]).toEqual([200, asServed("<h1>Draft</h1>"), true]);
    const token = frame.split("/")[4];
    const cara = await person("cara@example.com", null);
    const forged = token.replace(ana.id, cara.id);
    expect((await send(new Request(`${CONTENT}/r/${forged}/index.html`))).status).toBe(404);

    await approve(ana.cookie, held.pending_review.id);
    const made = await read(ana.key, held.id);
    expect([made.title, made.version, made.file.content, made.project?.id, made.owner.name]).toEqual(["Draft", 1, "<h1>Draft</h1>", reports.id, "Writer"]);
    // The preview stops once it is decided; the page itself serves it now.
    expect((await send(new Request(frame))).status).toBe(404);
    expect(await actions(held.id)).toEqual(["review.request", "review.approve", "artifact.create", "artifact.read"]);
  });

  test("holds edits, restores and forks too, and a newer request replaces an older one of the same change", async () => {
    const ana = await person("ana@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const plan = await publish(ana.key, { title: "Plan", project_id: reports.id });
    await publish(ana.key, { artifact_id: plan.id, html: "<p>2</p>" });
    await post(`/projects/${reports.id}/review`, ana.cookie, [["review", "publish"]]);
    const careful = await keyOf(ana, []);

    const edited = await tool(careful, "edit_artifact", { artifact_id: plan.id, expected_version: 2, replace: [{ path: "index.html", find: "2", replace_with: "two" }] });
    expect([edited.version, edited.pending_review.change, edited.pending_review.version]).toEqual([2, "publish", 3]);
    const restored = await tool(careful, "restore_version", { artifact_id: plan.id, version: 1 });
    expect(restored.pending_review.version).toBe(3);
    expect(await statusOf(edited.pending_review.id)).toBe("superseded");
    const forked = await tool(careful, "fork_artifact", { artifact_id: plan.id, project_id: reports.id, title: "Copy" });
    expect(Object.keys(forked).sort()).toEqual(["id", "pending_review", "warnings"]);

    expect((await tool(ana.key, "approve_review_request", { review_id: restored.pending_review.id })).result.version).toBe(3);
    const now = await read(ana.key, plan.id);
    expect([now.version, now.file.content]).toEqual([3, "<p>page</p>"]);
    expect((await tool(ana.key, "list_versions", { artifact_id: plan.id })).versions[0].restored_from).toBe(1);
    await tool(ana.key, "approve_review_request", { review_id: forked.pending_review.id });
    const copy = await read(ana.key, forked.id);
    expect([copy.title, copy.forked_from.artifact_id, copy.forked_from.version]).toEqual(["Copy", plan.id, 2]);
    expect(await refusal(careful, "fork_project", { project_id: reports.id, name: "Twin", parent_id: reports.id })).toBe(
      "Publishing there waits for a person's review, which a whole folder's fork cannot; fork its pages one at a time with fork_artifact"
    );
  });

  test("an editor's change in place waits too, and approving publishes it as a point edit the editor can undo", async () => {
    const ana = await person("ana@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const plan = await publish(ana.key, { title: "Plan", html: "<p>We work with Acme.</p>", project_id: reports.id });
    await post(`/projects/${reports.id}/review`, ana.cookie, [["review", "publish"]]);
    const ben = await person("ben@string.example", null);
    await tool(ana.key, "share_resource", { resource_type: "project", resource_id: reports.id, principal: { email: ben.email }, role: "editor" });
    const pointEdit = (body: Record<string, unknown>) =>
      send(new Request(`${APP}/a/${plan.id}/edit`, { method: "POST", headers: { cookie: ben.cookie, origin: APP, "content-type": "application/json" }, body: JSON.stringify(body) }));

    const saved = await pointEdit({ text: "We work with Acme.", replace_with: "We work with you.", preceding: "", following: "", occurrence: 1, count: 1, expected_version: 1 });
    expect(saved.status).toBe(202);
    const { pending_review: edit } = (await saved.json()) as { pending_review: { id: string; change: string; version: number; url: string } };
    expect([edit.change, edit.version, edit.url]).toEqual(["publish", 2, `${APP}/reviews/${edit.id}`]);
    expect((await read(ana.key, plan.id)).file.content).toBe("<p>We work with Acme.</p>");

    expect((await approve(ana.cookie, edit.id)).status).toBe(303);
    const made = await read(ana.key, plan.id);
    expect([made.version, made.file.content]).toEqual([2, "<p>We work with you.</p>"]);
    const recorded = await env.STORE.first<{ actor_id: string }>("SELECT actor_id FROM events WHERE action = 'artifact.point_edit' AND artifact_id = ?", [plan.id]);
    expect(recorded?.actor_id).toBe(ben.id);

    const undo = await pointEdit({ step: "undo", edit: 2, expected_version: 2 });
    expect(undo.status).toBe(202);
    const { pending_review: step } = (await undo.json()) as { pending_review: { id: string } };
    await approve(ana.cookie, step.id);
    expect((await read(ana.key, plan.id)).file.content).toBe("<p>We work with Acme.</p>");
  });

  test("an editor's delete in place waits too, and approving publishes it as a delete the editor can undo", async () => {
    const ana = await person("ana@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const plan = await publish(ana.key, { title: "Plan", html: "<p>Keep this.</p><p>Drop this.</p>", project_id: reports.id });
    await post(`/projects/${reports.id}/review`, ana.cookie, [["review", "publish"]]);
    const ben = await person("ben@string.example", null);
    await tool(ana.key, "share_resource", { resource_type: "project", resource_id: reports.id, principal: { email: ben.email }, role: "editor" });
    const edit = (body: Record<string, unknown>) =>
      send(new Request(`${APP}/a/${plan.id}/edit`, { method: "POST", headers: { cookie: ben.cookie, origin: APP, "content-type": "application/json" }, body: JSON.stringify(body) }));

    const digest = await sha256Hex("Drop this.");
    const held = await edit({ delete: "element", tag: "p", digest, preceding: "Keep this.", following: "", occurrence: 1, count: 1, expected_version: 1 });
    expect(held.status).toBe(202);
    const { pending_review: review } = (await held.json()) as { pending_review: { id: string; change: string; version: number } };
    expect([review.change, review.version]).toEqual(["publish", 2]);
    expect((await read(ana.key, plan.id)).file.content).toBe("<p>Keep this.</p><p>Drop this.</p>");

    await approve(ana.cookie, review.id);
    expect((await read(ana.key, plan.id)).file.content).toBe("<p>Keep this.</p>");
    const recorded = await env.STORE.first<{ actor_id: string; detail: string }>("SELECT actor_id, detail FROM events WHERE action = 'artifact.point_edit' AND artifact_id = ?", [plan.id]);
    expect([recorded?.actor_id, JSON.parse(recorded?.detail ?? "{}").kind]).toEqual([ben.id, "delete"]);
    const undo = await edit({ step: "undo", edit: 2, expected_version: 2 });
    expect(undo.status).toBe(202);
  });

  test("a person in the browser who could approve a change makes it at once, and a subfolder asks what its parent asks", async () => {
    const ana = await person("ana@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const inner = await tool(ana.key, "create_project", { name: "Inner", parent_id: reports.id });
    await post(`/projects/${reports.id}/review`, ana.cookie, [["review", "org"]]);
    const page = await publish(ana.key, { title: "Inner page", project_id: inner.id });
    expect((await tool(ana.key, "update_artifact_settings", { artifact_id: page.id, visibility: "org" })).pending_review.reasons).toEqual([
      { kind: "org", by: "project", project_id: reports.id }
    ]);
    expect(await html(`/?project=${inner.id}`, ana.cookie)).toContain("Folders above also ask: Pages its team sees.");
    expect((await post(`/a/${page.id}/settings`, ana.cookie, { visibility: "org" })).status).toBe(303);
    expect((await read(ana.key, page.id)).visibility).toBe("org");
  });
});

describe("sharing outside the organization", () => {
  test("waits for review, and people inside it and the caller's own agents do not", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const careful = await keyOf(ana, ["outside"]);
    const page = await publish(ana.key, { title: "Deal" });
    const outside = await tool(careful, "share_resource", { resource_type: "artifact", resource_id: page.id, principal: { email: "cara@example.com" }, role: "viewer" });
    expect([outside.principal.email, outside.role, outside.pending_review.change]).toEqual(["cara@example.com", "viewer", "share"]);
    expect((await tool(ana.key, "list_grants", { resource_type: "artifact", resource_id: page.id })).grants).toEqual([]);
    const inside = await tool(careful, "share_resource", { resource_type: "artifact", resource_id: page.id, principal: { email: ben.email }, role: "viewer" });
    expect(inside.pending_review).toBeUndefined();
    const bot = await tool(ana.key, "create_agent", { name: "Bot" });
    expect((await tool(careful, "share_resource", { resource_type: "artifact", resource_id: page.id, principal: { principal_id: bot.id }, role: "viewer" })).pending_review).toBeUndefined();

    const listed = await tool(ana.key, "list_review_requests", { scope: "to_review" });
    expect(listed.requests.map((request: any) => [request.change, request.share.principal.email, request.share.role])).toEqual([["share", "cara@example.com", "viewer"]]);
    const response = await rest(ana.key, "POST", `/api/v1/reviews/${outside.pending_review.id}/approve`, { note: "ok" });
    expect(response.status).toBe(200);
    const granted = (await tool(ana.key, "list_grants", { resource_type: "artifact", resource_id: page.id })).grants.map((grant: any) => grant.principal.name);
    expect(granted.sort()).toEqual(["Bot", "ben", "cara@example.com"]);
  });
});

describe("share links", () => {
  test("a key that asks for review makes no new or wider link once the page opens only through its links, and narrows them freely", async () => {
    const ana = await person("ana@string.example", null);
    const careful = await keyOf(ana, ["public"]);
    const page = await publish(ana.key, { title: "Deal", visibility: "public" });
    // While the page opens by its id a link reaches nobody new, and one with a use limit narrows who opens it.
    const first = await tool(careful, "create_share_link", { artifact_id: page.id, label: "Reviewer", max_uses: 1 });
    expect(first.public_mode).toBe("link");
    const widening: [string, Record<string, unknown>][] = [
      ["create_share_link", { artifact_id: page.id, label: "Second reviewer" }],
      ["update_share_link", { link_id: first.id, max_uses: 0 }],
      ["revoke_share_link", { link_id: first.id, reissue: true }]
    ];
    for (const [name, args] of widening) {
      expect(await refusal(careful, name, args)).toBe(
        "This API key asks a person to review public changes, and this link would let more people open the page; a link cannot wait for review, so only someone who may approve it makes it, in the browser"
      );
    }
    expect((await actions(page.id)).filter((action) => action === "artifact.links.denied")).toHaveLength(3);
    const { links } = await tool(ana.key, "list_share_links", { artifact_id: page.id });
    expect(links.map((link: any) => link.label)).not.toContain("Second reviewer");
    expect(links.find((link: any) => link.id === first.id)).toMatchObject({ max_uses: 1, state: "live" });

    expect((await tool(careful, "update_share_link", { link_id: first.id, password: "partner-pass" })).password).toBe(true);
    expect((await tool(careful, "revoke_share_link", { link_id: first.id })).revoked.state).toBe("revoked");
    expect((await tool(ana.key, "create_share_link", { artifact_id: page.id, label: "Second reviewer" })).label).toBe("Second reviewer");
  });

  test("where a folder asks, no key makes the link either, and someone who governs the folder makes it in the browser", async () => {
    const ana = await person("ana@string.example", null);
    const folder = await tool(ana.key, "create_project", { name: "Deals" });
    const page = await publish(ana.key, { title: "Deal", visibility: "public", project_id: folder.id });
    await tool(ana.key, "create_share_link", { artifact_id: page.id, label: "Reviewer", max_uses: 1 });
    await post(`/projects/${folder.id}/review`, ana.cookie, [["review", "public"]]);
    expect(await refusal(ana.key, "create_share_link", { artifact_id: page.id, label: "Second reviewer" })).toStartWith(
      "Its folder asks a person to review public changes, and this link would let more people open the page"
    );
    expect((await post(`/a/${page.id}/links`, ana.cookie, { label: "Second reviewer" })).status).toBe(303);
    expect((await tool(ana.key, "list_share_links", { artifact_id: page.id })).links.map((link: any) => link.label)).toContain("Second reviewer");
  });
});

describe("who decides", () => {
  test("only a person with share permission, for themselves, and every refusal is recorded", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const cara = await person("cara@example.com", null);
    const careful = await keyOf(ana, ["org"]);
    const page = await publish(ana.key, { title: "Plan" });
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: page.id, principal: { email: ben.email }, role: "editor" });
    const held = (await tool(careful, "update_artifact_settings", { artifact_id: page.id, visibility: "org" })).pending_review;

    expect(await refusal(ben.key, "approve_review_request", { review_id: held.id })).toBe(NO_SUCH_REQUEST);
    expect(await refusal(cara.key, "get_review_request", { review_id: held.id })).toBe(NO_SUCH_REQUEST);
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
    expect(await refusal(delegated, "approve_review_request", { review_id: held.id }, { "x-act-as": ana.email })).toBe(
      "A service acting for someone cannot approve or reject for them; they do it themselves"
    );
    const reader = await keyOf(ana, [], "read");
    expect(await refusal(reader, "approve_review_request", { review_id: held.id })).toBe(readOnlyRefused("approve_review_request"));
    const denied = await env.STORE.query<{ action: string }>("SELECT action FROM events WHERE action LIKE '%.denied' AND (detail LIKE ? OR artifact_id = ?) ORDER BY id", [`%${held.id}%`, page.id]);
    expect(denied.map((row) => row.action)).toEqual(["review.decide.denied", "review.read.denied", "artifact.review.denied", "tool.call.denied"]);
    expect(await statusOf(held.id)).toBe("pending");

    // Ben becomes an admin of the page, and may then decide.
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: page.id, principal: { email: ben.email }, role: "admin" });
    expect((await tool(ben.key, "reject_review_request", { review_id: held.id })).review.status).toBe("rejected");
  });

  test.each(["public", "org", "outside", "publish"] as const)("a second key gated on %s cannot decide another key's request", async (kind) => {
    const ana = await person("ana@string.example", null);
    const careful = await keyOf(ana, ["public"]);
    const second = await keyOf(ana, [kind]);
    const page = await publish(ana.key, { title: "Plan" });
    const held = (await tool(careful, "update_artifact_settings", { artifact_id: page.id, visibility: "public" })).pending_review;

    expect((await tool(second, "get_review_request", { review_id: held.id })).can_decide).toBe(false);
    expect((await tool(second, "list_review_requests", { scope: "to_review" })).requests).toEqual([]);
    for (const decision of ["approve", "reject"]) {
      expect(await refusal(second, `${decision}_review_request`, { review_id: held.id })).toBe(
        "This API key requires review, so it cannot approve or reject a review request; decide it in the browser or with an unrestricted key"
      );
      expect((await rest(second, "POST", `/api/v1/reviews/${held.id}/${decision}`, {})).status).toBe(403);
    }
    expect(await statusOf(held.id)).toBe("pending");
    expect((await read(ana.key, page.id)).visibility).toBe("private");
    expect((await approve(ana.cookie, held.id)).status).toBe(303);
    expect((await read(ana.key, page.id)).visibility).toBe("public");
  });

  test("a key capped below the visibility approves nothing that would make a page that visible", async () => {
    const ana = await person("ana@string.example", null);
    const capped = (await person("ana@string.example", null, { max_visibility: "org" })).key;
    const careful = await keyOf(ana, ["public"]);
    const page = await publish(ana.key, { title: "Plan" });
    const held = (await tool(careful, "update_artifact_settings", { artifact_id: page.id, visibility: "public" })).pending_review;
    expect(await refusal(capped, "approve_review_request", { review_id: held.id })).toStartWith("This API key is capped at org visibility");
  });

  test("two approvals at once make the change once", async () => {
    const ana = await person("ana@string.example", null);
    const careful = await keyOf(ana, ["org"]);
    const page = await publish(ana.key, { title: "Plan" });
    const held = (await tool(careful, "update_artifact_settings", { artifact_id: page.id, visibility: "org" })).pending_review;
    const results = await Promise.all([callTool(ana.key, "approve_review_request", { review_id: held.id }), approve(ana.cookie, held.id)]);
    expect(results[0].isError === true || results[1].status !== 303).toBe(true);
    expect((await actions(page.id)).filter((action) => action === "artifact.settings" || action === "review.approve")).toEqual(["review.approve", "artifact.settings"]);
  });
});

describe("folder settings and moves", () => {
  test("only a person sets them, asks for less only in the browser, and pages leave a reviewed folder only that way", async () => {
    const ana = await person("ana@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const open = await tool(ana.key, "create_project", { name: "Open" });
    const writer = await agentOf(ana, "Writer");
    for (const folder of [reports, open]) await tool(ana.key, "share_resource", { resource_type: "project", resource_id: folder.id, principal: { principal_id: writer.id }, role: "admin" });
    const page = await publish(ana.key, { title: "Kept", project_id: reports.id });
    const sub = await tool(ana.key, "create_project", { name: "Sub", parent_id: reports.id });
    expect((await tool(ana.key, "update_project", { project_id: reports.id, review: ["public", "publish"] })).review).toEqual(["public", "publish"]);
    expect(await refusal(writer.key, "update_project", { project_id: reports.id, review: [] })).toBe("Only a person, for themselves, sets what a folder asks to review");
    expect(await refusal(ana.key, "update_project", { project_id: reports.id, review: ["public"] })).toBe("Asking a folder for less review is done in the browser");

    expect(await refusal(writer.key, "move_artifact", { artifact_id: page.id, project_id: open.id })).toBe(
      "Its folder asks a person to review public, publish changes, and where it would go does not; only someone who may approve them moves it, in the browser"
    );
    expect(await refusal(writer.key, "update_project", { project_id: sub.id, parent_id: open.id })).toStartWith(
      'A folder above "Sub" asks a person to review'
    );
    expect((await post(`/a/${page.id}/move`, ana.cookie, { project_id: open.id })).status).toBe(303);
    expect((await post(`/projects/${reports.id}/review`, ana.cookie, [["review_offered", "1"]])).status).toBe(303);
    expect((await tool(ana.key, "read_project", { project_id: reports.id })).review).toEqual([]);
  });
});

describe("restricted keys", () => {
  test("a key limited to projects sees and decides only requests inside them; whoami reports a key's review", async () => {
    const ana = await person("ana@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const other = await tool(ana.key, "create_project", { name: "Other" });
    const careful = await keyOf(ana, ["org"]);
    expect((await tool(careful, "whoami", {})).restrictions.review).toEqual(["org"]);
    const inside = (await tool(careful, "update_artifact_settings", { artifact_id: (await publish(ana.key, { title: "In", project_id: reports.id })).id, visibility: "org" })).pending_review;
    const outside = (await tool(careful, "update_artifact_settings", { artifact_id: (await publish(ana.key, { title: "Out", project_id: other.id })).id, visibility: "org" })).pending_review;
    const limited = (await person("ana@string.example", null, { projects: [reports.id] })).key;
    await admin(ana);
    expect((await tool(limited, "list_review_requests", {})).requests.map((request: any) => request.id)).toEqual([inside.id]);
    expect(await refusal(limited, "approve_review_request", { review_id: outside.id })).toBe(NO_SUCH_REQUEST);
    expect((await tool(limited, "approve_review_request", { review_id: inside.id })).review.status).toBe("approved");
    expect(await refusal(careful, "import_organization", { format: "string-artifacts-export", format_version: 1 })).toBe(
      "This API key asks a person to approve its changes, so it cannot import; import with a key that does not"
    );
  });

  test("REST answers 202 for a change that waits, and maps the review routes", async () => {
    const ana = await person("ana@string.example", null);
    const careful = await keyOf(ana, ["public"]);
    const response = await rest(careful, "POST", "/api/v1/artifacts", { title: "Public", html: "x", visibility: "public" });
    expect(response.status).toBe(202);
    const held = ((await response.json()) as any).pending_review;
    expect((await (await rest(ana.key, "GET", `/api/v1/reviews?scope=to_review`)).json()) as any).toMatchObject({ requests: [{ id: held.id }], next_cursor: null });
    expect((await rest(ana.key, "GET", `/api/v1/reviews/${held.id}`)).status).toBe(200);
    expect((await rest(ana.key, "POST", `/api/v1/reviews/${held.id}/reject`, {})).status).toBe(200);
    expect((await rest(ana.key, "POST", `/api/v1/reviews/${held.id}/approve`, {})).status).toBe(409);
  });
});

describe("the key forms", () => {
  test("offer review, public ticked, and store it on the key", async () => {
    const ana = await person("ana@string.example", null);
    const form = await html("/agents", ana.cookie);
    expect(form).toContain('<p class="label">A person approves first</p>');
    expect(form).toContain('<input type="checkbox" name="review" value="public" checked> Public pages');
    const fields: [string, string][] = [["name", "bot"], ["acts_as", "me"], ["scope", "write"], ["expires_days", ""], ["review_offered", "1"], ["review", "public"], ["review", "outside"]];
    const created = await (await post("/agents/keys", ana.cookie, fields)).text();
    const secret = created.match(/value="(sk_art_[^"]+)"/)?.[1] ?? "";
    expect((await tool(secret, "whoami", {})).restrictions.review).toEqual(["public", "outside"]);
    expect(await html("/admin", ana.cookie)).not.toContain('name="review" value="public" checked');
  });
});

/** Every migration but 0023, as a database that took the ones after it first. */
async function withoutReviews(): Promise<ReturnType<typeof buildEnv>> {
  const before = buildEnv({}, "0023_review_requests.sql");
  for (const file of migrationNames("sqlite")) if (file > "0023_review_requests.sql") await applyMigrationTo(before.STORE, file);
  return before;
}

describe("a database a person has not migrated to 0023 yet", () => {
  test("waits for nothing, answers the review tools not enabled yet, and offers no review settings", async () => {
    env = await withoutReviews();
    const ana = await person("ana@string.example", null);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    const page = await publish(ana.key, { title: "Plan", project_id: reports.id, visibility: "public" });
    expect(page.pending_review).toBeUndefined();
    for (const [name, args] of [
      ["list_review_requests", {}],
      ["get_review_request", { review_id: "rvw_x" }],
      ["approve_review_request", { review_id: "rvw_x" }],
      ["reject_review_request", { review_id: "rvw_x" }],
      ["update_project", { project_id: reports.id, review: ["public"] }]
    ] as const) {
      expect(await refusal(ana.key, name, args)).toBe(NOT_ENABLED);
    }
    expect((await rest(ana.key, "GET", "/api/v1/reviews")).status).toBe(503);
    expect((await tool(ana.key, "read_project", { project_id: reports.id })).review).toEqual([]);
    expect(await html("/agents", ana.cookie)).not.toContain("A person approves first");
    expect(await html(`/?project=${reports.id}`, ana.cookie)).not.toContain("<summary class=\"button\">Review</summary>");
    expect(await html("/?tab=reviews", ana.cookie)).toContain("Reviews are not enabled yet.");
    const drafts = await tool(ana.key, "create_project", { name: "Drafts" });
    await tool(ana.key, "move_artifact", { artifact_id: page.id, project_id: drafts.id });
    await tool(ana.key, "move_artifact", { artifact_id: page.id, project_id: reports.id });

    await applyMigrationTo(env.STORE, "0023_review_requests.sql");
    expect((await tool(ana.key, "update_project", { project_id: reports.id, review: ["public"] })).review).toEqual(["public"]);
    expect((await publish(ana.key, { artifact_id: page.id, html: "<p>2</p>" })).pending_review.change).toBe("publish");
  });

  test("callers that send nothing new get the same answers before and after it", async () => {
    async function consumerCalls(): Promise<unknown[]> {
      const answers: unknown[] = [];
      const ana = await person("ana@string.example", null);
      const mcp = async (name: string, args: Record<string, unknown>) => {
        const result = await callTool(ana.key, name, args);
        answers.push([name, result.isError ?? false, result.structuredContent ?? result.content[0].text]);
        return result.structuredContent;
      };
      const board = await mcp("publish_artifact", { title: "Board", html: "<p>1</p>", visibility: "org" });
      await mcp("publish_artifact", { artifact_id: board.id, html: "<p>2</p>", expected_version: 1 });
      await mcp("update_artifact_settings", { artifact_id: board.id, visibility: "public" });
      await mcp("share_resource", { resource_type: "artifact", resource_id: board.id, principal: { email: "cara@example.com" }, role: "viewer" });
      await mcp("list_projects", {});
      return answers;
    }
    const comparable = (answers: unknown[]): unknown => {
      const ids = new Map<string, string>();
      const walk = (node: unknown, key?: string): unknown => {
        if (Array.isArray(node)) return node.map((item) => walk(item));
        if (node !== null && typeof node === "object") return Object.fromEntries(Object.entries(node).map(([field, value]) => [field, walk(value, field)]));
        if (typeof node !== "string") return node;
        if (/^\d{4}-\d\d-\d\dT/.test(node)) return "<time>";
        return node.replace(/\/s\/[\w-]+/g, "/s/<token>").replace(/\b(art|key|usr|svc|prj|grt)_[\w-]+/g, (id, kind) => {
          if (!ids.has(id)) ids.set(id, `${kind}_${ids.size + 1}`);
          return ids.get(id) ?? id;
        });
      };
      return walk(answers);
    };
    env = await withoutReviews();
    const before = await consumerCalls();
    env = buildEnv();
    const after = await consumerCalls();
    expect(comparable(after)).toEqual(comparable(before));
  });
});

describe("export and import", () => {
  test("a folder's review setting goes with it, and requests stay where they were asked", async () => {
    const ana = await person("ana@string.example", null);
    await admin(ana);
    const reports = await tool(ana.key, "create_project", { name: "Reports" });
    await post(`/projects/${reports.id}/review`, ana.cookie, [["review", "public"]]);
    await tool(await keyOf(ana, ["org"]), "update_artifact_settings", { artifact_id: (await publish(ana.key, { title: "Plan", project_id: reports.id })).id, visibility: "org" });
    const exported = await tool(ana.key, "export_organization", {});
    const manifest = await (await send(new Request(exported.download.manifest_url))).json() as any;
    expect(manifest.projects.find((project: any) => project.id === reports.id).review).toEqual(["public"]);
    expect(JSON.stringify(manifest)).not.toContain("rvw_");

    env = buildEnv();
    const bea = await person("bea@string.example", null);
    await admin(bea);
    const started = await tool(bea.key, "import_organization", { format: manifest.format, format_version: manifest.format_version, principals: manifest.principals });
    await tool(bea.key, "import_organization", { import_id: started.import_id, projects: manifest.projects });
    const imported = (await tool(bea.key, "list_projects", {})).projects.find((project: any) => project.name === "Reports");
    expect(imported.review).toEqual(["public"]);
  });
});

describe("fixes from review", () => {
  test("a request approved after a newer one read it keeps its files: only what the newer write superseded is removed", async () => {
    const ana = await person("ana@string.example", null);
    const careful = await keyOf(ana, ["publish"]);
    const page = await publish(ana.key, { title: "Plan" });
    const held = (await tool(careful, "publish_artifact", { artifact_id: page.id, html: "<p>v2</p>" })).pending_review;
    const config = assertConfig(env);
    const caller = await assertKeyCaller(config, new Request(`${APP}/mcp`, { headers: { authorization: `Bearer ${careful}` } }), ctx, "mcp");
    const again = await holdStatements(
      config,
      caller,
      { change: "publish", resource: { type: "artifact", id: page.id }, organizationID: "team", projectID: null, version: 2, visibility: "private", base: null, title: "Plan", replay: { call: "settings", patch: {} }, upload: null, reasons: [] },
      NOW()
    );
    expect(again.uploads.map(({ at }) => at)).toEqual([0]);
    await tool(ana.key, "approve_review_request", { review_id: held.id });
    const written = await env.STORE.batch(again.statements);
    expect(written[again.uploads[0].at].changes).toBe(0);
    expect((await read(ana.key, page.id)).file.content).toBe("<p>v2</p>");
  });

  test("someone else's newer request leaves a pending one waiting, and approving one makes the other outdated", async () => {
    const ana = await person("ana@string.example", null);
    const ben = await person("ben@string.example", null);
    const page = await publish(ana.key, { title: "Plan", visibility: "org" });
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: page.id, principal: { email: ben.email }, role: "editor" });
    const first = (await tool(await keyOf(ana, ["org"]), "publish_artifact", { artifact_id: page.id, html: "<p>ana</p>" })).pending_review;
    const second = (await tool(await keyOf(ben, ["org"]), "publish_artifact", { artifact_id: page.id, html: "<p>ben</p>" })).pending_review;
    expect([await statusOf(first.id), await statusOf(second.id)]).toEqual(["pending", "pending"]);
    await tool(ana.key, "approve_review_request", { review_id: second.id });
    expect((await tool(ana.key, "get_review_request", { review_id: first.id })).outdated).toBe(true);
  });

  test("a request is outdated once its page's visibility changes, so it never goes out more visible than it was reviewed", async () => {
    const ana = await person("ana@string.example", null);
    const page = await publish(ana.key, { title: "Plan", visibility: "org" });
    const held = (await tool(await keyOf(ana, ["org"]), "publish_artifact", { artifact_id: page.id, html: "<p>v2</p>" })).pending_review;
    expect(held.visibility).toBe("org");
    await post(`/a/${page.id}/settings`, ana.cookie, { visibility: "public" });
    expect(await refusal(ana.key, "approve_review_request", { review_id: held.id })).toBe("This was asked of the page while it was org, and it is public now; it can only be rejected");
  });

  test("a request about a folder deleted since is rejected by whoever asked", async () => {
    const ana = await person("ana@string.example", null);
    const folder = await tool(ana.key, "create_project", { name: "Deals" });
    const held = (await tool(await keyOf(ana, ["outside"]), "share_resource", { resource_type: "project", resource_id: folder.id, principal: { email: "cara@example.com" }, role: "viewer" })).pending_review;
    await tool(ana.key, "delete_project", { project_id: folder.id });
    expect(await refusal(ana.key, "approve_review_request", { review_id: held.id })).toBe("What this request changes is gone, so only whoever asked can reject it");
    expect((await reject(ana.cookie, held.id)).status).toBe(303);
    expect(await statusOf(held.id)).toBe("rejected");
  });

  test("a page refiled out of a folder's review, as restoring it from the trash does once its folder is gone, needs the browser", async () => {
    const ana = await person("ana@string.example", null);
    const folder = await tool(ana.key, "create_project", { name: "Reviewed" });
    const page = await publish(ana.key, { title: "Plan", project_id: folder.id });
    await post(`/projects/${folder.id}/review`, ana.cookie, [["review", "public"]]);
    await tool(ana.key, "delete_artifact", { artifact_id: page.id });
    await tool(ana.key, "delete_project", { project_id: folder.id });
    expect(await refusal(ana.key, "restore_artifact", { artifact_id: page.id })).toStartWith("Its folder asks a person to review public changes, and where it would go does not");
    expect((await post(`/a/${page.id}/restore`, ana.cookie, {})).status).toBe(303);
    expect((await read(ana.key, page.id)).project?.name).toBe("General");
  });

  test("where a folder asked, the person whose agent asked decides only as one who governs the folder", async () => {
    const alice = await person("alice@string.example", null);
    const bob = await person("bob@string.example", null);
    const folder = await tool(alice.key, "create_project", { name: "Launch" });
    await post(`/projects/${folder.id}/review`, alice.cookie, [["review", "publish"]]);
    await tool(alice.key, "share_resource", { resource_type: "project", resource_id: folder.id, principal: { email: bob.email }, role: "editor" });
    const agent = await agentOf(bob, "Bot");
    await tool(bob.key, "share_resource", { resource_type: "project", resource_id: folder.id, principal: { principal_id: agent.id }, role: "editor" });
    const held = (await publish(agent.key, { title: "Launch page", project_id: folder.id })).pending_review;
    const seen = (await tool(bob.key, "list_review_requests", {})).requests.map((request: any) => [request.id, request.can_decide]);
    expect(seen).toEqual([[held.id, false]]);
    expect(await refusal(await keyOf(bob, []), "approve_review_request", { review_id: held.id })).toStartWith("Approving a change to this artifact needs the admin role");
    expect((await tool(alice.key, "list_review_requests", { scope: "to_review" })).requests.map((request: any) => request.id)).toEqual([held.id]);
    expect((await tool(alice.key, "approve_review_request", { review_id: held.id })).review.status).toBe("approved");

    // Owning a folder made inside the reviewed one decides nothing the reviewed folder asks for.
    const open = await tool(alice.key, "create_project", { name: "Open" });
    await tool(alice.key, "share_resource", { resource_type: "project", resource_id: open.id, principal: { email: bob.email }, role: "editor" });
    const mine = await tool(bob.key, "create_project", { name: "Mine", parent_id: folder.id });
    const made = await publish(bob.key, { title: "Inner page", project_id: mine.id });
    expect(made.pending_review.reasons).toEqual([{ kind: "publish", by: "project", project_id: folder.id }]);
    expect(await refusal(await keyOf(bob, []), "approve_review_request", { review_id: made.pending_review.id })).toStartWith("Approving a change to this artifact needs the admin role");
    // A key of alice's limited to the inner folder still reaches the page, so her role on the reviewed folder decides.
    const inner = { principalID: alice.id, name: "inner", scope: "write" as const, canActAs: false, createdBy: alice.id, expiresAt: null, limits: { ...NO_LIMITS, projects: [mine.id] } };
    const innerKey = (await mintKey(env.STORE, inner, NOW())).secret;
    expect((await tool(innerKey, "list_review_requests", { scope: "to_review" })).requests.map((request: any) => [request.id, request.can_decide])).toEqual([[made.pending_review.id, true]]);
    expect((await tool(innerKey, "approve_review_request", { review_id: made.pending_review.id })).review.status).toBe("approved");
    expect((await post(`/a/${made.id}/move`, bob.cookie, { project_id: open.id })).status).toBe(403);
    expect((await read(bob.key, made.id)).project?.id).toBe(mine.id);
    // Review stays only under a folder that asked for it before the move, not under another that asks for the same kind.
    const second = await tool(bob.key, "create_project", { name: "Second" });
    expect((await tool(bob.key, "update_project", { project_id: second.id, review: ["publish"] })).review).toEqual(["publish"]);
    expect((await post(`/a/${made.id}/move`, bob.cookie, { project_id: second.id })).status).toBe(403);
    expect(await refusal(bob.key, "update_project", { project_id: mine.id, parent_id: second.id })).toStartWith(`A folder above "Mine" asks a person to review publish changes`);
    expect((await read(bob.key, made.id)).project?.id).toBe(mine.id);
  });

  test("files waiting for review count against the organization's storage", async () => {
    const ana = await person("ana@string.example", null);
    await env.STORE.run("INSERT INTO organization_settings (organization_id, quota_bytes, updated_by, updated_at) VALUES ('team', 3000, ?, ?)", [ana.id, NOW()]);
    const careful = await keyOf(ana, ["publish"]);
    expect((await publish(careful, { title: "Big", html: "x".repeat(2000) })).pending_review.change).toBe("publish");
    expect(await refusal(ana.key, "publish_artifact", { title: "Second", html: "y".repeat(1500) })).toStartWith("This team has");
  });
});
