import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig } from "./config";
import { contentURL, mintViewToken } from "./content";
import { createService, createSession, mintAgentKey, mintKey, recordSignIn } from "./identity";
import VIEWER_SCRIPT from "./mcp_viewer_script";
import type { KeyLimits } from "./restrictions";
import { APP, buildEnv, CONTENT, FakeContext } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const VIEWER = "ui://string-artifacts/viewer";
const MIME = "text/html;profile=mcp-app";
const UI = "io.modelcontextprotocol/ui";
const MODERN = "2026-07-28";
const NO_LIMITS: KeyLimits = { tools: null, max_visibility: null, projects: null };
const CDNS = ["https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net"];
const CSP = {
  frameDomains: [CONTENT],
  connectDomains: [CONTENT, ...CDNS],
  resourceDomains: [CONTENT, ...CDNS, "https://fonts.googleapis.com", "https://fonts.gstatic.com"],
  baseUriDomains: [CONTENT]
};

type Person = { id: string; email: string; cookie: string; key: string; keyID: string };
type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[]; _meta?: Record<string, string> };

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

afterEach(() => setSystemTime());

async function person(email: string, organizationID: string | null = "team"): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const key = await keyFor(user.id);
  return { id: user.id, email, cookie, key: key.secret, keyID: key.id };
}

function keyFor(holderID: string, limits?: Partial<KeyLimits>, canActAs = false): Promise<{ id: string; secret: string }> {
  const key = { principalID: holderID, name: "laptop", scope: "write" as const, canActAs, createdBy: holderID, expiresAt: null, limits: limits && { ...NO_LIMITS, ...limits } };
  return mintKey(env.STORE, key, NOW());
}

async function rpc(secret: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<any> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })
  );
  expect(response.status).toBe(200);
  return response.json();
}

const callTool = async (secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<ToolResult> =>
  (await rpc(secret, "tools/call", { name, arguments: args }, headers)).result;

/** A tool call that has to succeed. */
async function tool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<any> {
  const result = await callTool(secret, name, args, headers);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

/** A tool call that has to succeed and give a view link, which its result carries in _meta. */
async function view(secret: string, name: string, args: Record<string, unknown>): Promise<{ id: string; viewURL: string; expiresAt: string }> {
  const result = await callTool(secret, name, args);
  if (result.isError || !result._meta) throw new Error(`${name}: ${result.content[0].text}`);
  return { id: result.structuredContent.id, viewURL: result._meta.view_url, expiresAt: result._meta.view_expires_at };
}

/** A request as a 2026-07-28 client sends it: the version in _meta, mirrored with the method and name in headers. */
async function modern(secret: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<Response> {
  const mirrored: Record<string, string> = { "mcp-protocol-version": MODERN, "mcp-method": method };
  const name = params.uri ?? params.name;
  if (typeof name === "string") mirrored["mcp-name"] = name;
  const meta = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };
  return send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...mirrored, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: { ...params, _meta: meta } })
    })
  );
}

const status = async (url: string) => (await send(new Request(url))).status;

describe("the MCP Apps viewer", () => {
  test("initialize and server/discover advertise resources and the UI extension", async () => {
    const ana = await person("ana@string.example");
    const initialized = await rpc(ana.key, "initialize", { protocolVersion: "2025-11-25", capabilities: { extensions: { [UI]: { mimeTypes: [MIME] } } } });
    expect(initialized.result.capabilities).toEqual({ tools: { listChanged: false }, resources: { listChanged: false }, extensions: { [UI]: {} } });
    const discovered = (await (await modern(ana.key, "server/discover")).json()) as any;
    expect(discovered.result.capabilities).toEqual(initialized.result.capabilities);
  });

  test("read_artifact, publish_artifact and import_url point hosts at the viewer, and no other tool does", async () => {
    const ana = await person("ana@string.example");
    const tools = (await rpc(ana.key, "tools/list")).result.tools as { name: string; _meta?: unknown }[];
    const linked = tools.filter((tool) => tool._meta !== undefined);
    expect(linked.map((tool) => tool.name)).toEqual(["publish_artifact", "import_url", "read_artifact"]);
    for (const tool of linked) expect(tool._meta).toEqual({ ui: { resourceUri: VIEWER }, "ui/resourceUri": VIEWER });
    const limited = await keyFor(ana.id, { tools: ["list_artifacts"] });
    expect((await rpc(limited.secret, "tools/list")).result.tools.filter((tool: { _meta?: unknown }) => tool._meta)).toEqual([]);
  });

  test("resources/list names the viewer alone, with the CSP it needs", async () => {
    const ana = await person("ana@string.example");
    expect((await rpc(ana.key, "resources/list")).result).toEqual({
      resources: [
        {
          uri: VIEWER,
          name: "viewer",
          title: "String Artifacts",
          description: "Shows the artifact read_artifact or publish_artifact returned.",
          mimeType: MIME,
          _meta: { ui: { csp: CSP, prefersBorder: true } }
        }
      ]
    });
    expect((await rpc(ana.key, "resources/templates/list")).result).toEqual({ resourceTemplates: [] });
  });

  test("resources/read returns the viewer page with its script inline, the origins it checks against, and no key", async () => {
    const ana = await person("ana@string.example");
    const { contents } = (await rpc(ana.key, "resources/read", { uri: VIEWER })).result;
    expect(contents).toHaveLength(1);
    const [viewer] = contents;
    expect(viewer).toMatchObject({ uri: VIEWER, mimeType: MIME, _meta: { ui: { csp: CSP, prefersBorder: true } } });
    expect(viewer.text).toStartWith("<!doctype html>");
    expect(viewer.text).toContain(`<body data-app-origin="${APP}" data-content-origin="${CONTENT}" data-frame-ancestors="${APP}">`);
    expect(viewer.text).toContain(`<script>${VIEWER_SCRIPT}</script>`);
    expect(viewer.text.match(/<\/script|<!--/gi)).toEqual(["</script"]);
    expect(viewer.text).not.toContain("sk_art_");
  });

  test("a read of any other resource is not found, with the code each revision uses", async () => {
    const ana = await person("ana@string.example");
    for (const uri of ["ui://string-artifacts/other", `${APP}/a/art_x`]) {
      expect((await rpc(ana.key, "resources/read", { uri })).error).toEqual({ code: -32002, message: "Resource not found", data: { uri } });
      const response = await modern(ana.key, "resources/read", { uri });
      expect(((await response.json()) as any).error).toEqual({ code: -32602, message: "Resource not found", data: { uri } });
    }
  });

  test("2026-07-28 answers the resource methods complete and cacheable by anyone, and mirrors the uri in Mcp-Name", async () => {
    const ana = await person("ana@string.example");
    const listed = (await (await modern(ana.key, "resources/list")).json()) as any;
    expect(listed.result).toMatchObject({ resultType: "complete", ttlMs: 3_600_000, cacheScope: "public", resources: [{ uri: VIEWER }] });
    const read = (await (await modern(ana.key, "resources/read", { uri: VIEWER })).json()) as any;
    expect(read.result).toMatchObject({ resultType: "complete", ttlMs: 3_600_000, cacheScope: "public", contents: [{ uri: VIEWER, mimeType: MIME }] });
    const mismatched = await modern(ana.key, "resources/read", { uri: VIEWER }, { "mcp-name": "ui://string-artifacts/other" });
    expect(mismatched.status).toBe(400);
    expect(((await mismatched.json()) as any).error).toEqual({ code: -32020, message: `Header mismatch: Mcp-Name must be ${VIEWER}` });
    const encoded = await modern(ana.key, "resources/read", { uri: VIEWER }, { "mcp-name": `=?base64?${btoa(VIEWER)}?=` });
    expect(encoded.status).toBe(200);
    // A method that shares a name with something every object has is still just unknown.
    const inherited = await modern(ana.key, "toString");
    expect([inherited.status, ((await inherited.json()) as any).error.code]).toEqual([404, -32601]);
  });
});

describe("the view link a tool mints", () => {
  test("read_artifact and publish_artifact over MCP give one that shows that version, sandboxed and uncached, with its files", async () => {
    const ana = await person("ana@string.example");
    const files = [
      { path: "index.html", content: '<link rel="stylesheet" href="site.css"><p>v1</p>' },
      { path: "site.css", content: "p{color:red}" }
    ];
    const published = await view(ana.key, "publish_artifact", { title: "Inline", files });
    expect(published.viewURL).toStartWith(`${CONTENT}/t/${published.id}.1.${ana.id}.`);
    expect(published.viewURL).toContain(`.${ana.keyID}.`);
    const page = await send(new Request(published.viewURL));
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toStartWith("sandbox allow-scripts");
    expect(page.headers.get("content-security-policy")).not.toContain("allow-same-origin");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).toBe(files[0].content);
    expect(await (await send(new Request(new URL("site.css", published.viewURL)))).text()).toBe("p{color:red}");

    await tool(ana.key, "publish_artifact", { artifact_id: published.id, html: "<p>v2</p>" });
    const old = await view(ana.key, "read_artifact", { artifact_id: published.id, version: 1 });
    expect(old.viewURL).toStartWith(`${CONTENT}/t/${published.id}.1.`);
    expect(await (await send(new Request(old.viewURL))).text()).toBe(files[0].content);
    expect(await (await send(new Request(published.viewURL))).text()).toBe(files[0].content);
    const current = await view(ana.key, "read_artifact", { artifact_id: published.id });
    expect(await (await send(new Request(current.viewURL))).text()).toBe("<p>v2</p>");
  });

  test("lasts an hour, and says until when", async () => {
    const ana = await person("ana@string.example");
    const start = Date.now();
    setSystemTime(new Date(start));
    const { viewURL, expiresAt } = await view(ana.key, "publish_artifact", { title: "Brief", html: "x" });
    expect(Date.parse(expiresAt) - start).toBeGreaterThan(3_599_000);
    expect(Date.parse(expiresAt) - start).toBeLessThanOrEqual(3_601_000);
    expect(await status(viewURL)).toBe(200);
    // WHY: only past expiry, which is refused before storage, since an S3 store refuses a request signed far from its clock.
    setSystemTime(new Date(start + 61 * 60_000));
    expect(await status(viewURL)).toBe(404);
  });

  test("stays out of structuredContent, the text the model reads and REST, and a service acting for someone gets none", async () => {
    const ana = await person("ana@string.example");
    const published = await callTool(ana.key, "publish_artifact", { title: "Quiet", html: "x" });
    const read = await callTool(ana.key, "read_artifact", { artifact_id: published.structuredContent.id });
    for (const result of [published, read]) {
      expect(result._meta?.view_url).toStartWith(`${CONTENT}/t/`);
      expect(JSON.stringify(result.structuredContent)).not.toContain(`${CONTENT}/t/`);
      expect(result.content[0].text).not.toContain(`${CONTENT}/t/`);
    }

    const auth = { authorization: `Bearer ${ana.key}`, "content-type": "application/json" };
    const created = await send(new Request(`${APP}/api/v1/artifacts`, { method: "POST", headers: auth, body: JSON.stringify({ title: "REST", html: "r" }) }));
    const { id } = (await created.clone().json()) as { id: string };
    expect(await created.text()).not.toContain(`${CONTENT}/t/`);
    expect(await (await send(new Request(`${APP}/api/v1/artifacts/${id}`, { headers: auth }))).text()).not.toContain(`${CONTENT}/t/`);

    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const delegated = (await keyFor(helpdesk.id, undefined, true)).secret;
    const forCara = { "x-act-as": "cara@string.example" };
    const forCaraPage = await callTool(delegated, "publish_artifact", { title: "For Cara", html: "c" }, forCara);
    expect(forCaraPage._meta).toBeUndefined();
    expect((await callTool(delegated, "read_artifact", { artifact_id: forCaraPage.structuredContent.id }, forCara))._meta).toBeUndefined();
  });

  test("keeps its place beside the server info in a 2026-07-28 result's _meta", async () => {
    const ana = await person("ana@string.example");
    const response = await modern(ana.key, "tools/call", { name: "publish_artifact", arguments: { title: "Modern", html: "x" } });
    const { result } = (await response.json()) as any;
    expect(result._meta).toEqual({
      view_url: expect.stringContaining(`${CONTENT}/t/${result.structuredContent.id}.1.`),
      view_expires_at: expect.any(String),
      "io.modelcontextprotocol/serverInfo": { name: "string-artifacts", title: "String Artifacts", version: "1.0.0" }
    });
  });

  test("stops at once when its key is revoked, its holder disabled or the artifact deleted", async () => {
    const ana = await person("ana@string.example");
    const spare = await keyFor(ana.id);
    const id = (await tool(ana.key, "publish_artifact", { title: "Revocable", html: "x" })).id;
    const viaKey = (await view(ana.key, "read_artifact", { artifact_id: id })).viewURL;
    const viaSpare = (await view(spare.secret, "read_artifact", { artifact_id: id })).viewURL;
    expect([await status(viaKey), await status(viaSpare)]).toEqual([200, 200]);

    const revoked = await send(new Request(`${APP}/keys/${ana.keyID}/revoke`, { method: "POST", headers: { cookie: ana.cookie, origin: APP }, body: new URLSearchParams() }));
    expect(revoked.status).toBe(303);
    expect([await status(viaKey), await status(viaSpare)]).toEqual([404, 200]);

    await tool(spare.secret, "delete_artifact", { artifact_id: id });
    expect(await status(viaSpare)).toBe(410);

    const kept = (await view(spare.secret, "publish_artifact", { title: "Kept", html: "x" })).viewURL;
    await env.STORE.run("UPDATE principals SET disabled_at = ? WHERE id = ?", [NOW(), ana.id]);
    expect(await status(kept)).toBe(404);
  });

  test("reads only as its key, whose holder and token the server signed", async () => {
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const spare = await keyFor(ana.id);
    const { id, viewURL } = await view(ana.key, "publish_artifact", { title: "Signed", html: "x" });
    expect(await status(viewURL.replace(`.${ana.keyID}.`, `.${spare.id}.`))).toBe(404);

    // A token the server signed, for a key its viewer does not hold: no tool mints one, and none reads.
    const config = assertConfig(env);
    const crossed = await mintViewToken(config, { artifactID: id, version: 1, viewerID: ben.id, keyID: ana.keyID });
    expect(await status(contentURL(config, crossed))).toBe(404);
    const anonymous = await mintViewToken(config, { artifactID: id, version: 1, viewerID: null, keyID: ana.keyID });
    expect(await status(contentURL(config, anonymous))).toBe(404);
  });

  test("is checked again on every request: a page made less visible stops showing", async () => {
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const id = (await tool(ana.key, "publish_artifact", { title: "Shared", html: "x", visibility: "org" })).id;
    const benView = (await view(ben.key, "read_artifact", { artifact_id: id })).viewURL;
    expect(await status(benView)).toBe(200);
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "private" });
    expect(await status(benView)).toBe(404);
  });

  test("keeps its key's restrictions: a key limited to projects stops reading a page moved out of them, and the refusal is its key's", async () => {
    const ana = await person("ana@string.example");
    const inside = await tool(ana.key, "create_project", { name: "Inside" });
    const outside = await tool(ana.key, "create_project", { name: "Outside" });
    const limited = await keyFor(ana.id, { projects: [inside.id] });
    const published = await view(limited.secret, "publish_artifact", { title: "Filed", html: "x", project_id: inside.id });
    expect(await status(published.viewURL)).toBe(200);

    await tool(ana.key, "move_artifact", { artifact_id: published.id, project_id: outside.id });
    expect(await status(published.viewURL)).toBe(404);
    const denied = await env.STORE.query<{ detail: string }>("SELECT detail FROM events WHERE action = 'artifact.read.denied' AND artifact_id = ?", [published.id]);
    expect(denied.map((event) => JSON.parse(event.detail))).toEqual([expect.objectContaining({ key_id: limited.id, surface: "mcp", status: 404 })]);

    // The unrestricted key reads it where it is now.
    expect(await status((await view(ana.key, "read_artifact", { artifact_id: published.id })).viewURL)).toBe(200);
  });

  test("an agent's stops with its sponsor", async () => {
    const ana = await person("ana@string.example");
    const agent = await tool(ana.key, "create_agent", { name: "Claude", agent_type: "claude" });
    const minted = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "read", canActAs: false, createdBy: ana.id, expiresAt: null }, NOW());
    if (!minted) throw new Error("no key minted");
    const id = (await tool(ana.key, "publish_artifact", { title: "For Claude", html: "x" })).id;
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { principal_id: agent.id }, role: "viewer" });
    const { viewURL } = await view(minted.secret, "read_artifact", { artifact_id: id });
    expect(viewURL).toStartWith(`${CONTENT}/t/${id}.1.${agent.id}.`);
    expect(await status(viewURL)).toBe(200);
    // As disabling a person did before agents were disabled with them.
    await env.STORE.run("UPDATE principals SET disabled_at = ? WHERE id = ?", [NOW(), ana.id]);
    expect(await status(viewURL)).toBe(404);
  });
});

describe("frame-ancestors on the content origin", () => {
  const policy = async () => {
    const ana = await person("ana@string.example");
    const { viewURL } = await view(ana.key, "publish_artifact", { title: "Framed", html: "x" });
    return (await send(new Request(viewURL))).headers.get("content-security-policy") ?? "";
  };

  test("is the app origin alone by default, and adds UI_FRAME_ANCESTORS, changing nothing else, which the viewer is told too", async () => {
    const unset = await policy();
    expect(unset).toContain(`; frame-ancestors ${APP}; `);
    env = buildEnv({ UI_FRAME_ANCESTORS: " https://claude.ai\nhttps://*.claudemcpcontent.com  vscode-webview: http://localhost:5173 " });
    const listed = `${APP} https://claude.ai https://*.claudemcpcontent.com vscode-webview: http://localhost:5173`;
    expect(await policy()).toBe(unset.replace(`frame-ancestors ${APP};`, `frame-ancestors ${listed};`));
    const ana = await person("ana@string.example");
    expect((await rpc(ana.key, "resources/read", { uri: VIEWER })).result.contents[0].text).toContain(`data-frame-ancestors="${listed}"`);
  });

  for (const source of ["https://claude.ai;script-src", "'none'", "*", "https:", "http:", "claude.ai", "https://claude.ai/chat", "https://claude.ai,https://chatgpt.com"]) {
    test(`refuses ${JSON.stringify(source)} in UI_FRAME_ANCESTORS`, () => {
      expect(() => assertConfig(buildEnv({ UI_FRAME_ANCESTORS: `https://claude.ai ${source}` }))).toThrow(`"${source}" is neither`);
    });
  }
});
