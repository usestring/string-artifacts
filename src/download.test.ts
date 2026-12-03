import { TEAM } from "./config";
import { beforeEach, describe, expect, test } from "bun:test";

import { sha256Hex } from "./crypto_helpers";
import { createService, mintKey, recordSignIn } from "./identity";
import { APP, buildEnv, CONTENT, FakeContext, notAllowed } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

async function personKey(email: string, organizationID: string | null = TEAM.id, tools: string[] | null = null): Promise<{ id: string; keyID: string; key: string }> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const limits = tools ? { tools, max_visibility: null, projects: null } : undefined;
  const { id, secret } = await mintKey(env.STORE, { principalID: user.id, name: "laptop", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null, limits }, NOW());
  return { id: user.id, keyID: id, key: secret };
}

async function callTool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<ToolResult> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  return ((await response.json()) as { result: ToolResult }).result;
}

async function tool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<any> {
  const result = await callTool(secret, name, args, headers);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 255]);
const SITE = [
  { path: "index.html", content: '<link rel="stylesheet" href="assets/site.css"><img src="assets/logo.png">' },
  { path: "about.html", content: "<p>About this site</p>" },
  { path: "assets/site.css", content: "p{color:red}" },
  { path: "assets/logo.png", content: Buffer.from(PNG).toString("base64"), encoding: "base64" }
];

describe("download_artifact", () => {
  test("lists a version's files with a link each one downloads from, byte for byte", async () => {
    const ana = await personKey("ana@string.example");
    const published = await tool(ana.key, "publish_artifact", { title: "Site", files: SITE });
    await tool(ana.key, "publish_artifact", { artifact_id: published.id, html: "<p>v2</p>" });

    const current = await tool(ana.key, "download_artifact", { artifact_id: published.id });
    expect(current).toMatchObject({ id: published.id, version: 2, title: "Site", files: [{ path: "index.html", bytes: 9 }] });
    expect(current.url).toStartWith(`${CONTENT}/t/${published.id}.2.${ana.id}.`);
    expect(current.url).toEndWith("/");
    expect(Date.parse(current.expires_at) - Date.now()).toBeGreaterThan(55 * 60_000);

    const first = await tool(ana.key, "download_artifact", { artifact_id: published.id, version: 1 });
    expect(first.files.map((file: { path: string }) => file.path).sort()).toEqual(["about.html", "assets/logo.png", "assets/site.css", "index.html"]);
    for (const file of first.files) {
      const response = await send(new Request(`${first.url}${file.path}`));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const bytes = new Uint8Array(await response.arrayBuffer());
      expect(bytes.length).toBe(file.bytes);
      expect(await sha256Hex(bytes)).toBe(file.sha256);
    }
    expect(new Uint8Array(await (await send(new Request(`${first.url}assets/logo.png`))).arrayBuffer())).toEqual(PNG);

    const reads = await env.STORE.query<{ detail: string }>("SELECT detail FROM events WHERE action = 'artifact.read' AND artifact_id = ?", [published.id]);
    expect(reads.map((row) => JSON.parse(row.detail))).toContainEqual(expect.objectContaining({ version: 1, download: true, surface: "mcp" }));
  });

  test("the link reads as its key: revoking the key or losing access ends it", async () => {
    const ana = await personKey("ana@string.example");
    const published = await tool(ana.key, "publish_artifact", { title: "Org page", html: "<p>org</p>", visibility: "org" });
    const ben = await personKey("ben@string.example");
    const link = await tool(ben.key, "download_artifact", { artifact_id: published.id });
    expect((await send(new Request(`${link.url}index.html`))).status).toBe(200);
    await tool(ana.key, "update_artifact_settings", { artifact_id: published.id, visibility: "private" });
    expect((await send(new Request(`${link.url}index.html`))).status).toBe(404);

    const own = await tool(ana.key, "download_artifact", { artifact_id: published.id });
    expect((await send(new Request(`${own.url}index.html`))).status).toBe(200);
    await tool(ana.key, "revoke_key", { key_id: ana.keyID });
    expect((await send(new Request(`${own.url}index.html`))).status).toBe(404);
  });

  test("refuses what the caller cannot open, a service acting for someone, and a key without the tool", async () => {
    const ana = await personKey("ana@string.example");
    const published = await tool(ana.key, "publish_artifact", { title: "Private", html: "<p>mine</p>" });
    const ben = await personKey("ben@string.example");
    const hidden = await callTool(ben.key, "download_artifact", { artifact_id: published.id });
    expect(hidden.structuredContent.error).toMatchObject({ status: 404, message: "No such artifact, or you cannot see it" });

    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = await mintKey(env.STORE, { principalID: helpdesk.id, name: "production", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW());
    const acting = await callTool(delegated.secret, "download_artifact", { artifact_id: published.id }, { "x-act-as": "ana@string.example" });
    expect(acting.structuredContent.error).toMatchObject({
      status: 403,
      message: "A download link reads as the key that asked for it, so a service acting for someone reads files with read_artifact"
    });
    const [denied] = await env.STORE.query<{ artifact_id: string }>("SELECT artifact_id FROM events WHERE action = 'artifact.download.denied'");
    expect(denied.artifact_id).toBe(published.id);

    const narrow = await personKey("cy@string.example", TEAM.id, ["read_artifact"]);
    expect((await callTool(narrow.key, "download_artifact", { artifact_id: published.id })).content[0].text).toBe(notAllowed("download_artifact"));

    await tool(ana.key, "delete_artifact", { artifact_id: published.id });
    expect((await callTool(ana.key, "download_artifact", { artifact_id: published.id })).structuredContent.error.status).toBe(410);
  });

  test("GET /api/v1/artifacts/:id/download", async () => {
    const ana = await personKey("ana@string.example");
    const published = await tool(ana.key, "publish_artifact", { title: "REST", html: "<p>rest</p>" });
    const response = await send(new Request(`${APP}/api/v1/artifacts/${published.id}/download?version=1`, { headers: { authorization: `Bearer ${ana.key}` } }));
    expect(response.status).toBe(200);
    const link = (await response.json()) as { url: string; version: number };
    expect(link.version).toBe(1);
    expect(await (await send(new Request(`${link.url}index.html`))).text()).toBe("<p>rest</p>");
  });
});
