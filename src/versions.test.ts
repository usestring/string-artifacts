import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { LINKS_TAG } from "./content";
import { base64Encode, sha256Hex } from "./crypto_helpers";
import { assertUser, createService, createSession, mintKey, recordSignIn } from "./identity";
import { APP, applyMigrationTo, blobKeys, buildEnv, FakeContext, readOnlyRefused } from "./testing/fakes";
import { asServed } from "./testing/pages";
import worker from "./worker";

// Ana and Ben are staff, Cara a customer in organization 42 whose pages Helpdesk publishes for her.
let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

type Person = { id: string; cookie: string; key: string };
type ToolResult = { isError?: boolean; structuredContent?: any; content: { type: string; text: string }[] };
let ana: Person;
let ben: Person;
let cara: Person;
let helpdesk: string;
const asCara = { "x-act-as": "cara@example.com" };

async function person(email: string, organizationID: string | null): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  return { id: user.id, cookie, key: await key(user.id, "write") };
}

async function key(principalID: string, scope: "read" | "write", canActAs = false): Promise<string> {
  return (await mintKey(env.STORE, { principalID, name: scope, scope, canActAs, createdBy: principalID, expiresAt: null }, NOW())).secret;
}

async function callTool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<ToolResult> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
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

type Version = Record<string, unknown> & { html?: string; files?: { path: string; content: string; encoding?: string }[] };

/** Publishes each entry as the next version of one artifact and returns its id. */
async function versions(secret: string, entries: Version[], headers: Record<string, string> = {}): Promise<string> {
  let id: string | undefined;
  for (const entry of entries) {
    const result = await callTool(secret, "publish_artifact", { title: "Report", ...entry, ...(id ? { artifact_id: id } : {}) }, headers);
    if (result.isError) throw new Error(result.content[0].text);
    id = result.structuredContent.id;
  }
  if (!id) throw new Error("no versions");
  return id;
}

const page = (id: string, query = "", cookie?: string) => send(new Request(`${APP}/a/${id}${query}`, { headers: cookie ? { cookie } : {} }));

/** The artifact's current bytes, through the Open full page link the viewer page hands a browser, which serves them as published. */
async function served(id: string, cookie: string): Promise<string> {
  const match = (await (await page(id, "", cookie)).text()).match(/<a class="button icon" href="([^"]+)" target="_blank" rel="noopener noreferrer" aria-label="Open full page"/);
  if (!match) throw new Error("viewer page has no Open full page link");
  return (await send(new Request(match[1].replace(/&amp;/g, "&")))).text();
}

const versionCount = async () => (await env.STORE.first<{ n: number }>("SELECT COUNT(*) AS n FROM versions"))?.n;
const png = (byte: number) => base64Encode(new Uint8Array([137, 80, 78, 71, byte]));

beforeEach(async () => {
  env = buildEnv();
  ctx = new FakeContext();
  ana = await person("ana@string.example", null);
  ben = await person("ben@string.example", null);
  cara = await person("cara@example.com", null);
  helpdesk = await key((await createService(env.STORE, "helpdesk", NOW())).id, "write", true);
});

describe("list_versions", () => {
  test("names a publisher with no name by their email, except to someone signed out", async () => {
    // mint-key makes a person from an email alone, with no name.
    const dana = await assertUser(env.STORE, "dana@string.example", "", NOW());
    const secret = await key(dana.id, "write");
    const id = await versions(secret, [{ html: "one", visibility: "public" }, { html: "two" }]);
    const publishers = (listed: { version: number; published_by: string }[]) => listed.map((version) => [version.version, version.published_by]);
    const byEmail = [
      [2, "dana@string.example"],
      [1, "dana@string.example"]
    ];
    expect(publishers((await callTool(secret, "list_versions", { artifact_id: id })).structuredContent.versions)).toEqual(byEmail);
    const viaREST = await rest(secret, "GET", `/api/v1/artifacts/${id}/versions`);
    expect(viaREST.status).toBe(200);
    expect(publishers(((await viaREST.json()) as { versions: { version: number; published_by: string }[] }).versions)).toEqual(byEmail);
    const html = await (await page(id, "", `${SESSION_COOKIE}=${await createSession(env.STORE, dana.id, new Date(), 1)}`)).text();
    for (const version of [1, 2]) expect(html).toContain(`v${version} · dana@string.example · `);
    expect(html).toContain("data-version-line>v2 by dana@string.example · ");
    // The menu is there for someone signed out; only the address is withheld.
    const signedOut = await (await page(id)).text();
    expect(signedOut).toContain("Versions (2)");
    expect(signedOut).not.toContain("dana@string.example");
  });

  test("leaves the name out, rather than blank, for someone signed out when the publisher has none", async () => {
    const dana = await assertUser(env.STORE, "dana@string.example", "", NOW());
    const id = await versions(await key(dana.id, "write"), [{ html: "one", visibility: "public" }, { html: "two" }]);
    const signedOut = await (await page(id)).text();
    // The line under the title and each Versions menu label, as they read.
    const text = (html: string) => html.replace(/<[^>]+>/g, "");
    const line = text(signedOut.match(/data-version-line>(.*?)<\/span>/)?.[1] ?? "");
    const labels = (signedOut.match(/Versions \(2\)<\/summary>.*?<ol>(.*?)<\/ol>/s)?.[1] ?? "").split("</li>").filter(Boolean).map(text);
    expect([line, ...labels].filter((read) => read.includes(" by  ") || read.includes("·  ·"))).toEqual([]);
    expect(line).toStartWith("v2 · Published through MCP · ");
    expect(labels).toEqual(["v2 · just now", "v1 · just now"]);
  });

  test("names the person a service published for by their email when they have no name, except to someone signed out", async () => {
    // A service acting for someone who has never signed in makes them from an email alone, with no name.
    const asErin = { "x-act-as": "erin@example.com" };
    const id = await versions(helpdesk, [{ html: "one", visibility: "public" }, { html: "two" }], asErin);
    const forWhom = (listed: { version: number; on_behalf_of: string | null }[]) => listed.map((version) => [version.version, version.on_behalf_of]);
    const byEmail = [
      [2, "erin@example.com"],
      [1, "erin@example.com"]
    ];
    expect(forWhom((await callTool(helpdesk, "list_versions", { artifact_id: id }, asErin)).structuredContent.versions)).toEqual(byEmail);
    expect(forWhom((await callTool(ana.key, "list_versions", { artifact_id: id })).structuredContent.versions)).toEqual(byEmail);
    expect(await (await page(id, "", ana.cookie)).text()).toContain("data-version-line>v2 by erin@example.com via helpdesk · ");
    const signedOut = await (await page(id)).text();
    expect(signedOut).not.toContain("erin@example.com");
    // Signed out, the line under the title and the Versions menu both name the service alone.
    expect(signedOut).toContain("data-version-line>v2 by helpdesk · ");
    for (const version of [1, 2]) expect(signedOut).toContain(`v${version} · helpdesk · `);
  });
});

describe("diff_versions", () => {
  const V1 = [
    { path: "index.html", content: "<h1>Report</h1>\n<p>98.7%</p>\n<p>3 stalled</p>\n" },
    { path: "style.css", content: "body { margin: 0 }\n" },
    { path: "logo.png", content: png(1), encoding: "base64" },
    { path: "old.txt", content: "gone soon\n" }
  ];
  const V2 = [
    { path: "index.html", content: "<h1>Report</h1>\n<p>98.9%</p>\n<p>3 stalled</p>\n" },
    { path: "style.css", content: "body { margin: 0 }\n" },
    { path: "logo.png", content: png(2), encoding: "base64" },
    { path: "new.txt", content: "fresh\n" }
  ];

  test("lists every file's change and diffs index.html line by line, the same over MCP and REST", async () => {
    const id = await versions(ana.key, [{ files: V1 }, { files: V2 }]);
    const reads = spyOn(env.FILES, "get");
    const viaMCP = await callTool(ana.key, "diff_versions", { artifact_id: id, from: 1, to: 2 });
    // The manifests' hashes settle every status; only the two sides of the diffed file are read.
    expect(reads).toHaveBeenCalledTimes(2);
    expect(viaMCP.structuredContent).toEqual({
      id,
      from: 1,
      to: 2,
      files: [
        { path: "index.html", status: "changed", bytes_from: 46, bytes_to: 46 },
        { path: "logo.png", status: "changed", bytes_from: 5, bytes_to: 5 },
        { path: "new.txt", status: "added", bytes_from: null, bytes_to: 6 },
        { path: "old.txt", status: "removed", bytes_from: 10, bytes_to: null },
        { path: "style.css", status: "same", bytes_from: 19, bytes_to: 19 }
      ],
      path: "index.html",
      diff: "--- v1/index.html\n+++ v2/index.html\n@@ -1,3 +1,3 @@\n <h1>Report</h1>\n-<p>98.7%</p>\n+<p>98.9%</p>\n <p>3 stalled</p>\n"
    });
    const viaREST = await rest(ana.key, "GET", `/api/v1/artifacts/${id}/diff?from=1&to=2`);
    expect(viaREST.status).toBe(200);
    expect(await viaREST.json()).toEqual(viaMCP.structuredContent);
    const emptyPath = await rest(ana.key, "GET", `/api/v1/artifacts/${id}/diff?from=1&to=2&path=`);
    expect(await emptyPath.json()).toEqual(viaMCP.structuredContent);
    expect((await callTool(ana.key, "diff_versions", { artifact_id: id, from: 1, to: 2, path: "" })).structuredContent).toEqual(viaMCP.structuredContent);
  });

  test("records each file's SHA-256 in the manifest, and compares versions published before that byte for byte", async () => {
    const id = await versions(ana.key, [{ files: V1 }, { files: V2 }]);
    const read = (await callTool(ana.key, "read_artifact", { artifact_id: id, version: 1 })).structuredContent;
    expect(read.files.find((file: { path: string }) => file.path === "style.css")).toEqual({
      path: "style.css",
      content_type: "text/css; charset=utf-8",
      bytes: 19,
      sha256: await sha256Hex("body { margin: 0 }\n")
    });

    const rows = await env.STORE.query<{ version: number; files: string }>("SELECT version, files FROM versions WHERE artifact_id = ?", [id]);
    for (const row of rows) {
      const unhashed = (JSON.parse(row.files) as Record<string, unknown>[]).map(({ sha256: _, ...file }) => file);
      await env.STORE.run("UPDATE versions SET files = ? WHERE artifact_id = ? AND version = ?", [JSON.stringify(unhashed), id, row.version]);
    }
    let activeReads = 0;
    let peakReads = 0;
    const get = env.FILES.get.bind(env.FILES);
    const reads = spyOn(env.FILES, "get").mockImplementation(async (key) => {
      activeReads++;
      peakReads = Math.max(peakReads, activeReads);
      try {
        await Bun.sleep(1);
        return await get(key);
      } finally {
        activeReads--;
      }
    });
    const diff = await callTool(ana.key, "diff_versions", { artifact_id: id, from: 1, to: 2, path: "style.css" });
    expect(diff.structuredContent.files.map((file: { path: string; status: string }) => [file.path, file.status])).toEqual([
      ["index.html", "changed"],
      ["logo.png", "changed"],
      ["new.txt", "added"],
      ["old.txt", "removed"],
      ["style.css", "same"]
    ]);
    expect(diff.structuredContent.diff).toBe("");
    expect(reads).toHaveBeenCalledTimes(6);
    expect(peakReads).toBe(2);
    reads.mockRestore();
  });

  test("diffs an added or removed file against nothing, and gives a binary file a status only", async () => {
    const id = await versions(ana.key, [{ files: V1 }, { files: V2 }]);
    const diff = async (path: string) => (await callTool(ana.key, "diff_versions", { artifact_id: id, from: 1, to: 2, path })).structuredContent;
    expect((await diff("new.txt")).diff).toBe("--- /dev/null\n+++ v2/new.txt\n@@ -0,0 +1,1 @@\n+fresh\n");
    expect((await diff("old.txt")).diff).toBe("--- v1/old.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-gone soon\n");
    expect(await diff("style.css")).toMatchObject({ path: "style.css", diff: "" });
    const binary = await diff("logo.png");
    expect(binary).toMatchObject({ path: "logo.png", diff: null, note: "Binary file: compared by status only." });
    const backwards = await callTool(ana.key, "diff_versions", { artifact_id: id, from: 2, to: 1, path: "new.txt" });
    expect(backwards.structuredContent.diff).toBe("--- v2/new.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-fresh\n");
  });

  test("marks a missing final newline, and gives text over 1 MB a status only", async () => {
    const big = "x".repeat(1024 * 1024);
    const id = await versions(ana.key, [{ files: [{ path: "index.html", content: "one" }, { path: "big.txt", content: big }] }, { files: [{ path: "index.html", content: "two" }, { path: "big.txt", content: `${big}y` }] }]);
    const result = (path?: string) => callTool(ana.key, "diff_versions", { artifact_id: id, from: 1, to: 2, path });
    expect((await result()).structuredContent.diff).toBe(
      "--- v1/index.html\n+++ v2/index.html\n@@ -1,1 +1,1 @@\n-one\n\\ No newline at end of file\n+two\n\\ No newline at end of file\n"
    );
    expect((await result("big.txt")).structuredContent).toMatchObject({ diff: null, note: "Larger than 1 MB: compared by status only." });
  });

  test("refuses a missing version as read_artifact does, and a missing file or argument", async () => {
    const id = await versions(ana.key, [{ html: "one" }, { html: "two" }]);
    const read = await callTool(ana.key, "read_artifact", { artifact_id: id, version: 9 });
    expect(read.isError).toBe(true);
    for (const [from, to] of [[1, 9], [9, 1]]) {
      const diff = await callTool(ana.key, "diff_versions", { artifact_id: id, from, to });
      expect(diff).toEqual(read);
    }
    const viaREST = await rest(ana.key, "GET", `/api/v1/artifacts/${id}/diff?from=1&to=9`);
    expect(viaREST.status).toBe(400);
    expect(((await viaREST.json()) as { error: { message: string } }).error.message).toBe(read.content[0].text);

    const reads = spyOn(env.FILES, "get");
    const noFile = await callTool(ana.key, "diff_versions", { artifact_id: id, from: 1, to: 2, path: "nope.html" });
    expect(noFile.content[0].text).toBe('No file "nope.html" in version 1 or 2; files: index.html');
    expect(reads).not.toHaveBeenCalled();
    expect((await callTool(ana.key, "diff_versions", { artifact_id: id, from: 1 })).content[0].text).toBe("to is required");
    expect((await rest(ana.key, "GET", `/api/v1/artifacts/${id}/diff?from=1&to=two`)).status).toBe(400);
  });

  test("needs only viewer access, and is the same 404 as reading for anyone who cannot open the page", async () => {
    const shared = await versions(ana.key, [{ html: "one", visibility: "org" }, { html: "two" }]);
    expect((await callTool(ben.key, "diff_versions", { artifact_id: shared, from: 1, to: 2 })).isError).toBeUndefined();
    const readOnly = await key(ben.id, "read");
    expect((await callTool(readOnly, "diff_versions", { artifact_id: shared, from: 1, to: 2 })).isError).toBeUndefined();

    const hidden = await versions(ana.key, [{ html: "one" }, { html: "two" }]);
    const refused = await callTool(ben.key, "diff_versions", { artifact_id: hidden, from: 1, to: 2 });
    expect(refused).toEqual(await callTool(ben.key, "read_artifact", { artifact_id: hidden }));
    expect(refused.content[0].text).toBe("No such artifact, or you cannot see it");
    expect((await rest(ben.key, "GET", `/api/v1/artifacts/${hidden}/diff?from=1&to=2`)).status).toBe(404);
    const otherOrganization = await callTool(helpdesk, "diff_versions", { artifact_id: shared, from: 1, to: 2 }, asCara);
    expect(otherOrganization.content[0].text).toBe("No such artifact, or you cannot see it");
  });
});

describe("restore_version", () => {
  test("publishes the restored version's files as the next version, copying no bytes", async () => {
    const id = await versions(ana.key, [{ title: "First", html: "one" }, { title: "Second", html: "two", message: "Rewrote it" }]);
    const objects = (await blobKeys(env.FILES)).length;
    const restored = await callTool(ana.key, "restore_version", { artifact_id: id, version: 1 });
    expect(restored.isError).toBeUndefined();
    expect(restored.structuredContent).toMatchObject({ id, title: "Second", version: 3, url: `${APP}/a/${id}`, made_by: null });
    expect(await blobKeys(env.FILES)).toHaveLength(objects);

    expect(await served(id, ana.cookie)).toBe(asServed("one"));
    for (const [version, content] of [[undefined, "one"], [1, "one"], [2, "two"]] as const) {
      expect((await callTool(ana.key, "read_artifact", { artifact_id: id, version })).structuredContent.file.content).toBe(content);
    }
    const rows = await env.STORE.query<Record<string, unknown>>("SELECT version, title, blob_prefix, files, bytes FROM versions WHERE artifact_id = ? ORDER BY version", [id]);
    expect(rows[2]).toEqual({ ...rows[0], version: 3, title: "Second" });

    const listed = (await callTool(ana.key, "list_versions", { artifact_id: id })).structuredContent.versions;
    expect(listed.map((version: Record<string, unknown>) => [version.version, version.message, version.restored_from, version.surface])).toEqual([
      [3, "Restored v1", 1, "mcp"],
      [2, "Rewrote it", null, "mcp"],
      [1, "", null, "mcp"]
    ]);
    // Gate Inbox's list_artifact_versions passes these through: fields only added, nothing else changed.
    expect(Object.keys(listed[0]).sort()).toEqual(
      ["bytes", "created_at", "forked_from", "made_by", "message", "on_behalf_of", "provenance", "published_by", "restored_from", "surface", "title", "version"].sort()
    );
    const event = await env.STORE.first<{ action: string; detail: string }>("SELECT action, detail FROM events WHERE action <> 'artifact.read' ORDER BY id DESC LIMIT 1");
    expect(event?.action).toBe("artifact.restore");
    const restoringKey = await env.STORE.first<{ id: string }>("SELECT id FROM api_keys WHERE principal_id = ?", [ana.id]);
    expect(JSON.parse(event?.detail ?? "{}")).toEqual({ version: 3, restored_from: 1, surface: "mcp", key_id: restoringKey?.id });
    // Like a publish, the restored version names who wrote it and with which key.
    const read = (await callTool(ana.key, "read_artifact", { artifact_id: id })).structuredContent;
    expect(read.provenance).toMatchObject({ published_by: { kind: "user", name: "ana" }, key: { id: restoringKey?.id, name: "write" }, surface: "mcp" });
    const listedItem = (await callTool(ana.key, "list_artifacts", {})).structuredContent.artifacts.find((artifact: { id: string }) => artifact.id === id);
    expect(listedItem).toMatchObject({ version: 3, key: { id: restoringKey?.id, name: "write", revoked_at: null } });

    const same = await callTool(ana.key, "diff_versions", { artifact_id: id, from: 1, to: 3 });
    expect(same.structuredContent).toMatchObject({ files: [{ path: "index.html", status: "same" }], diff: "" });
  });

  test("takes a message and provenance, and answers 201 over REST", async () => {
    const id = await versions(ana.key, [{ html: "one" }, { html: "two" }]);
    const response = await rest(ana.key, "POST", `/api/v1/artifacts/${id}/versions/1/restore`, {
      message: "Back to the first draft",
      expected_version: 2,
      provenance: { agent: "claude-code" }
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ id, version: 3, made_by: { agent: "claude-code", label: "Claude Code" } });
    const latest = (await callTool(ana.key, "list_versions", { artifact_id: id })).structuredContent.versions[0];
    expect(latest).toMatchObject({ version: 3, message: "Back to the first draft", surface: "rest", restored_from: 1, provenance: { agent: "claude-code" } });
    const bad = await rest(ana.key, "POST", `/api/v1/artifacts/${id}/versions/1/restore`, { provenance: { prompt: "x" } });
    expect(bad.status).toBe(400);
  });

  test("lets a service restore a customer's page for her, and records the service", async () => {
    const id = await versions(helpdesk, [{ html: "one" }, { html: "two" }], asCara);
    const restored = await callTool(helpdesk, "restore_version", { artifact_id: id, version: 1 }, asCara);
    expect(restored.structuredContent).toMatchObject({ version: 3, owner: { email: "cara@example.com" } });
    const latest = (await callTool(helpdesk, "list_versions", { artifact_id: id }, asCara)).structuredContent.versions[0];
    expect(latest).toMatchObject({ version: 3, published_by: "helpdesk", on_behalf_of: "cara", restored_from: 1 });
  });

  test("refuses a read-only key, a viewer, a customer, and anyone who cannot see the page, writing nothing", async () => {
    const shared = await versions(ana.key, [{ html: "one", visibility: "org" }, { html: "two" }]);
    const hidden = await versions(ana.key, [{ html: "one" }, { html: "two" }]);
    const carasPage = await versions(helpdesk, [{ html: "one" }, { html: "two" }], asCara);
    const before = await versionCount();
    const refusals: [string, string, string, number][] = [
      [await key(ana.id, "read"), shared, readOnlyRefused("restore_version"), 403],
      [ben.key, shared, "Restoring a version of this artifact needs the editor role, and you have viewer", 403],
      [ben.key, hidden, "No such artifact, or you cannot see it", 404],
      [cara.key, carasPage, "Only the instance's admins and services publish or edit artifacts", 403]
    ];
    for (const [secret, id, message, status] of refusals) {
      const viaMCP = await callTool(secret, "restore_version", { artifact_id: id, version: 1 });
      expect(viaMCP).toEqual({ content: [{ type: "text", text: message }], structuredContent: { error: { status, message } }, isError: true });
      const viaREST = await rest(secret, "POST", `/api/v1/artifacts/${id}/versions/1/restore`, {});
      expect(viaREST.status).toBe(status);
    }
    expect(await versionCount()).toBe(before);
  });

  test("refuses what the current version already serves, a version that does not exist, and a stale expected_version", async () => {
    const id = await versions(ana.key, [{ html: "one" }, { html: "two" }]);
    expect((await callTool(ana.key, "restore_version", { artifact_id: id, version: 2 })).content[0].text).toBe("Version 2 is already the current version");
    expect((await callTool(ana.key, "restore_version", { artifact_id: id, version: 1 })).structuredContent).toMatchObject({ version: 3 });
    const again = await callTool(ana.key, "restore_version", { artifact_id: id, version: 1 });
    expect(again.content[0].text).toBe("Version 3 already serves the files of version 1");
    expect((await callTool(ana.key, "restore_version", { artifact_id: id, version: 3 })).content[0].text).toBe("Version 3 is already the current version");
    expect((await callTool(ana.key, "restore_version", { artifact_id: id, version: 2 })).structuredContent).toMatchObject({ version: 4 });
    const missing = await callTool(ana.key, "restore_version", { artifact_id: id, version: 7 });
    expect(missing).toEqual(await callTool(ana.key, "read_artifact", { artifact_id: id, version: 7 }));
    const stale = await callTool(ana.key, "restore_version", { artifact_id: id, version: 1, expected_version: 1 });
    expect(stale.content[0].text).toBe("The artifact is at version 4, not 1; read it again before publishing");
    expect((await rest(ana.key, "POST", `/api/v1/artifacts/${id}/versions/1/restore`, { expected_version: 1 })).status).toBe(409);
    expect((await callTool(ana.key, "restore_version", { artifact_id: id })).content[0].text).toBe("version is required");
  });

  test("on a page in the trash, compare and restore answer as reading does, and work again once it is back", async () => {
    const id = await versions(ana.key, [{ html: "one" }, { html: "two" }]);
    expect((await callTool(ana.key, "delete_artifact", { artifact_id: id })).isError).toBeUndefined();
    const read = await callTool(ana.key, "read_artifact", { artifact_id: id });
    expect(read.isError).toBe(true);
    expect(await callTool(ana.key, "diff_versions", { artifact_id: id, from: 1, to: 2 })).toEqual(read);
    expect(await callTool(ana.key, "restore_version", { artifact_id: id, version: 1 })).toEqual(read);
    expect((await rest(ana.key, "GET", `/api/v1/artifacts/${id}/diff?from=1&to=2`)).status).toBe(410);
    expect((await rest(ana.key, "POST", `/api/v1/artifacts/${id}/versions/1/restore`, {})).status).toBe(410);
    expect((await callTool(ben.key, "diff_versions", { artifact_id: id, from: 1, to: 2 })).content[0].text).toBe("No such artifact, or you cannot see it");

    expect((await callTool(ana.key, "restore_artifact", { artifact_id: id })).isError).toBeUndefined();
    expect((await callTool(ana.key, "restore_version", { artifact_id: id, version: 1 })).structuredContent).toMatchObject({ version: 3 });
    expect((await callTool(ana.key, "diff_versions", { artifact_id: id, from: 1, to: 3 })).structuredContent.diff).toBe("");
  });

  test("losing a race for the next version is a conflict that leaves the restored files in place", async () => {
    const id = await versions(ana.key, [{ html: "one" }, { html: "two" }]);
    // A publish that has written its version row but not yet moved the artifact on.
    await env.STORE.run(
      "INSERT INTO versions (artifact_id, version, title, blob_prefix, files, bytes, created_by, created_at) SELECT artifact_id, 3, title, blob_prefix, files, bytes, created_by, created_at FROM versions WHERE artifact_id = ? AND version = 2",
      [id]
    );
    const objects = (await blobKeys(env.FILES)).length;
    const lost = await callTool(ana.key, "restore_version", { artifact_id: id, version: 1 });
    expect(lost.content[0].text).toBe("Someone published a new version at the same moment; read it again before publishing");
    await ctx.settle();
    expect(await blobKeys(env.FILES)).toHaveLength(objects);
    expect((await callTool(ana.key, "read_artifact", { artifact_id: id, version: 1 })).structuredContent.file.content).toBe("one");
  });
});

describe("a database a person has not migrated to 0006 yet", () => {
  test("still restores, recording nothing, and once migrated records restored_from", async () => {
    env = buildEnv({}, "0006");
    ana = await person("ana@string.example", null);
    const id = await versions(ana.key, [{ html: "one" }, { html: "two" }]);
    const before = await callTool(ana.key, "restore_version", { artifact_id: id, version: 1 });
    expect(before.structuredContent).toMatchObject({ version: 3 });
    expect(await served(id, ana.cookie)).toBe(asServed("one"));
    const event = await env.STORE.first<{ detail: string }>("SELECT detail FROM events WHERE action = 'artifact.restore'");
    expect(JSON.parse(event?.detail ?? "{}")).toMatchObject({ version: 3, restored_from: 1 });

    const assertRestoreButtons = async (query: string) => {
      const html = await (await page(id, query, ana.cookie)).text();
      for (const version of [1, 3]) expect(html).not.toContain(`action="/a/${id}/versions/${version}/restore"`);
      expect(html).toContain(`action="/a/${id}/versions/2/restore"`);
    };
    await assertRestoreButtons("");
    await assertRestoreButtons("?diff=1..3");
    await applyMigrationTo(env.STORE, "0006_restored_from.sql");
    await assertRestoreButtons("");
    await assertRestoreButtons("?diff=1..3");
    const publicVersions = (await callTool(ana.key, "list_versions", { artifact_id: id })).structuredContent.versions;
    for (const version of publicVersions) expect(version).not.toHaveProperty("blobPrefix");
    await callTool(ana.key, "restore_version", { artifact_id: id, version: 2 });
    const listed = (await callTool(ana.key, "list_versions", { artifact_id: id })).structuredContent.versions;
    expect(listed.map((version: { version: number; restored_from: number | null }) => [version.version, version.restored_from])).toEqual([
      [4, 2],
      [3, null],
      [2, null],
      [1, null]
    ]);
  });
});

describe("the viewer page", () => {
  const restoreAction = (id: string, version: number) => `action="/a/${id}/versions/${version}/restore"`;

  test("offers the owner Restore beside every version but the current one, and everyone who can open it Compare", async () => {
    const id = await versions(ana.key, [{ html: "one", visibility: "public" }, { html: "two" }, { html: "three" }]);
    const owner = await (await page(id, "", ana.cookie)).text();
    expect(owner).toContain(restoreAction(id, 1));
    expect(owner).toContain(restoreAction(id, 2));
    expect(owner).not.toContain(restoreAction(id, 3));
    expect(owner).toContain('<input type="hidden" name="expected_version" value="3">');
    expect(owner).toContain(`<form class="compare" method="get" action="/a/${id}">`);
    expect(owner.match(/<select name="diff"/g)).toHaveLength(2);
    expect(owner).toContain('<option value="2" selected>v2</option>');

    const carasPage = await versions(helpdesk, [{ html: "one", visibility: "public" }, { html: "two" }], asCara);
    for (const [artifact, cookie] of [[id, ben.cookie], [id, undefined], [carasPage, cara.cookie]] as const) {
      const html = await (await page(artifact, "", cookie)).text();
      expect(html).toContain('<form class="compare"');
      expect(html).not.toContain("/restore");
    }
    expect(await (await page(await versions(ana.key, [{ html: "one" }]), "", ana.cookie)).text()).not.toContain('<form class="compare"');
  });

  test("offers no Restore for a version whose files the current version already serves", async () => {
    const id = await versions(ana.key, [{ html: "one" }, { html: "two" }, { html: "three" }]);
    await callTool(ana.key, "restore_version", { artifact_id: id, version: 1 });
    await callTool(ana.key, "restore_version", { artifact_id: id, version: 2 });
    await callTool(ana.key, "restore_version", { artifact_id: id, version: 4 });
    // v6 restores v4, which restored v1: v1, v4 and v6 serve the same files.
    const html = await (await page(id, "", ana.cookie)).text();
    expect([1, 2, 3, 4, 5, 6].filter((version) => html.includes(restoreAction(id, version)))).toEqual([2, 3, 5]);
  });

  test("Restore is a form post that lands back on the page, now at the restored version", async () => {
    const id = await versions(ana.key, [{ html: "one" }, { html: "two" }]);
    const post = (cookie: string, expected: string) =>
      send(new Request(`${APP}/a/${id}/versions/1/restore`, { method: "POST", headers: { cookie, origin: APP }, body: new URLSearchParams({ expected_version: expected }) }));
    const stale = await post(ana.cookie, "1");
    expect(stale.status).toBe(409);
    const refused = await post(ben.cookie, "2");
    expect(refused.status).toBe(404);
    const restored = await post(ana.cookie, "2");
    expect(restored.status).toBe(303);
    expect(restored.headers.get("location")).toBe(`/a/${id}`);
    expect(await served(id, ana.cookie)).toBe(asServed("one"));
    const event = await env.STORE.first<{ detail: string }>("SELECT detail FROM events WHERE action = 'artifact.restore'");
    expect(JSON.parse(event?.detail ?? "{}")).toEqual({ version: 3, restored_from: 1, surface: "browser" });
    const crossSite = await send(new Request(`${APP}/a/${id}/versions/1/restore`, { method: "POST", headers: { cookie: ana.cookie, origin: "https://evil.example" }, body: new URLSearchParams() }));
    expect(crossSite.status).toBe(403);
  });

  test("Compare lists the files and shows the lines escaped, from a link or the form", async () => {
    const id = await versions(ana.key, [
      { visibility: "public", files: [{ path: "index.html", content: "<h1>Report</h1>\n<p>98.7%</p>\n<script>alert(1)</script>\n" }, { path: "old.txt", content: "x\n" }] },
      { files: [{ path: "index.html", content: "<h1>Report</h1>\n<p>98.9%</p>\n<script>alert(2)</script>\n" }, { path: "new.txt", content: "y\n" }] }
    ]);
    const fromLink = await page(id, "?diff=1..2", ana.cookie);
    expect(fromLink.status).toBe(200);
    const html = await fromLink.text();
    expect(await (await page(id, "?diff=1&diff=2", ana.cookie)).text()).toBe(html);
    expect(html).toContain("Comparing");
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("<script>alert");
    expect(html).toContain('<td class="del"><del>&lt;p&gt;98.<mark>7</mark>%&lt;/p&gt;</del></td>');
    expect(html).toContain('<td class="ins"><ins>&lt;script&gt;alert(<mark>2</mark>)&lt;/script&gt;</ins></td>');
    expect(html).toContain("@@ -1,3 +1,3 @@");
    expect(html).toContain('<span class="status status-added">Added</span>');
    expect(html).toContain('<span class="status status-removed">Removed</span>');
    expect(html).toContain(`href="/a/${id}?diff=1..2&amp;path=new.txt"`);
    expect(await (await page(id, "?diff=1..2&path=new.txt", ana.cookie)).text()).toContain('<td class="ins"><ins>y</ins></td>');
    expect(await (await page(id, "?diff=2..2", ana.cookie)).text()).toContain("No changes in this file.");
    expect(await (await page(id, "?diff=1..2&path=", ana.cookie)).text()).toBe(html);
    const newline = await versions(ana.key, [{ html: "a\nb" }, { html: "a\nb\n" }]);
    const marked = await (await page(newline, "?diff=1..2", ana.cookie)).text();
    expect(marked).toContain('<td class="del"><del>b<span class="eof">No newline at end of file</span></del></td>');
    expect(marked).toContain('<td class="ins"><ins>b</ins></td>');

    expect((await page(id, "?diff=1..2")).status).toBe(200);
    expect((await page(id, "?diff=1..x", ana.cookie)).status).toBe(400);
    expect((await page(id, "?diff=1..9", ana.cookie)).status).toBe(400);
    const hidden = await versions(ana.key, [{ html: "one" }, { html: "two" }]);
    expect((await page(hidden, "?diff=1..2", ben.cookie)).status).toBe(404);
    const signedOut = await page(hidden, "?diff=1..2");
    expect(signedOut.status).toBe(302);
    expect(signedOut.headers.get("location")).toBe(`/auth/login?return=${encodeURIComponent(`/a/${hidden}?diff=1..2`)}`);
  });

  test("Compare counts the lines, marks the words that changed, and links between unified and split", async () => {
    const id = await versions(ana.key, [
      { html: "<h1>Report</h1>\n<p>Revenue grew 4% in Q3.</p>\n<p>Churn fell.</p>\n" },
      { html: "<h1>Report</h1>\n<p>Revenue grew 6% in Q3.</p>\n<p>Churn fell.</p>\n<p>Two regions joined.</p>\n" }
    ]);
    const unified = await (await page(id, "?diff=1..2", ana.cookie)).text();
    // One file changed, so its counts are the totals: one line removed and two added, three of the five blocks.
    expect(unified).toContain('<p class="summary">1 file changed · <span class="added">+2</span> <span class="removed">−1</span></p>');
    expect(unified).toContain(
      '<span class="diffstat"><span class="added">+2</span><span class="removed">−1</span><span class="blocks" aria-hidden="true"><span class="b-add"></span><span class="b-add"></span><span class="b-del"></span><span class="b-none"></span><span class="b-none"></span></span></span>'
    );
    expect(unified).toContain('<table class="diff unified">');
    expect(unified).toContain('<tr><td class="num num-del">2</td><td class="num num-del"></td><td class="del"><del>&lt;p&gt;Revenue grew <mark>4</mark>% in Q3.&lt;/p&gt;</del></td></tr>');
    expect(unified).toContain('<tr><td class="num num-ins"></td><td class="num num-ins">2</td><td class="ins"><ins>&lt;p&gt;Revenue grew <mark>6</mark>% in Q3.&lt;/p&gt;</ins></td></tr>');
    // An added line that pairs with no removed one has nothing marked.
    expect(unified).toContain('<td class="ins"><ins>&lt;p&gt;Two regions joined.&lt;/p&gt;</ins></td>');
    expect(unified).toContain(`<a href="/a/${id}?diff=1..2&amp;path=index.html" aria-current="page">Unified</a><a href="/a/${id}?diff=1..2&amp;path=index.html&amp;view=split">Split</a>`);

    const split = await (await page(id, "?diff=1..2&view=split", ana.cookie)).text();
    // Each side is a table of its own, row for row: v1's lines on the left, v2's on the right.
    const [left, right] = [...split.matchAll(/<table class="diff split" aria-label="(v\d)"><tbody>(.*?)<\/tbody><\/table>/gs)].map((match) => [match[1], match[2].match(/<tr[^>]*>.*?<\/tr>/gs)]);
    expect([left[0], right[0], left[1]?.length, right[1]?.length]).toEqual(["v1", "v2", 5, 5]);
    expect([left[1]?.[2], right[1]?.[2]]).toEqual([
      '<tr><td class="num num-del">2</td><td class="del"><del>&lt;p&gt;Revenue grew <mark>4</mark>% in Q3.&lt;/p&gt;</del></td></tr>',
      '<tr><td class="num num-ins">2</td><td class="ins"><ins>&lt;p&gt;Revenue grew <mark>6</mark>% in Q3.&lt;/p&gt;</ins></td></tr>'
    ]);
    expect([left[1]?.[4], right[1]?.[4]]).toEqual(['<tr><td class="num none"></td><td class="none"></td></tr>', '<tr><td class="num num-ins">4</td><td class="ins"><ins>&lt;p&gt;Two regions joined.&lt;/p&gt;</ins></td></tr>']);
    expect(split).toContain(`<a href="/a/${id}?diff=1..2&amp;path=index.html">Unified</a><a href="/a/${id}?diff=1..2&amp;path=index.html&amp;view=split" aria-current="page">Split</a>`);
    // The version pickers keep the view, and the page carries no script for either.
    expect(split).toContain('<input type="hidden" name="view" value="split">');
    // Only the theme script, which every page the service renders carries.
    expect([split.match(/<script[^>]*>/g), unified.match(/<script[^>]*>/g)]).toEqual([['<script src="/ui/theme.js">'], ['<script src="/ui/theme.js">']]);
    expect(await (await page(id, "?diff=1..2&view=sideways", ana.cookie)).text()).toBe(unified);

    const several = await versions(ana.key, [
      { files: [{ path: "index.html", content: "<p>one</p>\n" }, { path: "app.js", content: "run(1);\n" }, { path: "logo.png", content: png(1), encoding: "base64" }] },
      { files: [{ path: "index.html", content: "<p>two</p>\n" }, { path: "app.js", content: "run(2);\n" }, { path: "logo.png", content: png(1), encoding: "base64" }] }
    ]);
    const html = await (await page(several, "?diff=1..2&view=split", ana.cookie)).text();
    // Only the file in view is read line by line: the summary has no totals, and its card has its own counts.
    expect(html).toContain('<p class="summary">2 files changed</p>');
    expect(html).toContain('<span class="path">index.html</span><span class="status status-changed">Changed</span><span class="diffstat"><span class="added">+1</span><span class="removed">−1</span>');
    expect(html).toContain(`<a href="/a/${several}?diff=1..2&amp;path=app.js&amp;view=split"><span class="path">app.js</span><span class="status status-changed">Changed</span></a>`);
    expect(html).toContain('<details><summary>1 unchanged file</summary>');
    const logo = await (await page(several, "?diff=1..2&path=logo.png", ana.cookie)).text();
    expect(logo).toContain('<details open><summary>1 unchanged file</summary>');
    expect(logo).toContain('<span class="status status-same">Unchanged</span><span class="diffstat">5 B → 5 B</span></summary>\n<p class="note">Binary file: compared by status only.</p>');
  });
});
