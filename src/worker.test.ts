import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { publishArtifact } from "./artifacts";
import { assertKeyCaller, SESSION_COOKIE } from "./auth";
import { assertConfig } from "./config";
import { LINKS_TAG } from "./content";
import { base64URLEncode } from "./crypto_helpers";
import { createService, createSession, mintKey, recordSignIn } from "./identity";
import { LOGIN_COOKIE } from "./login/provider";
import type { Blobs } from "./store/blobs";
import type { Store } from "./store/store";
import { APP, blobKeys, buildEnv, CONTENT, FakeContext, fakeS3 } from "./testing/fakes";
import { asServed } from "./testing/pages";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const NOW = () => new Date().toISOString();

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

const send = (request: Request) => worker.fetch(request, env, ctx);

/** Someone who signed in through Clerk, with the organization its claim reported. */
async function seedUser(email: string, organizationID: string | null = null): Promise<{ id: string; cookie: string }> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const token = await createSession(env.STORE, user.id, new Date(), 1);
  return { id: user.id, cookie: `${SESSION_COOKIE}=${token}` };
}

async function seedKey(principalID: string, options: { scope?: "read" | "write"; canActAs?: boolean; expiresAt?: string } = {}) {
  const { secret } = await mintKey(
    env.STORE,
    {
      principalID,
      name: "test",
      scope: options.scope ?? "write",
      canActAs: options.canActAs ?? false,
      createdBy: principalID,
      expiresAt: options.expiresAt ?? null
    },
    NOW()
  );
  return secret;
}

async function rpc(secret: string | null, body: unknown, headers: Record<string, string> = {}) {
  return send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(secret ? { authorization: `Bearer ${secret}` } : {}), ...headers },
      body: JSON.stringify(body)
    })
  );
}

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };

async function callTool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<ToolResult> {
  const response = await rpc(secret, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, headers);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { result: ToolResult };
  return body.result;
}

async function publish(secret: string, args: Record<string, unknown>, headers: Record<string, string> = {}) {
  const result = await callTool(secret, "publish_artifact", args, headers);
  if (result.isError) throw new Error(result.content[0].text);
  return result.structuredContent as { id: string; url: string; version: number; visibility: string; owner: { email: string } };
}

/** The iframe URL the viewer page hands a browser, which is how anyone reaches artifact bytes. */
async function frameURL(id: string, cookie?: string): Promise<string> {
  const page = await send(new Request(`${APP}/a/${id}`, { headers: cookie ? { cookie } : {} }));
  expect(page.status).toBe(200);
  const match = (await page.text()).match(/<iframe class="frame" src="([^"]+)"/);
  if (!match) throw new Error("viewer page has no iframe");
  return match[1].replace(/&amp;/g, "&");
}

describe("MCP protocol", () => {
  test("initialize negotiates a supported version and lists tools", async () => {
    const user = await seedUser("ana@string.example");
    const secret = await seedKey(user.id);
    const init = await rpc(secret, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
    const initBody = (await init.json()) as any;
    expect(initBody.result.protocolVersion).toBe("2025-06-18");
    expect(initBody.result.capabilities.tools).toBeDefined();

    const unknownVersion = (await (await rpc(secret, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } })).json()) as any;
    expect(unknownVersion.result.protocolVersion).toBe("2025-11-25");

    const notified = await rpc(secret, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notified.status).toBe(202);

    const list = (await (await rpc(secret, { jsonrpc: "2.0", id: 3, method: "tools/list" })).json()) as any;
    expect(list.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
      "append_entry",
      "approve_review_request",
      "claim_entry",
      "create_agent",
      "create_comment",
      "create_project",
      "create_share_link",
      "create_webhook",
      "delete_artifact",
      "delete_comment",
      "delete_data_file",
      "delete_project",
      "delete_state",
      "delete_webhook",
      "diff_versions",
      "download_artifact",
      "edit_artifact",
      "edit_entry",
      "export_organization",
      "favorite_resource",
      "fork_artifact",
      "fork_project",
      "get_artifact_analytics",
      "get_export",
      "get_notification_settings",
      "get_project_analytics",
      "get_review_request",
      "import_file",
      "import_organization",
      "import_state",
      "import_url",
      "invite_member",
      "list_agents",
      "list_artifacts",
      "list_audit_events",
      "list_comments",
      "list_data_files",
      "list_events",
      "list_grants",
      "list_keys",
      "list_members",
      "list_page_errors",
      "list_projects",
      "list_review_requests",
      "list_share_links",
      "list_state",
      "list_subscriptions",
      "list_templates",
      "list_versions",
      "list_webhook_deliveries",
      "list_webhooks",
      "move_artifact",
      "preview_link",
      "publish_artifact",
      "purge_artifact",
      "read_artifact",
      "read_entry",
      "read_project",
      "read_state",
      "reject_review_request",
      "release_entry",
      "remove_member",
      "replay_webhook_delivery",
      "reply_to_comment",
      "resolve_comment",
      "restore_artifact",
      "restore_version",
      "revoke_key",
      "revoke_share_link",
      "search_artifacts",
      "set_member_role",
      "set_template",
      "share_analytics",
      "share_resource",
      "subscribe_resource",
      "supersede_entry",
      "unfavorite_resource",
      "unshare_resource",
      "unsubscribe_resource",
      "update_artifact_settings",
      "update_notification_settings",
      "update_project",
      "update_share_link",
      "update_webhook",
      "verify_entry",
      "whoami",
      "write_data_file",
      "write_entry",
      "write_state"
    ]);
    const missing = (await (await rpc(secret, { jsonrpc: "2.0", id: 4, method: "prompts/list" })).json()) as any;
    expect(missing.error.code).toBe(-32601);
  });

  test("requires a valid bearer key", async () => {
    const none = await rpc(null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain("Bearer");
    const user = await seedUser("ana@string.example");
    const expired = await seedKey(user.id, { expiresAt: "2000-01-01T00:00:00.000Z" });
    expect((await rpc(expired, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
    const forged = await rpc("sk_art_not-a-real-key", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(forged.status).toBe(401);
    expect((await send(new Request(`${APP}/mcp`))).status).toBe(405);
  });

  test("a revoked key stops working", async () => {
    const user = await seedUser("ana@string.example");
    const secret = await seedKey(user.id);
    const keys = await env.STORE.query<{ id: string }>("SELECT id FROM api_keys");
    const revoke = await send(
      new Request(`${APP}/keys/${keys[0].id}/revoke`, { method: "POST", headers: { cookie: user.cookie, origin: APP }, body: new URLSearchParams() })
    );
    expect(revoke.status).toBe(303);
    expect((await rpc(secret, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
  });
});

/** An index.html beside a file that a store with a small upload limit refuses. */
const BIG_SITE = [
  { path: "index.html", content: "<p>big</p>" },
  { path: "big.txt", content: "x".repeat(2048) }
];

/** Who a request with `secret` acts as, to call publishArtifact with stores of a test's own. */
const keyCaller = (secret: string) =>
  assertKeyCaller(assertConfig(env), new Request(`${APP}/mcp`, { headers: { authorization: `Bearer ${secret}` } }), ctx, "mcp");

/**
 * `blobs`, whose puts land 300 ms late, as a big upload does, except a put of `refused`, which fails at once.
 * started() says whether a put has begun, and landed() waits for every one.
 */
function slowUploads(blobs: Blobs, refused: string | null) {
  const puts: Promise<void>[] = [];
  const slow: Blobs = {
    put: (key, bytes, contentType) => {
      if (refused && key.endsWith(`/${refused}`)) return Promise.reject(new Error(`storage refused ${refused}`));
      const put = Bun.sleep(300).then(() => blobs.put(key, bytes, contentType));
      puts.push(put);
      return put;
    },
    get: (key, range) => blobs.get(key, range),
    delete: (keys) => blobs.delete(keys),
    list: (prefix, cursor) => blobs.list(prefix, cursor)
  };
  return { blobs: slow, started: () => puts.length > 0, landed: () => Promise.allSettled(puts) };
}

/** `store`, whose check for review requests fails once `failing` says so, as a database that goes away mid-publish. */
function failingReviews(store: Store, failing: () => boolean): Store {
  return new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "hasTable") return typeof value === "function" ? value.bind(target) : value;
      return async (table: string) => {
        // WHY: answered a turn later, by when a publish has started the uploads that run beside its review.
        await null;
        if (table === "review_requests" && failing()) throw new Error("the database went away");
        return target.hasTable(table);
      };
    }
  });
}

describe("publishing", () => {
  test("creates a private artifact, then versions it at the same id", async () => {
    const ana = await seedUser("ana@string.example");
    const secret = await seedKey(ana.id);
    const created = await publish(secret, { title: "Q3 plan", html: "<h1>v1</h1>" });
    expect(created.visibility).toBe("private");
    expect(created.version).toBe(1);
    expect(created.url).toBe(`${APP}/a/${created.id}`);

    const updated = await publish(secret, { artifact_id: created.id, html: "<h1>v2</h1>", message: "second", expected_version: 1 });
    expect(updated.id).toBe(created.id);
    expect(updated.version).toBe(2);

    const read = await callTool(secret, "read_artifact", { artifact_id: created.id });
    expect(read.structuredContent.file.content).toBe("<h1>v2</h1>");
    const old = await callTool(secret, "read_artifact", { artifact_id: created.id, version: 1 });
    expect(old.structuredContent.file.content).toBe("<h1>v1</h1>");

    const stale = await callTool(secret, "publish_artifact", { artifact_id: created.id, html: "x", expected_version: 1 });
    expect(stale.isError).toBe(true);
    expect(stale.content[0].text).toContain("version 2");
    const conflict = { message: stale.content[0].text, code: "version_conflict", current_version: 2 };
    expect(stale.structuredContent).toEqual({ error: { status: 409, ...conflict } });
    const staleREST = await send(
      new Request(`${APP}/api/v1/artifacts/${created.id}/versions`, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({ html: "x", expected_version: 1 })
      })
    );
    expect(staleREST.status).toBe(409);
    expect(await staleREST.json()).toEqual({ error: conflict });

    const versions = await callTool(secret, "list_versions", { artifact_id: created.id });
    expect(versions.structuredContent.versions.map((entry: { version: number }) => entry.version)).toEqual([2, 1]);
  });

  test("multi-file artifacts serve relative assets, binary included", async () => {
    const ana = await seedUser("ana@string.example");
    const secret = await seedKey(ana.id);
    const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
    const created = await publish(secret, {
      title: "Site",
      files: [
        { path: "index.html", content: '<link rel="stylesheet" href="assets/site.css"><img src="logo.png">' },
        { path: "assets/site.css", content: "body{color:red}" },
        { path: "logo.png", content: base64URLEncode(png), encoding: "base64" }
      ]
    });
    const frame = await frameURL(created.id, ana.cookie);
    expect(frame.startsWith(`${CONTENT}/t/`)).toBe(true);
    const css = await send(new Request(new URL("assets/site.css", frame)));
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(await css.text()).toBe("body{color:red}");
    const image = await send(new Request(new URL("logo.png", frame)));
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(png);
    expect((await send(new Request(new URL("missing.js", frame)))).status).toBe(404);
  });

  test("rejects unsafe paths, a missing index.html, and read-only keys", async () => {
    const ana = await seedUser("ana@string.example");
    const secret = await seedKey(ana.id);
    for (const path of ["../escape.html", "/abs.html", "a//b.html", "dir/./x.html", "sp ace.html"]) {
      const result = await callTool(secret, "publish_artifact", {
        title: "x",
        files: [{ path: "index.html", content: "" }, { path, content: "" }]
      });
      expect(result.isError).toBe(true);
    }
    const noEntry = await callTool(secret, "publish_artifact", { title: "x", files: [{ path: "page.html", content: "" }] });
    expect(noEntry.content[0].text).toContain("index.html");
    const noTitle = await callTool(secret, "publish_artifact", { html: "x" });
    expect(noTitle.isError).toBe(true);

    const reader = await seedKey(ana.id, { scope: "read" });
    const denied = await callTool(reader, "publish_artifact", { title: "x", html: "x" });
    expect(denied.content[0].text).toContain("read-only");
  });

  test("a version holds as many files and megabytes as MAX_FILES and MAX_MEGABYTES allow", async () => {
    env = buildEnv({ MAX_FILES: "2", MAX_MEGABYTES: "1" });
    const secret = await seedKey((await seedUser("ana@string.example")).id);
    const file = (path: string, bytes = 1) => ({ path, content: "x".repeat(bytes) });
    const tooMany = await callTool(secret, "publish_artifact", { title: "x", files: [file("index.html"), file("a.css"), file("b.js")] });
    expect(tooMany.content[0].text).toContain("At most 2 files per artifact");
    const tooBig = await callTool(secret, "publish_artifact", { title: "x", files: [file("index.html", 1024 * 1024 + 1)] });
    expect(tooBig.content[0].text).toContain("at most 1 MB");
    const fits = await callTool(secret, "publish_artifact", { title: "x", files: [file("index.html", 1024 * 1024 - 1), file("a.css")] });
    expect(fits.isError).toBeUndefined();
  });

  test("losing a race for the next version is a conflict, and the loser's files are removed", async () => {
    const ana = await seedUser("ana@string.example");
    const secret = await seedKey(ana.id);
    const created = await publish(secret, { title: "Race", html: "v1" });
    // A racer that has already claimed version 2 but whose artifact update has not landed yet.
    await env.STORE.run(
      "INSERT INTO versions (artifact_id, version, title, blob_prefix, files, bytes, created_by, created_at) VALUES (?, 2, 'Race', 'racer', '[]', 0, ?, ?)",
      [created.id, ana.id, NOW()]
    );
    const lost = await callTool(secret, "publish_artifact", { artifact_id: created.id, html: "mine" });
    expect(lost.isError).toBe(true);
    expect(lost.content[0].text).toContain("same moment");
    expect(await blobKeys(env.FILES)).toHaveLength(1);
  });

  test("a refused upload removes every file the publish stored, one that lands after the refusal included", async () => {
    const caller = await keyCaller(await seedKey((await seedUser("ana@string.example")).id));
    const slow = slowUploads(env.FILES, "big.txt");
    const publishing = publishArtifact({ ...assertConfig(env), blobs: slow.blobs }, caller, { title: "Big", files: BIG_SITE });
    await expect(publishing).rejects.toThrow("storage refused big.txt");
    await slow.landed();
    expect(await blobKeys(env.FILES)).toEqual([]);
  });

  test("a publish whose review fails while its files upload removes them once they land", async () => {
    const caller = await keyCaller(await seedKey((await seedUser("ana@string.example")).id));
    const slow = slowUploads(env.FILES, null);
    const config = { ...assertConfig(env), store: failingReviews(env.STORE, slow.started), blobs: slow.blobs };
    await expect(publishArtifact(config, caller, { title: "Big", files: BIG_SITE })).rejects.toThrow("the database went away");
    await slow.landed();
    expect(await blobKeys(env.FILES)).toEqual([]);
  });

  test("a file the store refuses for its size is a 413 that names it, with the most the store takes when it says", async () => {
    const secret = await seedKey((await seedUser("ana@string.example")).id);
    const refusing = (status: number, body: string) =>
      fakeS3((request) => {
        if (request.method === "PUT" && request.url.pathname.endsWith("/big.txt")) return new Response(body, { status });
        return new Response(request.method === "GET" ? "<ListBucketResult></ListBucketResult>" : "");
      }).blobs;
    // Supabase Storage's answer to a file over its upload limit, which names no limit.
    env.FILES = refusing(
      413,
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Error><Resource>artifacts/x/big.txt</Resource><Code>EntityTooLarge</Code><Message>The object exceeded the maximum allowed size</Message></Error>'
    );
    const message = `"big.txt" is 2.0 KB, too large for this instance's file storage`;
    const refused = await callTool(secret, "publish_artifact", { title: "Big", files: BIG_SITE });
    expect(refused).toMatchObject({ isError: true, content: [{ text: message }], structuredContent: { error: { status: 413, message } } });
    const viaREST = await send(
      new Request(`${APP}/api/v1/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({ title: "Big", files: BIG_SITE })
      })
    );
    expect(viaREST.status).toBe(413);
    expect(await viaREST.json()).toEqual({ error: { message } });

    // AWS answers EntityTooLarge with a 400, and says the most it takes.
    env.FILES = refusing(400, "<Error><Code>EntityTooLarge</Code><ProposedSize>2048</ProposedSize><MaxSizeAllowed>1024</MaxSizeAllowed></Error>");
    const limited = await callTool(secret, "publish_artifact", { title: "Big", files: BIG_SITE });
    expect(limited.structuredContent).toEqual({ error: { status: 413, message: `${message}, which takes at most 1.0 KB a file` } });

    // A proxy in front of the store answers with a 413 of its own, a page rather than S3's XML.
    env.FILES = refusing(413, "<html><body><h1>413 Request Entity Too Large</h1></body></html>");
    expect((await callTool(secret, "publish_artifact", { title: "Big", files: BIG_SITE })).structuredContent).toEqual({ error: { status: 413, message } });
  });

  test("a viewer cannot publish a new version: that needs the editor role", async () => {
    const ana = await seedUser("ana@string.example");
    const ben = await seedUser("ben@string.example");
    const created = await publish(await seedKey(ana.id), { title: "Shared", html: "a", visibility: "org" });
    const result = await callTool(await seedKey(ben.id), "publish_artifact", { artifact_id: created.id, html: "b" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Publishing to this artifact needs the editor role, and you have viewer");
  });
});

describe("visibility", () => {
  test("private is the owner only, org is any account, public is anyone with the link", async () => {
    const ana = await seedUser("ana@string.example");
    const ben = await seedUser("ben@string.example");
    const anaKey = await seedKey(ana.id);
    const benKey = await seedKey(ben.id);
    const created = await publish(anaKey, { title: "Draft", html: "<p>hi</p>" });

    expect((await callTool(benKey, "read_artifact", { artifact_id: created.id })).isError).toBe(true);
    const benList = await callTool(benKey, "list_artifacts", {});
    expect(benList.structuredContent.artifacts).toHaveLength(0);
    const signedOut = await send(new Request(`${APP}/a/${created.id}`));
    expect(signedOut.status).toBe(302);
    expect(signedOut.headers.get("location")).toBe(`/auth/login?return=${encodeURIComponent(`/a/${created.id}`)}`);

    await callTool(anaKey, "update_artifact_settings", { artifact_id: created.id, visibility: "org" });
    expect((await callTool(benKey, "read_artifact", { artifact_id: created.id })).isError).toBeUndefined();
    const orgList = await callTool(benKey, "list_artifacts", { scope: "org" });
    expect(orgList.structuredContent.artifacts.map((artifact: { id: string }) => artifact.id)).toEqual([created.id]);

    await callTool(anaKey, "update_artifact_settings", { artifact_id: created.id, visibility: "public" });
    const anonymousFrame = await frameURL(created.id);
    const anonymous = await send(new Request(anonymousFrame));
    expect(anonymous.status).toBe(200);
    expect(anonymous.headers.get("content-security-policy")).toStartWith("sandbox allow-scripts");
    expect(await anonymous.text()).toBe(asServed("<p>hi</p>"));

    // Narrowing visibility revokes a view link already handed out.
    await callTool(anaKey, "update_artifact_settings", { artifact_id: created.id, visibility: "private" });
    expect((await send(new Request(anonymousFrame))).status).toBe(404);
  });

  test("content and app routes never cross hosts, and tokens cannot be forged", async () => {
    const ana = await seedUser("ana@string.example");
    const created = await publish(await seedKey(ana.id), { title: "x", html: "x" });
    const frame = await frameURL(created.id, ana.cookie);
    expect((await send(new Request(`${CONTENT}/`, { headers: { cookie: ana.cookie } }))).status).toBe(404);
    expect((await send(new Request(`${CONTENT}/mcp`, { method: "POST" }))).status).toBe(405);
    expect(await (await send(new Request(`${APP}${new URL(frame).pathname}`))).text()).not.toBe("x");
    const tampered = frame.replace(`.${ana.id}.`, ".anon.");
    expect((await send(new Request(tampered))).status).toBe(404);
  });

  test("delete stops the link working for everyone at once and keeps the files for the trash", async () => {
    const ana = await seedUser("ana@string.example");
    const anaKey = await seedKey(ana.id);
    const created = await publish(anaKey, { title: "Gone soon", html: "x", visibility: "public" });
    const frame = await frameURL(created.id);
    const deleted = await callTool(anaKey, "delete_artifact", { artifact_id: created.id });
    expect(deleted.structuredContent.deleted).toBe(true);
    await ctx.settle();
    expect(await blobKeys(env.FILES)).toHaveLength(1);
    expect((await send(new Request(frame))).status).toBe(410);
    expect((await callTool(anaKey, "read_artifact", { artifact_id: created.id })).isError).toBe(true);
  });

  test("a HEAD to the content host answers headers alone and lets go of the stored file", async () => {
    const ana = await seedUser("ana@string.example");
    const created = await publish(await seedKey(ana.id), { title: "Head", html: "<h1>x</h1>", visibility: "public" });
    const frame = await frameURL(created.id);
    let cancelled = false;
    const read = env.FILES.get.bind(env.FILES);
    const get = spyOn(env.FILES, "get").mockImplementation(async (key: string) => {
      const object = await read(key);
      await object?.body.cancel();
      return object && { ...object, body: new ReadableStream<Uint8Array>({ cancel: () => void (cancelled = true) }) };
    });
    try {
      const head = await send(new Request(frame, { method: "HEAD" }));
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe(String(asServed("<h1>x</h1>").length));
      expect(await head.text()).toBe("");
      expect(cancelled).toBe(true);
    } finally {
      get.mockRestore();
    }
  });

  test("a file the manifest lists but storage lacks is logged as missing from storage on every read path", async () => {
    const ana = await seedUser("ana@string.example");
    const anaKey = await seedKey(ana.id);
    const created = await publish(anaKey, { title: "Lost", html: "<h1>x</h1>" });
    const frame = await frameURL(created.id, ana.cookie);
    await env.FILES.delete(await blobKeys(env.FILES));
    const call = (name: string, args: Record<string, unknown>) =>
      rpc(anaKey, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await send(new Request(frame))).status).toBe(500);
      expect((await call("read_artifact", { artifact_id: created.id })).status).toBe(500);
      expect((await call("update_artifact_settings", { artifact_id: created.id, visibility: "public" })).status).toBe(500);
      const missing = log.mock.calls.map(([entry]) => String(entry)).filter((entry) => entry.includes("is in the manifest"));
      expect(missing).toHaveLength(3);
      for (const entry of missing) expect(entry).toContain("index.html is in the manifest but not in storage");
    } finally {
      log.mockRestore();
    }
  });

  test("list pages with a cursor and filters by title", async () => {
    const ana = await seedUser("ana@string.example");
    const secret = await seedKey(ana.id);
    for (const title of ["alpha", "beta", "gamma"]) await publish(secret, { title, html: title });
    const first = await callTool(secret, "list_artifacts", { scope: "mine", limit: 2 });
    expect(first.structuredContent.artifacts).toHaveLength(2);
    const second = await callTool(secret, "list_artifacts", { scope: "mine", limit: 2, cursor: first.structuredContent.next_cursor });
    expect(second.structuredContent.artifacts).toHaveLength(1);
    expect(second.structuredContent.next_cursor).toBeNull();
    const seen = [...first.structuredContent.artifacts, ...second.structuredContent.artifacts].map((artifact: { title: string }) => artifact.title);
    expect(seen.sort()).toEqual(["alpha", "beta", "gamma"]);
    const filtered = await callTool(secret, "list_artifacts", { query: "amm" });
    expect(filtered.structuredContent.artifacts.map((artifact: { title: string }) => artifact.title)).toEqual(["gamma"]);
  });

  test("title search ignores case and reads % and _ literally, whatever the database", async () => {
    const ana = await seedUser("ana@string.example");
    const secret = await seedKey(ana.id);
    for (const title of ["Quarterly Report", "100% done", "file_name"]) await publish(secret, { title, html: title });
    const titles = async (query: string) =>
      (await callTool(secret, "list_artifacts", { query })).structuredContent.artifacts.map((artifact: { title: string }) => artifact.title);
    expect(await titles("quarterly")).toEqual(["Quarterly Report"]);
    expect(await titles("REPORT")).toEqual(["Quarterly Report"]);
    expect(await titles("0% d")).toEqual(["100% done"]);
    expect(await titles("e_n")).toEqual(["file_name"]);
    expect(await titles("%")).toEqual(["100% done"]);
  });

  test("title search finds titles of any length, past the 50 bytes D1 takes in a LIKE pattern, over MCP and REST", async () => {
    const ana = await seedUser("ana@string.example");
    const secret = await seedKey(ana.id);
    const long = `Quarterly revenue ${"by region ".repeat(18)}ok`;
    const wide = "四半期売上報告書と来期の見通し、地域別";
    for (const title of [long, wide, "Other"]) await publish(secret, { title, html: "x" });
    const titles = async (query: string) =>
      (await callTool(secret, "list_artifacts", { query })).structuredContent.artifacts.map((artifact: { title: string }) => artifact.title);
    expect(await titles(long.slice(0, 49))).toEqual([long]);
    expect(await titles(long.toLowerCase())).toEqual([long]);
    expect(await titles(wide.slice(0, 17))).toEqual([wide]);
    expect(await titles(`${long}!`)).toEqual([]);
    const viaREST = await send(new Request(`${APP}/api/v1/artifacts?${new URLSearchParams({ q: long, sort: "title" })}`, { headers: { authorization: `Bearer ${secret}` } }));
    expect(viaREST.status).toBe(200);
    expect(((await viaREST.json()) as { artifacts: { title: string }[] }).artifacts.map((artifact) => artifact.title)).toEqual([long]);
  });
});

describe("services acting for people", () => {
  test("a delegated key publishes as the person and records the service", async () => {
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = await seedKey(helpdesk.id, { canActAs: true });
    const created = await publish(delegated, { title: "Report for Cara", html: "x" }, { "x-act-as": "cara@string.example" });
    expect(created.owner.email).toBe("cara@string.example");

    const cara = await seedUser("cara@string.example");
    const caraKey = await seedKey(cara.id);
    const versions = await callTool(caraKey, "list_versions", { artifact_id: created.id });
    expect(versions.structuredContent.versions[0]).toMatchObject({ published_by: "helpdesk", on_behalf_of: "cara" });
    const event = await env.STORE.first<Record<string, string>>("SELECT actor_id, on_behalf_of, action FROM events");
    expect(event).toEqual({ actor_id: helpdesk.id, on_behalf_of: cara.id, action: "artifact.create" });

    const own = await callTool(delegated, "list_artifacts", { scope: "mine" });
    expect(own.structuredContent.artifacts).toHaveLength(0);
  });

  test("delegation needs a key granted it and an email address", async () => {
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const plain = await seedKey(helpdesk.id);
    const refused = await rpc(plain, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "x-act-as": "cara@string.example" });
    expect(refused.status).toBe(403);
    const delegated = await seedKey(helpdesk.id, { canActAs: true });
    const notAnEmail = await rpc(delegated, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "x-act-as": "eve" });
    expect(notAnEmail.status).toBe(403);
  });

  test("a customer's artifact lives in the team once they join it, and org needs that", async () => {
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = await seedKey(helpdesk.id, { canActAs: true });
    const withoutOrganization = { "x-act-as": "Buyer@Example.com" };
    const created = await publish(delegated, { title: "Your crawl report", html: "<p>report</p>" }, withoutOrganization);
    expect(created.owner.email).toBe("buyer@example.com");
    expect(created.visibility).toBe("private");

    const orgOnCreate = await callTool(delegated, "publish_artifact", { title: "x", html: "x", visibility: "org" }, withoutOrganization);
    expect(orgOnCreate.isError).toBe(true);
    expect(orgOnCreate.content[0].text).toContain("has no team, so their artifacts can be private or public, not org");
    const orgLater = await callTool(delegated, "update_artifact_settings", { artifact_id: created.id, visibility: "org" }, withoutOrganization);
    expect(orgLater.isError).toBe(true);
    expect(await blobKeys(env.FILES)).toHaveLength(1);

    // Once they sign in they are in the team, and so is the page they share with it.
    await seedUser("buyer@example.com", "team");
    const shared = await callTool(delegated, "update_artifact_settings", { artifact_id: created.id, visibility: "org" }, withoutOrganization);
    expect(shared.structuredContent.visibility).toBe("org");
    const row = await env.STORE.first<{ organization_id: string }>("SELECT organization_id FROM artifacts WHERE id = ?", [created.id]);
    expect(row?.organization_id).toBe("team");
    const staff = await seedUser("ana@string.example");
    expect((await callTool(await seedKey(staff.id), "read_artifact", { artifact_id: created.id })).isError).toBeUndefined();

    await callTool(delegated, "update_artifact_settings", { artifact_id: created.id, visibility: "public" }, withoutOrganization);
    const anonymous = await send(new Request(await frameURL(created.id)));
    expect(await anonymous.text()).toBe(asServed("<p>report</p>"));
    const versions = await callTool(delegated, "list_versions", { artifact_id: created.id }, withoutOrganization);
    expect(versions.structuredContent.versions[0]).toMatchObject({ published_by: "helpdesk", on_behalf_of: "buyer" });
  });
});

describe("REST API", () => {
  test("mirrors the tools", async () => {
    const ana = await seedUser("ana@string.example");
    const secret = await seedKey(ana.id);
    const auth = { authorization: `Bearer ${secret}`, "content-type": "application/json" };
    const created = await send(new Request(`${APP}/api/v1/artifacts`, { method: "POST", headers: auth, body: JSON.stringify({ title: "Via REST", html: "r1" }) }));
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const next = await send(new Request(`${APP}/api/v1/artifacts/${id}/versions`, { method: "POST", headers: auth, body: JSON.stringify({ html: "r2" }) }));
    expect(((await next.json()) as { version: number }).version).toBe(2);
    const read = await send(new Request(`${APP}/api/v1/artifacts/${id}`, { headers: auth }));
    expect(((await read.json()) as any).file.content).toBe("r2");
    const patched = await send(new Request(`${APP}/api/v1/artifacts/${id}`, { method: "PATCH", headers: auth, body: JSON.stringify({ visibility: "nope" }) }));
    expect(patched.status).toBe(400);
    const missing = await send(new Request(`${APP}/api/v1/artifacts/art_missing`, { headers: auth }));
    expect(missing.status).toBe(404);
    expect((await send(new Request(`${APP}/api/v1/artifacts/${id}`, { method: "DELETE", headers: auth }))).status).toBe(200);
  });
});

describe("browser pages", () => {
  test("form posts need our own Origin", async () => {
    const ana = await seedUser("ana@string.example");
    const body = new URLSearchParams({ name: "laptop", scope: "write", expires_days: "90" });
    const crossSite = await send(new Request(`${APP}/keys`, { method: "POST", headers: { cookie: ana.cookie, origin: CONTENT }, body }));
    expect(crossSite.status).toBe(403);
    const sameSite = await send(new Request(`${APP}/keys`, { method: "POST", headers: { cookie: ana.cookie, origin: APP }, body }));
    expect(sameSite.status).toBe(200);
    expect(await sameSite.text()).toContain("sk_art_");
  });

  test("gallery tabs, viewer controls and the admin gate", async () => {
    const ana = await seedUser("ana@string.example");
    const anaKey = await seedKey(ana.id);
    const created = await publish(anaKey, { title: "<script>alert(1)</script>", html: "x", visibility: "org" });
    const gallery = await send(new Request(`${APP}/?tab=mine`, { headers: { cookie: ana.cookie } }));
    const html = await gallery.text();
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)");
    expect(gallery.headers.get("content-security-policy")).toContain("default-src 'none'");

    const ben = await seedUser("ben@string.example");
    const benView = await (await send(new Request(`${APP}/a/${created.id}`, { headers: { cookie: ben.cookie } }))).text();
    expect(benView).not.toContain(`/a/${created.id}/settings`);
    const anaView = await (await send(new Request(`${APP}/a/${created.id}`, { headers: { cookie: ana.cookie } }))).text();
    expect(anaView).toContain(`/a/${created.id}/settings`);
    const shared = await (await send(new Request(`${APP}/?tab=org`, { headers: { cookie: ben.cookie } }))).text();
    expect(shared).toContain("created by ana");

    // Every staff member is an admin in the browser; a customer is not.
    const adminPage = await send(new Request(`${APP}/admin/audit`, { headers: { cookie: ana.cookie } }));
    expect(adminPage.status).toBe(200);
    expect(await adminPage.text()).toContain("artifact.create");
    const customer = await seedUser("buyer@example.com", null);
    expect((await send(new Request(`${APP}/admin`, { headers: { cookie: customer.cookie } }))).status).toBe(404);
  });

  test("keys show their scope in words, and About opens signed in or out", async () => {
    const ana = await seedUser("ana@string.example");
    await seedKey(ana.id, { scope: "write" });
    const keys = await (await send(new Request(`${APP}/agents`, { headers: { cookie: ana.cookie } }))).text();
    expect(keys).toContain(`<td data-label="Scope">Read + write</td>`);
    const moved = await send(new Request(`${APP}/keys`, { headers: { cookie: ana.cookie } }));
    expect([moved.status, moved.headers.get("location")]).toEqual([302, "/agents"]);

    const signedOut = await send(new Request(`${APP}/about`));
    expect(signedOut.status).toBe(200);
    expect(await signedOut.text()).toContain("Who can see a page");
    const signedIn = await (await send(new Request(`${APP}/about`, { headers: { cookie: ana.cookie } }))).text();
    expect(signedIn).toContain('<a href="/about" class="on">About</a>');
  });

  test("disabling a person ends their session and keys", async () => {
    const admin = await seedUser("admin@string.example");
    const ana = await seedUser("ana@string.example");
    const anaKey = await seedKey(ana.id);
    const disabled = await send(
      new Request(`${APP}/admin/principals/${ana.id}/disable`, { method: "POST", headers: { cookie: admin.cookie, origin: APP }, body: new URLSearchParams() })
    );
    expect(disabled.status).toBe(303);
    expect((await rpc(anaKey, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
    const page = await send(new Request(`${APP}/`, { headers: { cookie: ana.cookie } }));
    expect(page.headers.get("location")).toBe("/auth/login?return=%2F");
  });
});

describe("two hostnames", () => {
  test("with one, every request on any host is refused with what to set and logged, and nothing is read", async () => {
    const first = spyOn(env.STORE, "first");
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const overrides of [{ CONTENT_ORIGIN: "" }, { CONTENT_ORIGIN: APP }]) {
        for (const url of [`${APP}/`, `${APP}/health`, "https://string-artifacts.example.workers.dev/"]) {
          const response = await worker.fetch(new Request(url), buildEnv({ ...overrides, STORE: env.STORE }), ctx);
          expect(response.status).toBe(503);
          expect(await response.text()).toContain("CONTENT_ORIGIN");
        }
      }
      expect(first).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledTimes(6);
      expect(JSON.parse(log.mock.calls[0][0]).message).toBe("cannot serve");
    } finally {
      first.mockRestore();
      log.mockRestore();
    }
  });

  test("an origin written with a trailing slash, capitals or its default port still takes form posts", async () => {
    env = buildEnv({ APP_ORIGIN: `${APP.replace("artifacts", "Artifacts")}:443/` });
    const post = (origin: string) => send(new Request(`${APP}/auth/logout`, { method: "POST", headers: { origin } }));
    expect((await post(APP)).status).toBe(302);
    expect((await post("https://elsewhere.test")).status).toBe(403);
  });
});

describe("sign-in client settings", () => {
  test("a provider without its OAuth client answers sign-in with the settings to set, never their values, and logs them", async () => {
    const set = { AUTH_CLIENT_ID: "client-id-that-is-set", AUTH_CLIENT_SECRET: "client-secret-that-is-set" };
    const login = `${APP}/auth/login`;
    const cases: [Request, Parameters<typeof buildEnv>[0], string[]][] = [
      [new Request(login), { AUTH_PROVIDER: "clerk", AUTH_CLIENT_ID: "" }, ["AUTH_CLIENT_ID"]],
      [new Request(login), { AUTH_PROVIDER: "oidc", AUTH_CLIENT_SECRET: undefined }, ["AUTH_CLIENT_SECRET"]],
      [new Request(login), { AUTH_PROVIDER: "github", AUTH_ISSUER: undefined, AUTH_CLIENT_ID: "", AUTH_CLIENT_SECRET: "" }, ["AUTH_CLIENT_ID", "AUTH_CLIENT_SECRET"]],
      // A sign-in that began before the secret went reaches the same check on its way back.
      [new Request(`${APP}/auth/callback?state=s&code=c`, { headers: { cookie: `${LOGIN_COOKIE}=s.n.v.%2F` } }), { AUTH_CLIENT_SECRET: "" }, ["AUTH_CLIENT_SECRET"]]
    ];
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const [index, [request, overrides, missing]] of cases.entries()) {
        const response = await worker.fetch(request, buildEnv({ ...set, ...overrides, STORE: env.STORE }), ctx);
        expect(response.status).toBe(503);
        expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        const text = await response.text();
        for (const name of Object.keys(set)) expect(text.includes(name)).toBe(missing.includes(name));
        for (const value of Object.values(set)) expect(text).not.toContain(value);
        expect(JSON.parse(log.mock.calls[index][0])).toEqual({ message: "cannot serve", error: text });
      }
      expect(log).toHaveBeenCalledTimes(cases.length);
    } finally {
      log.mockRestore();
    }
  });
});

describe("MCP key in the URL", () => {
  const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const postTo = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    send(new Request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));

  test("unhandled errors redact the path key from worker logs", async () => {
    const secret = "sk_art_log-secret_123-ABC";
    const log = spyOn(console, "error").mockImplementation(() => {});
    const first = spyOn(env.STORE, "first").mockRejectedValue(new Error("DB unavailable"));
    try {
      const response = await postTo(`${APP}/${secret}/mcp`, listTools);
      expect(response.status).toBe(500);
      expect(log).toHaveBeenCalledTimes(1);
      const [entry] = log.mock.calls[0];
      expect(JSON.parse(entry).path).toBe("/sk_art_…/mcp");
      expect(entry).not.toContain(secret);
    } finally {
      first.mockRestore();
      log.mockRestore();
    }
  });

  test("invalid URL keys point to key replacement without a bearer challenge", async () => {
    const ana = await seedUser("ana@string.example");
    const expired = await seedKey(ana.id, { expiresAt: "2000-01-01T00:00:00.000Z" });
    const revoked = await seedKey(ana.id);
    await env.STORE.run("UPDATE api_keys SET revoked_at = ? WHERE expires_at IS NULL", [NOW()]);
    for (const secret of ["sk_art_not-a-real-key", expired, revoked]) {
      const response = await postTo(`${APP}/${secret}/mcp`, listTools);
      expect(response.status).toBe(401);
      expect(response.headers.has("www-authenticate")).toBe(false);
      const body = (await response.json()) as { error: { message: string } };
      expect(body.error.message).toContain("unknown, revoked or expired");
      expect(body.error.message).toContain(`replace the key in the URL with a new one from ${APP}/agents`);
      expect(body.error.message).not.toContain("Authorization");
    }
    const header = await rpc(revoked, listTools);
    expect(header.status).toBe(401);
    expect(header.headers.get("www-authenticate")).toContain("Bearer");
  });

  test("a key in the path works like the header, for clients that only take a URL", async () => {
    const ana = await seedUser("ana@string.example");
    const secret = await seedKey(ana.id);
    expect((await postTo(`${APP}/${secret}/mcp`, listTools)).status).toBe(200);
    const published = await postTo(`${APP}/${secret}/mcp`, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "publish_artifact", arguments: { title: "Via a URL key", html: "x" } }
    });
    const { result } = (await published.json()) as { result: ToolResult };
    expect(result.structuredContent.owner.email).toBe("ana@string.example");
  });

  test("a wrong key, a key sent twice, GET, and the content host are refused", async () => {
    expect((await postTo(`${APP}/sk_art_not-a-real-key/mcp`, listTools)).status).toBe(401);
    const ana = await seedUser("ana@string.example");
    const secret = await seedKey(ana.id);
    expect((await postTo(`${APP}/${secret}/mcp`, listTools, { authorization: `Bearer ${secret}` })).status).toBe(400);
    expect((await send(new Request(`${APP}/${secret}/mcp`))).status).toBe(405);
    expect((await postTo(`${CONTENT}/${secret}/mcp`, listTools)).status).toBe(405);
  });
});
