import { beforeEach, describe, expect, test } from "bun:test";

import { mintKey, recordSignIn } from "./identity";
import { MAX_BATCH } from "./mcp";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
let key: string;

const MODERN = "2026-07-28";
const META = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };
const SERVER_META = { "io.modelcontextprotocol/serverInfo": { name: "string-artifacts", title: "String Artifacts", version: "1.0.0" } };

beforeEach(async () => {
  env = buildEnv();
  ctx = new FakeContext();
  const user = await recordSignIn(env.STORE, "ana@string.example", "ana", "team", new Date().toISOString());
  key = (await mintKey(env.STORE, { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, new Date().toISOString())).secret;
});

/** A request as a 2026-07-28 client sends it: the version in _meta, mirrored with the method and name in headers. */
function modern(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<Response> {
  const mirrored: Record<string, string> = { "mcp-protocol-version": MODERN, "mcp-method": method };
  if (typeof params.name === "string") mirrored["mcp-name"] = params.name;
  return worker.fetch(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}`, ...mirrored, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: { ...params, _meta: { ...META, ...((params._meta as object) ?? {}) } } })
    }),
    env,
    ctx
  );
}

describe("protocol version 2026-07-28", () => {
  test("server/discover lists every version, the tools capability and the instructions", async () => {
    const response = await modern("server/discover");
    expect(response.status).toBe(200);
    const { result } = (await response.json()) as any;
    expect(result).toMatchObject({
      resultType: "complete",
      supportedVersions: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"],
      capabilities: { tools: { listChanged: false } },
      ttlMs: 3_600_000,
      cacheScope: "private",
      _meta: SERVER_META
    });
    expect(result.instructions).toContain("edit_artifact");
  });

  test("tools/list and tools/call need no initialize, and every result says it is complete", async () => {
    const listed = (await (await modern("tools/list")).json()) as any;
    expect(listed.result).toMatchObject({ resultType: "complete", ttlMs: 3_600_000, cacheScope: "private", _meta: SERVER_META });
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toContain("edit_artifact");
    const called = (await (await modern("tools/call", { name: "whoami", arguments: {} })).json()) as any;
    expect(called.result).toMatchObject({ resultType: "complete", structuredContent: { email: "ana@string.example" }, _meta: SERVER_META });
    const refused = (await (await modern("tools/call", { name: "read_artifact", arguments: { artifact_id: "art_missing" } })).json()) as any;
    expect(refused.result).toMatchObject({ resultType: "complete", isError: true });
  });

  test("refuses a version it does not serve this way, headers that disagree with the body, and an unknown method", async () => {
    const unsupported = await modern("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-11-25" } }, { "mcp-protocol-version": "2025-11-25" });
    expect(unsupported.status).toBe(400);
    expect(((await unsupported.json()) as any).error).toEqual({
      code: -32022,
      message: "Unsupported protocol version",
      data: { supported: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"], requested: "2025-11-25" }
    });
    for (const [headers, reason] of [
      [{ "mcp-protocol-version": "2025-11-25" }, "MCP-Protocol-Version must be 2026-07-28, the version in _meta"],
      [{ "mcp-method": "tools/list" }, "Mcp-Method must be tools/call"],
      [{ "mcp-name": "read_artifact" }, "Mcp-Name must be whoami"],
      // Base64 that atob refuses, five characters long, is a mismatch too.
      [{ "mcp-name": "=?base64?abcde?=" }, "Mcp-Name must be whoami"]
    ] as const) {
      const mismatched = await modern("tools/call", { name: "whoami", arguments: {} }, headers);
      expect(mismatched.status).toBe(400);
      expect(((await mismatched.json()) as any).error).toEqual({ code: -32020, message: `Header mismatch: ${reason}` });
    }
    const encoded = await modern("tools/call", { name: "whoami", arguments: {} }, { "mcp-name": `=?base64?${btoa("whoami")}?=` });
    expect(encoded.status).toBe(200);
    const unknown = await modern("ping");
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as any).error.code).toBe(-32601);
  });

  test("an initialize asking for it negotiates the newest version that has initialize", async () => {
    const response = await worker.fetch(
      new Request(`${APP}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: MODERN, capabilities: {} } })
      }),
      env,
      ctx
    );
    expect(((await response.json()) as any).result.protocolVersion).toBe("2025-11-25");
  });
});

test("JSON-RPC replies echo numeric and string IDs without changing their type or value", async () => {
  const tokens = ["9007199254740992", "9007199254740993", "0.123456789012345678901", "42", '"9007199254740993"', "null"];
  const send = (body: string) => worker.fetch(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body
    }),
    env,
    ctx
  );
  for (const id of tokens) {
    const request = `{"jsonrpc":"2.0","id":${id},"method":"ping"}`;
    const response = await send(request);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(`{"jsonrpc":"2.0","id":${id},"result":{}}`);
  }
  const modernResponse = await send(`{"jsonrpc":"2.0","id":9007199254740993,"method":"tools/list","params":{"_meta":${JSON.stringify(META)}}}`);
  expect(modernResponse.status).toBe(400);
  expect(await modernResponse.text()).toContain('"id":9007199254740993,"error":{"code":-32020');
  const batch = await send('[{"jsonrpc":"2.0","id":9007199254740993,"method":"ping"},{"jsonrpc":"2.0","id":9007199254740992,"method":"missing"},{"jsonrpc":"2.0","method":"notifications/initialized"}]');
  expect(await batch.text()).toBe('[{"jsonrpc":"2.0","id":9007199254740993,"result":{}},{"jsonrpc":"2.0","id":9007199254740992,"error":{"code":-32601,"message":"Method not found: missing"}}]');
});

test("a JSON-RPC batch holds at most MAX_BATCH messages", async () => {
  const send = (count: number) =>
    worker.fetch(
      new Request(`${APP}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(Array.from({ length: count }, (_, id) => ({ jsonrpc: "2.0", id, method: "ping" })))
      }),
      env,
      ctx
    );
  const full = await send(MAX_BATCH);
  expect([full.status, ((await full.json()) as unknown[]).length]).toEqual([200, MAX_BATCH]);
  const over = await send(MAX_BATCH + 1);
  expect(over.status).toBe(400);
  expect(await over.json()).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `A batch holds at most ${MAX_BATCH} messages` } });
});
