import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { deleteBlobs } from "./artifacts";
import { SESSION_COOKIE } from "./auth";
import { assertConfig } from "./config";
import { contentURL, mintViewToken } from "./content";
import { createSession, mintKey, recordSignIn } from "./identity";
import { runJobs, type Job } from "./jobs";
import { PURGE_TRASH, purgeDueArtifacts } from "./purge";
import type { Statement } from "./store/store";
import { APP, applyMigrationTo, buildEnv, FakeContext, readOnlyRefused } from "./testing/fakes";
import worker from "./worker";

// Ana owns the pages. Ben is staff too, so he can open her org and public pages; Dee is a customer in
// organization 42, who can open only her public ones.
let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();
const DAY = 86_400_000;
const later = (days: number) => new Date(Date.now() + days * DAY);
// WHY: a purge stops at its deadline, and one only a second off could pass before a slow store answers its first query.
const unhurried = () => Date.now() + 60_000;

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; cookie: string; key: string };

async function person(email: string, organizationID: string | null = null, scope: "read" | "write" = "write"): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, cookie, key: secret };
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

const rest = (secret: string, method: string, path: string) =>
  send(new Request(`${APP}${path}`, { method, headers: { authorization: `Bearer ${secret}` } }));

const form = (who: Person, path: string, fields: Record<string, string> = {}) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { cookie: who.cookie, origin: APP }, body: new URLSearchParams(fields) }));

async function publish(who: Person, args: Record<string, unknown>): Promise<string> {
  const result = await callTool(who.key, "publish_artifact", args);
  if (result.isError) throw new Error(result.content[0].text);
  return result.structuredContent.id;
}

const viewerPage = (id: string, who?: Person) => send(new Request(`${APP}/a/${id}`, { headers: who ? { cookie: who.cookie } : {} }));

const contentStatus = async (id: string, viewerID: string | null) => {
  const token = await mintViewToken(assertConfig(env), { artifactID: id, version: 1, viewerID });
  return (await send(new Request(contentURL(assertConfig(env), token)))).status;
};

const listed = async (who: Person, scope: string) =>
  (await callTool(who.key, "list_artifacts", { scope })).structuredContent.artifacts.map((artifact: { id: string }) => artifact.id);

const blobsOf = async (id: string) => (await env.FILES.list(`artifacts/${id}/`, null)).keys;

const events = async () =>
  env.STORE.query<{ actor_id: string; action: string; artifact_id: string; detail: string }>("SELECT actor_id, action, artifact_id, detail FROM events ORDER BY id");

const purgeAt = (at: Date) => runJobs(assertConfig(env), at, [PURGE_TRASH]);

let ana: Person;
let ben: Person;
let dee: Person;

beforeEach(async () => {
  env = buildEnv();
  ctx = new FakeContext();
  ana = await person("ana@string.example");
  ben = await person("ben@string.example");
  dee = await person("dee@example.com", null);
});

// The job runner logs a line per run.
let quiet: ReturnType<typeof spyOn>;
beforeEach(() => {
  quiet = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => quiet.mockRestore());

describe("deleting an artifact", () => {
  test("keeps its files, takes it out of every list, and puts it in its owner's trash with its purge date", async () => {
    const id = await publish(ana, { title: "Plan", html: "<p>plan</p>", visibility: "org" });
    expect(await listed(ben, "org")).toEqual([id]);

    const deleted = await callTool(ana.key, "delete_artifact", { artifact_id: id });
    expect(deleted.structuredContent).toMatchObject({ id, deleted: true, purged_at: null });
    const purgeAfter = Date.parse(deleted.structuredContent.purge_after);
    expect(Math.abs(purgeAfter - later(30).getTime())).toBeLessThan(60_000);
    expect(await blobsOf(id)).toHaveLength(1);

    for (const scope of ["all", "mine", "org", "public"]) {
      expect(await listed(ana, scope)).toEqual([]);
      expect(await listed(ben, scope)).toEqual([]);
    }
    const trash = await callTool(ana.key, "list_artifacts", { scope: "trash" });
    expect(trash.structuredContent.artifacts).toEqual([
      expect.objectContaining({ id, title: "Plan", deleted_at: expect.any(String), purge_after: deleted.structuredContent.purge_after })
    ]);
    expect(await listed(ben, "trash")).toEqual([]);
    const viaREST = (await (await rest(ana.key, "GET", "/api/v1/artifacts?scope=trash")).json()) as { artifacts: { id: string }[] };
    expect(viaREST.artifacts.map((artifact) => artifact.id)).toEqual([id]);

    const anaTrash = await (await send(new Request(`${APP}/?tab=trash`, { headers: { cookie: ana.cookie } }))).text();
    expect(anaTrash).toContain("Plan");
    expect(anaTrash).toContain(`action="/a/${id}/restore"`);
    expect(anaTrash).toContain(`action="/a/${id}/purge"`);
    expect(await (await send(new Request(`${APP}/?tab=trash`, { headers: { cookie: ben.cookie } }))).text()).not.toContain("Plan");
  });

  test("answers 410 to everyone who could open it and 404 to everyone else, on the viewer page and the content host", async () => {
    const org = await publish(ana, { title: "Org page", html: "x", visibility: "org" });
    const mine = await publish(ana, { title: "Private page", html: "x" });
    const open = await publish(ana, { title: "Public page", html: "x", visibility: "public" });
    for (const id of [org, mine, open]) await callTool(ana.key, "delete_artifact", { artifact_id: id });

    const owner = await viewerPage(org, ana);
    expect(owner.status).toBe(410);
    const page = await owner.text();
    expect(page).toContain("<h1>Deleted</h1>");
    expect(page).toContain("its owner can restore it from the trash until");
    expect((await viewerPage(org, ben)).status).toBe(410);
    expect((await viewerPage(org, dee)).status).toBe(404);
    expect((await viewerPage(mine, ana)).status).toBe(410);
    expect((await viewerPage(mine, ben)).status).toBe(404);
    expect((await viewerPage(open, dee)).status).toBe(410);
    // A signed-out visitor could open the public page, so it is gone rather than a sign-in.
    expect((await viewerPage(open)).status).toBe(410);
    expect((await viewerPage(mine)).status).toBe(302);

    expect(await contentStatus(org, ben.id)).toBe(410);
    expect(await contentStatus(org, dee.id)).toBe(404);
    expect(await contentStatus(mine, ana.id)).toBe(410);
    expect(await contentStatus(mine, ben.id)).toBe(404);
    expect(await contentStatus(open, null)).toBe(410);
  });

  test("answers 410 to MCP and REST readers who could open it and 404 to everyone else", async () => {
    const org = await publish(ana, { title: "Org page", html: "x", visibility: "org" });
    await callTool(ana.key, "delete_artifact", { artifact_id: org });

    for (const reader of [ana, ben]) {
      const read = await callTool(reader.key, "read_artifact", { artifact_id: org });
      expect(read.isError).toBe(true);
      expect(read.content[0].text).toContain("This artifact was deleted on");
      expect((await callTool(reader.key, "list_versions", { artifact_id: org })).content[0].text).toContain("deleted");
      expect((await rest(reader.key, "GET", `/api/v1/artifacts/${org}`)).status).toBe(410);
      expect((await rest(reader.key, "GET", `/api/v1/artifacts/${org}/versions`)).status).toBe(410);
    }
    expect((await callTool(dee.key, "read_artifact", { artifact_id: org })).content[0].text).toBe("No such artifact, or you cannot see it");
    expect((await rest(dee.key, "GET", `/api/v1/artifacts/${org}`)).status).toBe(404);
    // Publishing to it or changing it waits for a restore.
    const next = await callTool(ana.key, "publish_artifact", { artifact_id: org, html: "y" });
    expect(next.content[0].text).toContain("its owner can restore it");
    expect((await callTool(ana.key, "update_artifact_settings", { artifact_id: org, visibility: "public" })).isError).toBe(true);
  });

  test("a delete or a restore that loses a race to another write changes nothing and records nothing", async () => {
    const id = await publish(ana, { title: "Raced", html: "x" });
    const batch = env.STORE.batch.bind(env.STORE);
    // Another request trashes it between this delete's read and its write.
    const deletedFirst = spyOn(env.STORE, "batch").mockImplementationOnce(async (statements: Statement[]) => {
      await env.STORE.run("UPDATE artifacts SET deleted_at = ?, purge_after = ? WHERE id = ?", [NOW(), later(7).toISOString(), id]);
      return batch(statements);
    });
    const deleted = await callTool(ana.key, "delete_artifact", { artifact_id: id });
    deletedFirst.mockRestore();
    expect(deleted.structuredContent).toEqual({ id, deleted: true, purge_after: expect.any(String), purged_at: null });
    expect(Math.abs(Date.parse(deleted.structuredContent.purge_after) - later(7).getTime())).toBeLessThan(60_000);
    expect((await events()).filter((event) => event.action === "artifact.delete")).toEqual([]);

    // The purge job claims it between this restore's read and its write.
    const claimedFirst = spyOn(env.STORE, "batch").mockImplementationOnce(async (statements: Statement[]) => {
      await env.STORE.run("UPDATE artifacts SET purged_at = ? WHERE id = ?", [NOW(), id]);
      return batch(statements);
    });
    const restored = await callTool(ana.key, "restore_artifact", { artifact_id: id });
    claimedFirst.mockRestore();
    expect(restored.content[0].text).toContain("cannot be restored");
    expect((await events()).filter((event) => event.action === "artifact.restore_from_trash")).toEqual([]);
  });

  test("a second time changes nothing", async () => {
    const id = await publish(ana, { title: "Twice", html: "x" });
    const first = await callTool(ana.key, "delete_artifact", { artifact_id: id });
    const again = await rest(ana.key, "DELETE", `/api/v1/artifacts/${id}`);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(first.structuredContent);
    expect((await events()).filter((event) => event.action === "artifact.delete")).toHaveLength(1);
  });

  test("restoring and deleting for good need the admin role, which a viewer lacks, and a write key", async () => {
    const id = await publish(ana, { title: "Ana's", html: "x", visibility: "org" });
    await callTool(ana.key, "delete_artifact", { artifact_id: id });

    expect((await callTool(ben.key, "delete_artifact", { artifact_id: id })).content[0].text).toBe("Deleting this artifact needs the admin role, and you have viewer");
    expect((await callTool(ben.key, "restore_artifact", { artifact_id: id })).content[0].text).toBe("Restoring this artifact from the trash needs the admin role, and you have viewer");
    expect((await callTool(ben.key, "purge_artifact", { artifact_id: id })).content[0].text).toBe("Deleting this artifact for good needs the admin role, and you have viewer");
    expect((await rest(ben.key, "POST", `/api/v1/artifacts/${id}/restore`)).status).toBe(403);
    expect((await form(ben, `/a/${id}/restore`)).status).toBe(403);
    expect((await form(ben, `/a/${id}/purge`)).status).toBe(403);
    for (const tool of ["restore_artifact", "purge_artifact"]) {
      expect((await callTool(dee.key, tool, { artifact_id: id })).content[0].text).toBe("No such artifact, or you cannot see it");
    }
    expect((await form(dee, `/a/${id}/restore`)).status).toBe(404);

    const reader = await person("ana@string.example", null, "read");
    for (const tool of ["delete_artifact", "restore_artifact", "purge_artifact"]) {
      expect((await callTool(reader.key, tool, { artifact_id: id })).content[0].text).toBe(readOnlyRefused(tool));
    }
    expect(await listed(ana, "trash")).toEqual([id]);
  });
});

describe("restoring from the trash", () => {
  const RESTORES: Record<string, (id: string) => Promise<void>> = {
    "the browser": async (id) => {
      const response = await form(ana, `/a/${id}/restore`);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(`/a/${id}`);
    },
    REST: async (id) => {
      const response = await rest(ana.key, "POST", `/api/v1/artifacts/${id}/restore`);
      expect(response.status).toBe(200);
      expect(((await response.json()) as { id: string; version: number }).version).toBe(2);
    },
    "MCP restore_artifact": async (id) => {
      const result = await callTool(ana.key, "restore_artifact", { artifact_id: id });
      expect(result.structuredContent).toMatchObject({ id, version: 2 });
      expect(result.structuredContent.deleted_at).toBeUndefined();
    }
  };

  for (const [surface, restore] of Object.entries(RESTORES)) {
    test(`through ${surface}, brings it back with every version, at the same link, for the same people`, async () => {
      const id = await publish(ana, { title: "Report", html: "v1", visibility: "org" });
      await callTool(ana.key, "publish_artifact", { artifact_id: id, html: "v2" });
      const frame = (await (await viewerPage(id, ben)).text()).match(/<iframe class="frame" src="([^"]+)"/)?.[1] ?? "";
      await callTool(ana.key, "delete_artifact", { artifact_id: id });
      expect((await send(new Request(frame))).status).toBe(410);

      await restore(id);
      expect((await viewerPage(id, ben)).status).toBe(200);
      expect((await send(new Request(frame))).status).toBe(200);
      expect((await callTool(ben.key, "read_artifact", { artifact_id: id })).structuredContent.file.content).toBe("v2");
      const versions = await callTool(ana.key, "list_versions", { artifact_id: id });
      expect(versions.structuredContent.versions.map((entry: { version: number }) => entry.version)).toEqual([2, 1]);
      expect(await listed(ben, "org")).toEqual([id]);
      expect(await listed(ana, "trash")).toEqual([]);
    });
  }

  test("is recorded with who restored it and through what, and restoring a live artifact records nothing", async () => {
    const id = await publish(ana, { title: "Logged", html: "x" });
    await callTool(ana.key, "delete_artifact", { artifact_id: id });
    await form(ana, `/a/${id}/restore`);
    const live = await callTool(ana.key, "restore_artifact", { artifact_id: id });
    expect(live.structuredContent).toMatchObject({ id, title: "Logged" });

    const logged = await events();
    expect(logged.map((event) => event.action)).toEqual(["artifact.create", "artifact.delete", "artifact.restore_from_trash"]);
    expect(logged[2].actor_id).toBe(ana.id);
    expect(JSON.parse(logged[1].detail)).toMatchObject({ title: "Logged", purge_after: expect.any(String), surface: "mcp" });
    expect(JSON.parse(logged[2].detail)).toMatchObject({ title: "Logged", deleted_at: expect.any(String), surface: "browser" });
    const admin = await (await send(new Request(`${APP}/admin/audit`, { headers: { cookie: ana.cookie } }))).text();
    expect(admin).toContain("artifact.restore_from_trash");
  });
});

describe("the purge job", () => {
  test("leaves the trash alone until the window ends, then removes the files and records the purge, after which nothing restores it", async () => {
    const id = await publish(ana, {
      title: "Site",
      files: [
        { path: "index.html", content: "<p>site</p>" },
        { path: "app.js", content: "1" }
      ]
    });
    await callTool(ana.key, "publish_artifact", { artifact_id: id, html: "v2" });
    const kept = await publish(ana, { title: "Kept", html: "kept" });
    await callTool(ana.key, "delete_artifact", { artifact_id: id });
    expect(await blobsOf(id)).toHaveLength(3);

    expect(await purgeAt(later(29))).toEqual({ "purge-trash": { due: 0, purged: 0, unfinished: 0 } });
    expect(await blobsOf(id)).toHaveLength(3);

    const at = later(31);
    expect(await purgeAt(at)).toEqual({ "purge-trash": { due: 1, purged: 1, unfinished: 0 } });
    expect(await blobsOf(id)).toEqual([]);
    expect(await blobsOf(kept)).toHaveLength(1);
    const row = await env.STORE.first<{ purged_at: string }>("SELECT purged_at FROM artifacts WHERE id = ?", [id]);
    expect(row?.purged_at).toBe(at.toISOString());
    const purge = (await events()).at(-1);
    expect(purge).toMatchObject({ actor_id: "svc_system", action: "artifact.purge", artifact_id: id });
    expect(JSON.parse(purge?.detail ?? "{}")).toMatchObject({ objects: 3, deleted_at: expect.any(String), purge_after: expect.any(String) });

    const restore = await callTool(ana.key, "restore_artifact", { artifact_id: id });
    expect(restore.content[0].text).toBe(`This artifact was purged on ${at.toISOString().slice(0, 10)}; it cannot be restored`);
    expect((await rest(ana.key, "POST", `/api/v1/artifacts/${id}/restore`)).status).toBe(410);
    expect((await callTool(ana.key, "read_artifact", { artifact_id: id })).content[0].text).toContain(`and purged on ${at.toISOString().slice(0, 10)}`);
    expect(await listed(ana, "trash")).toEqual([]);
    expect(await callTool(ana.key, "delete_artifact", { artifact_id: id })).toMatchObject({ structuredContent: { deleted: true, purged_at: at.toISOString() } });
    expect(await purgeAt(later(32))).toEqual({ "purge-trash": { due: 0, purged: 0, unfinished: 0 } });
    const admin = await (await send(new Request(`${APP}/admin/audit`, { headers: { cookie: ana.cookie } }))).text();
    expect(admin).toContain('<td data-label="Who">system <span class="muted small">service</span></td><td data-label="Action">artifact.purge</td>');
  });

  test("takes at most 20 artifacts a run, the earliest purge date first", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 21; index++) {
      const id = await publish(ana, { title: `Page ${index}`, html: "x" });
      await callTool(ana.key, "delete_artifact", { artifact_id: id });
      await env.STORE.run("UPDATE artifacts SET purge_after = ? WHERE id = ?", [later(index).toISOString(), id]);
      ids.push(id);
    }
    expect(await purgeAt(later(31))).toEqual({ "purge-trash": { due: 20, purged: 20, unfinished: 0 } });
    const left: string[] = [];
    for (const id of ids) if ((await blobsOf(id)).length > 0) left.push(id);
    expect(left).toEqual([ids[20]]);
    expect(await purgeAt(later(31))).toEqual({ "purge-trash": { due: 1, purged: 1, unfinished: 0 } });
  });

  test("claims an artifact before removing its files, so a restore that lands meanwhile is refused", async () => {
    const id = await publish(ana, { title: "Claimed", html: "x" });
    await callTool(ana.key, "delete_artifact", { artifact_id: id });
    const list = env.FILES.list.bind(env.FILES);
    let restore: ToolResult | undefined;
    // The job's clock is past the window while the restoring caller's is not, as with skewed clocks.
    const during = spyOn(env.FILES, "list").mockImplementationOnce(async (prefix, cursor) => {
      restore = await callTool(ana.key, "restore_artifact", { artifact_id: id });
      return list(prefix, cursor);
    });
    try {
      expect(await purgeAt(later(31))).toEqual({ "purge-trash": { due: 1, purged: 1, unfinished: 0 } });
    } finally {
      during.mockRestore();
    }
    expect(restore?.content[0].text).toContain("cannot be restored");
    expect((await viewerPage(id, ana)).status).toBe(410);
  });

  test("starts nothing once its time budget is spent, even inside one artifact's files", async () => {
    const id = await publish(ana, { title: "Slow", html: "x" });
    await callTool(ana.key, "delete_artifact", { artifact_id: id });
    expect(await purgeDueArtifacts(assertConfig(env), later(31), Date.now() - 1)).toEqual({ due: 1, purged: 0, unfinished: 0 });
    expect(await deleteBlobs(assertConfig(env), `artifacts/${id}/`, Date.now() - 1)).toEqual({ deleted: 0, done: false });
    expect(await blobsOf(id)).toHaveLength(1);
  });

  test("puts one it could not finish at the back of the queue, still unrestorable, and retries it on a later run", async () => {
    const stuck = await publish(ana, { title: "Stuck", html: "x" });
    const next = await publish(ana, { title: "Next", html: "x" });
    for (const id of [stuck, next]) await callTool(ana.key, "delete_artifact", { artifact_id: id });
    await env.STORE.run("UPDATE artifacts SET purge_after = ? WHERE id = ?", [later(-2).toISOString(), stuck]);
    await env.STORE.run("UPDATE artifacts SET purge_after = ? WHERE id = ?", [later(-1).toISOString(), next]);
    const at = new Date();

    const listing = spyOn(env.FILES, "list").mockImplementationOnce(async () => {
      throw new Error("R2 unavailable");
    });
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await purgeAt(at)).toEqual({ "purge-trash": { due: 2, purged: 1, unfinished: 1 } });
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      listing.mockRestore();
      logged.mockRestore();
    }
    expect(await blobsOf(stuck)).toHaveLength(1);
    expect(await blobsOf(next)).toEqual([]);
    const row = await env.STORE.first("SELECT purge_after, purged_at FROM artifacts WHERE id = ?", [stuck]);
    expect(row).toEqual({ purge_after: at.toISOString(), purged_at: null });
    expect((await callTool(ana.key, "restore_artifact", { artifact_id: stuck })).content[0].text).toContain("cannot be restored");

    expect(await purgeAt(new Date())).toEqual({ "purge-trash": { due: 1, purged: 1, unfinished: 0 } });
    expect(await blobsOf(stuck)).toEqual([]);
  });

  test("reclaims an abandoned lease only after the job budget, without reporting a completed purge", async () => {
    const id = await publish(ana, { title: "Interrupted", html: "x" });
    await callTool(ana.key, "purge_artifact", { artifact_id: id });
    const at = new Date();
    await env.STORE.run("UPDATE artifacts SET purged_at = ? WHERE id = ?", [`claiming:${at.toISOString()}:abandoned`, id]);
    const config = assertConfig(env);
    expect(await purgeDueArtifacts(config, new Date(at.getTime() + 29_999), unhurried())).toEqual({ due: 0, purged: 0, unfinished: 0 });
    expect(await blobsOf(id)).toHaveLength(1);
    expect((await callTool(ana.key, "read_artifact", { artifact_id: id })).content[0].text).toContain("files are being purged");
    expect((await callTool(ana.key, "delete_artifact", { artifact_id: id })).structuredContent.purged_at).toBeNull();
    expect(await purgeDueArtifacts(config, new Date(at.getTime() + 30_000), unhurried())).toEqual({ due: 1, purged: 1, unfinished: 0 });
    expect(await blobsOf(id)).toEqual([]);
    expect((await events()).filter((event) => event.action === "artifact.purge")).toHaveLength(1);
  });

  test("recovers after a failed claim release", async () => {
    const id = await publish(ana, { title: "Retry release", html: "x" });
    await callTool(ana.key, "purge_artifact", { artifact_id: id });
    const at = new Date();
    const run = env.STORE.run.bind(env.STORE);
    const release = spyOn(env.STORE, "run").mockImplementation((sql, params) => {
      if (sql.startsWith("UPDATE artifacts SET purged_at = NULL")) return Promise.reject(new Error("D1 release unavailable"));
      return run(sql, params);
    });
    const listing = spyOn(env.FILES, "list").mockRejectedValueOnce(new Error("R2 unavailable"));
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(purgeDueArtifacts(assertConfig(env), at, unhurried())).rejects.toThrow("D1 release unavailable");
    } finally {
      release.mockRestore();
      listing.mockRestore();
      logged.mockRestore();
    }
    expect(await blobsOf(id)).toHaveLength(1);
    expect((await events()).filter((event) => event.action === "artifact.purge")).toHaveLength(0);
    expect(await purgeDueArtifacts(assertConfig(env), new Date(at.getTime() + 30_001), unhurried())).toEqual({ due: 1, purged: 1, unfinished: 0 });
    expect(await blobsOf(id)).toEqual([]);
  });

  test("rolls completion back if its audit event fails, then retries the empty prefix", async () => {
    const id = await publish(ana, { title: "Retry audit", html: "x" });
    await callTool(ana.key, "purge_artifact", { artifact_id: id });
    const at = new Date();
    const batch = env.STORE.batch.bind(env.STORE);
    const audit = spyOn(env.STORE, "batch").mockImplementation(async (statements: Statement[]) => {
      if (statements.some((entry) => entry.params.includes("artifact.purge"))) throw new Error("audit unavailable");
      return batch(statements);
    });
    await expect(purgeDueArtifacts(assertConfig(env), at, unhurried())).rejects.toThrow("audit unavailable");
    expect(await blobsOf(id)).toEqual([]);
    const row = await env.STORE.first<{ purged_at: string }>("SELECT purged_at FROM artifacts WHERE id = ?", [id]);
    expect(row?.purged_at).toStartWith("claiming:");
    expect((await events()).filter((event) => event.action === "artifact.purge")).toHaveLength(0);
    audit.mockRestore();
    expect(await purgeDueArtifacts(assertConfig(env), new Date(at.getTime() + 30_001), unhurried())).toEqual({ due: 1, purged: 1, unfinished: 0 });
    expect((await events()).filter((event) => event.action === "artifact.purge")).toHaveLength(1);
  });

  test("runs from the Worker's scheduled handler at the time the trigger was due", async () => {
    const id = await publish(ana, { title: "Cron", html: "x" });
    await callTool(ana.key, "delete_artifact", { artifact_id: id });
    await worker.scheduled({ scheduledTime: later(1).getTime() }, env);
    expect(await blobsOf(id)).toHaveLength(1);
    await worker.scheduled({ scheduledTime: later(31).getTime() }, env);
    expect(await blobsOf(id)).toEqual([]);
  });

  test("a job that fails is logged, and the jobs after it still run", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const broken: Job = { name: "broken", budgetMs: 1000, run: async () => Promise.reject(new Error("boom")) };
    const after: Job = { name: "after", budgetMs: 1000, run: async () => ({ ran: true }) };
    try {
      const results = await runJobs(assertConfig(env), new Date(), [broken, after]);
      expect(results.broken.error).toContain("boom");
      expect(results.after).toEqual({ ran: true });
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  test("TRASH_DAYS sets the window, and a value that is not a whole number of days is refused", async () => {
    env = buildEnv({ TRASH_DAYS: "2" });
    ana = await person("ana@string.example");
    const id = await publish(ana, { title: "Short", html: "x" });
    await callTool(ana.key, "delete_artifact", { artifact_id: id });
    expect(await purgeAt(later(1))).toEqual({ "purge-trash": { due: 0, purged: 0, unfinished: 0 } });
    expect(await purgeAt(later(3))).toEqual({ "purge-trash": { due: 1, purged: 1, unfinished: 0 } });
    expect((await (await viewerPage(id, ana)).text())).toContain("Deleted");
    const kept = await publish(ana, { title: "Kept", html: "x" });
    expect(await (await viewerPage(kept, ana)).text()).toContain("Its owner can restore it from the trash for 2 days.");

    for (const value of ["-1", "1.5", "a week", "3651"]) expect(() => assertConfig(buildEnv({ TRASH_DAYS: value }))).toThrow("TRASH_DAYS");
  });

  test("an organization's trash_days setting sets its window, and one that is not a whole number of days leaves TRASH_DAYS", async () => {
    const window = async (settings: string) => {
      await env.STORE.run("INSERT INTO organizations (id, name, settings, created_at) VALUES ('team', 'Staff', ?, ?) ON CONFLICT (id) DO UPDATE SET settings = excluded.settings", [
        settings,
        NOW()
      ]);
      const id = await publish(ana, { title: "Page", html: "x" });
      await callTool(ana.key, "delete_artifact", { artifact_id: id });
      const row = (await env.STORE.first<{ deleted_at: string; purge_after: string }>("SELECT deleted_at, purge_after FROM artifacts WHERE id = ?", [id]))!;
      return (Date.parse(row.purge_after) - Date.parse(row.deleted_at)) / DAY;
    };
    expect(await window(JSON.stringify({ trash_days: 3 }))).toBe(3);
    expect(await window(JSON.stringify({ trash_days: 0 }))).toBe(0);
    for (const kept of [{}, { trash_days: "" }, { trash_days: "7" }, { trash_days: true }, { trash_days: 1.5 }, { trash_days: -1 }, { trash_days: "soon" }]) {
      expect(await window(JSON.stringify(kept))).toBe(30);
    }
  });
});

describe("Delete now", () => {
  const PURGES: Record<string, (id: string) => Promise<void>> = {
    "the browser, from the trash": async (id) => {
      await callTool(ana.key, "delete_artifact", { artifact_id: id });
      const response = await form(ana, `/a/${id}/purge`);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("/?tab=trash");
    },
    "MCP purge_artifact, from the trash": async (id) => {
      await callTool(ana.key, "delete_artifact", { artifact_id: id });
      const result = await callTool(ana.key, "purge_artifact", { artifact_id: id });
      expect(result.structuredContent).toMatchObject({ id, deleted: true, purge_after: expect.any(String), purged_at: null });
    },
    "REST DELETE with purge=true, on a live artifact": async (id) => {
      const response = await rest(ana.key, "DELETE", `/api/v1/artifacts/${id}?purge=true`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id, deleted: true, purged_at: null });
    }
  };

  for (const [surface, purge] of Object.entries(PURGES)) {
    test(`through ${surface}, ends the window at once: the trash drops it, nothing restores it, and the next run purges it`, async () => {
      const id = await publish(ana, { title: "Secret", html: "x", visibility: "org" });
      await purge(id);
      expect((await viewerPage(id, ben)).status).toBe(410);
      expect(await listed(ana, "trash")).toEqual([]);
      expect((await callTool(ana.key, "restore_artifact", { artifact_id: id })).content[0].text).toContain("cannot be restored");
      const requested = (await events()).filter((event) => event.action === "artifact.purge_requested");
      expect(requested).toHaveLength(1);
      const detail = JSON.parse(requested[0].detail);
      expect(Date.parse(detail.purge_after)).toBeLessThanOrEqual(Date.now());
      expect(await purgeAt(new Date())).toEqual({ "purge-trash": { due: 1, purged: 1, unfinished: 0 } });
      expect(await blobsOf(id)).toEqual([]);
    });
  }

  test("a plain DELETE only moves the artifact to the trash, and any other purge value is refused", async () => {
    const trashed = await publish(ana, { title: "Trashed", html: "x" });
    expect((await rest(ana.key, "DELETE", `/api/v1/artifacts/${trashed}`)).status).toBe(200);
    expect(await listed(ana, "trash")).toEqual([trashed]);

    const kept = await publish(ana, { title: "Kept", html: "x" });
    for (const query of ["?purge=false", "?purge=1", "?purge=True"]) {
      const response = await rest(ana.key, "DELETE", `/api/v1/artifacts/${kept}${query}`);
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: { message: string } }).error.message).toContain("purge must be true");
    }
    expect((await viewerPage(kept, ana)).status).toBe(200);
    expect(await purgeAt(new Date())).toEqual({ "purge-trash": { due: 0, purged: 0, unfinished: 0 } });
  });
});

describe("a database a person has not migrated to 0005 yet", () => {
  beforeEach(async () => {
    env = buildEnv({}, "0005");
    ana = await person("ana@string.example");
  });

  test("still trashes on delete, keeping the files and answering 410; the trash itself is not enabled, and the job skips", async () => {
    const id = await publish(ana, { title: "Before", html: "x", visibility: "public" });
    const deleted = (await callTool(ana.key, "delete_artifact", { artifact_id: id })).structuredContent;
    const purgeAfter = deleted.purge_after;
    expect(Math.abs(Date.parse(purgeAfter) - later(30).getTime())).toBeLessThan(60_000);
    expect(deleted).toMatchObject({ id, deleted: true, purged_at: null });
    expect(await blobsOf(id)).toHaveLength(1);
    expect((await viewerPage(id)).status).toBe(410);
    expect((await callTool(ana.key, "read_artifact", { artifact_id: id })).content[0].text).toContain("This artifact was deleted on");
    const event = (await events()).at(-1);
    expect(JSON.parse(event?.detail ?? "{}").purge_after).toBe(purgeAfter);

    for (const [tool, args] of [
      ["list_artifacts", { scope: "trash" }],
      ["restore_artifact", { artifact_id: id }],
      ["purge_artifact", { artifact_id: id }]
    ] as const) {
      expect((await callTool(ana.key, tool, args)).content[0].text).toContain("The trash is not enabled yet");
    }
    expect((await rest(ana.key, "GET", "/api/v1/artifacts?scope=trash")).status).toBe(503);
    expect((await rest(ana.key, "POST", `/api/v1/artifacts/${id}/restore`)).status).toBe(503);
    expect((await rest(ana.key, "DELETE", `/api/v1/artifacts/${id}?purge=true`)).status).toBe(503);
    const trashTab = await send(new Request(`${APP}/?tab=trash`, { headers: { cookie: ana.cookie } }));
    expect(trashTab.status).toBe(200);
    expect(await trashTab.text()).toContain("The trash is not enabled yet.");
    expect(await purgeAt(later(31))).toEqual({ "purge-trash": { skipped: "migration 0005_trash.sql is not applied" } });
    expect(await blobsOf(id)).toHaveLength(1);
  });

  test("once migrated, what the trash code deleted keeps the purge date its event recorded, and what was deleted before the trash counts as purged", async () => {
    const trashed = await publish(ana, { title: "Trashed", html: "x" });
    const trashedAt = (await callTool(ana.key, "delete_artifact", { artifact_id: trashed })).structuredContent.purge_after;
    // Deleted by the Worker from before the trash: the files went at once, and the event had no purge date.
    const legacy = await publish(ana, { title: "Legacy", html: "x" });
    await env.STORE.run("UPDATE artifacts SET deleted_at = ? WHERE id = ?", ["2026-10-17T09:00:00.000Z", legacy]);
    await env.STORE.run("INSERT INTO events (at, actor_id, action, artifact_id, detail) VALUES (?, ?, 'artifact.delete', ?, ?)", [
      "2026-10-17T09:00:00.000Z",
      ana.id,
      legacy,
      JSON.stringify({ title: "Legacy", surface: "mcp" })
    ]);
    await env.FILES.delete(await blobsOf(legacy));

    await applyMigrationTo(env.STORE, "0005_trash.sql");
    const rows = await env.STORE.query("SELECT id, purge_after, purged_at FROM artifacts ORDER BY title");
    expect(rows).toEqual([
      { id: legacy, purge_after: "2026-10-17T09:00:00.000Z", purged_at: "2026-10-17T09:00:00.000Z" },
      { id: trashed, purge_after: trashedAt, purged_at: null }
    ]);
    expect(await listed(ana, "trash")).toEqual([trashed]);
    expect((await callTool(ana.key, "restore_artifact", { artifact_id: legacy })).content[0].text).toBe(
      "This artifact was purged on 2026-10-17; it cannot be restored"
    );
    expect((await callTool(ana.key, "restore_artifact", { artifact_id: trashed })).isError).toBeUndefined();
    expect((await callTool(ana.key, "read_artifact", { artifact_id: trashed })).structuredContent.file.content).toBe("x");
    expect(await purgeAt(later(31))).toEqual({ "purge-trash": { due: 0, purged: 0, unfinished: 0 } });
  });
});
