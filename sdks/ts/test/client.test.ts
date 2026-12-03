import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ArtifactsClient,
  AuthenticationError,
  BadRequestError,
  ConflictError,
  ConnectionError,
  fileBytes,
  ForbiddenError,
  GoneError,
  NotFoundError,
  RateLimitError,
  ServerError,
  TooLargeError,
  uploadFile,
  VersionConflictError,
  type ClientOptions
} from "../src/index.js";
import { filesFromDirectory, filesFromPath } from "../src/node.js";

type Sent = { url: string; init: RequestInit };
type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };

/** A client whose fetch answers `replies` in order and records every request. */
function fake(replies: Reply[], options: Partial<ClientOptions> = {}) {
  const sent: Sent[] = [];
  const fetch = (async (url: string | URL, init: RequestInit = {}) => {
    sent.push({ url: String(url), init });
    const reply = replies.shift();
    if (!reply) throw new TypeError("connection refused");
    return new Response(reply.body === undefined ? "" : JSON.stringify(reply.body), { status: reply.status ?? 200, headers: reply.headers });
  }) as typeof globalThis.fetch;
  const client = new ArtifactsClient({ baseURL: "https://artifacts.example.com/", apiKey: "sk_art_test", retryDelayMs: 1, fetch, ...options });
  return { client, sent };
}

const summary = { id: "art_1", title: "T", version: 1 };

describe("REST", () => {
  test("sends the key, act-as and client name, and refuses redirects", async () => {
    const { client, sent } = fake([{ body: { name: "Ana" } }], { actAs: { email: "ana@example.com" }, clientName: "ci" });
    expect((await client.whoami()).name).toBe("Ana");
    expect(sent[0].url).toBe("https://artifacts.example.com/api/v1/me");
    expect(sent[0].init.headers).toMatchObject({ authorization: "Bearer sk_art_test", "x-act-as": "ana@example.com", "x-client-name": "ci" });
    expect(sent[0].init.redirect).toBe("error");
  });

  test("maps list parameters onto the query and follows next_cursor", async () => {
    const { client, sent } = fake([
      { body: { artifacts: [{ id: "art_1" }], next_cursor: "c2" } },
      { body: { artifacts: [{ id: "art_2" }], next_cursor: null } }
    ]);
    const ids: string[] = [];
    for await (const artifact of client.iterateArtifacts({ scope: "mine", query: "plan", limit: 1, include_children: false })) ids.push(artifact.id);
    expect(ids).toEqual(["art_1", "art_2"]);
    expect(Object.fromEntries(new URL(sent[0].url).searchParams)).toEqual({ scope: "mine", limit: "1", include_children: "false", q: "plan" });
    expect(new URL(sent[1].url).searchParams.get("cursor")).toBe("c2");
  });

  test("names each call's route", async () => {
    const { client, sent } = fake(Array.from({ length: 6 }, () => ({ body: summary })));
    await client.publishVersion("art_1", { html: "<p>2</p>", expected_version: 1 });
    await client.purgeArtifact("art_1");
    await client.updateShareLink("art_1", "lnk_1", { password: "" });
    await client.shareResource({ type: "project", id: "prj_1" }, { principal: { email: "ben@example.com" }, role: "viewer" });
    await client.unshareResource({ type: "org", id: "org_1" }, { principal_id: "usr_1" });
    await client.readArtifact("art_1", { version: 2, path: "a.png" });
    expect(sent.map((each) => `${each.init.method} ${each.url.replace("https://artifacts.example.com", "")}`)).toEqual([
      "POST /api/v1/artifacts/art_1/versions",
      "DELETE /api/v1/artifacts/art_1?purge=true",
      "PATCH /api/v1/artifacts/art_1/links/lnk_1",
      "POST /api/v1/projects/prj_1/grants",
      "DELETE /api/v1/orgs/org_1/grants?principal_id=usr_1",
      "GET /api/v1/artifacts/art_1?version=2&path=a.png"
    ]);
    expect(JSON.parse(String(sent[0].init.body))).toEqual({ html: "<p>2</p>", expected_version: 1 });
  });

  test("turns each status into its error", async () => {
    const cases: [number, Record<string, unknown>, new (...args: never[]) => Error][] = [
      [400, { message: "bad" }, BadRequestError],
      [401, { message: "who" }, AuthenticationError],
      [403, { message: "no" }, ForbiddenError],
      [404, { message: "No such artifact, or you cannot see it" }, NotFoundError],
      [409, { message: "live link" }, ConflictError],
      [410, { message: "deleted" }, GoneError],
      [413, { message: "big" }, TooLargeError],
      [500, { message: "boom" }, ServerError]
    ];
    for (const [status, error, kind] of cases) {
      const { client } = fake([{ status, body: { error } }], { maxRetries: 0 });
      const refused = await client.readArtifact("art_1").catch((caught) => caught);
      expect(refused).toBeInstanceOf(kind);
      expect(refused).toMatchObject({ status, message: error.message });
    }
  });

  test("gives a version conflict the version the artifact is at", async () => {
    const { client } = fake([{ status: 409, body: { error: { message: "at 3", code: "version_conflict", current_version: 3 } } }]);
    const refused = await client.publishVersion("art_1", { html: "x", expected_version: 2 }).catch((caught) => caught);
    expect(refused).toBeInstanceOf(VersionConflictError);
    expect(refused).toBeInstanceOf(ConflictError);
    expect(refused.currentVersion).toBe(3);
  });
});

describe("retries", () => {
  test("honor Retry-After beyond the computed backoff cap", async () => {
    const { client, sent } = fake([{ status: 429, body: { error: { message: "slow" } }, headers: { "retry-after": "60" } }], { maxRetryDelayMs: 1 });
    const abort = new AbortController();
    const result = client.whoami({ signal: abort.signal }).catch((error) => error);
    await Bun.sleep(20);
    abort.abort();
    await result;
    expect(sent).toHaveLength(1);
  });

  test("repeat a read after a 503 and a lost connection", async () => {
    const { client, sent } = fake([{ status: 503, body: { error: { message: "busy" } } }, { status: 200, body: summary }]);
    expect((await client.readArtifact("art_1")).id).toBe("art_1");
    expect(sent).toHaveLength(2);
    const lost = fake([]);
    expect(await lost.client.whoami().catch((caught) => caught)).toBeInstanceOf(ConnectionError);
    expect(lost.sent).toHaveLength(3);
  });

  test("never repeat a publish the server may have made, except after a 429", async () => {
    const failed = fake([{ status: 503, body: { error: { message: "busy" } } }]);
    expect(await failed.client.publishArtifact({ title: "T", html: "x" }).catch((caught) => caught)).toBeInstanceOf(ServerError);
    expect(failed.sent).toHaveLength(1);
    const limited = fake([{ status: 429, body: { error: { message: "slow down" } }, headers: { "retry-after": "0" } }, { status: 201, body: summary }]);
    expect((await limited.client.publishArtifact({ title: "T", html: "x" })).id).toBe("art_1");
    expect(limited.sent).toHaveLength(2);
  });

  test("stop after maxRetries with the last error", async () => {
    const replies = Array.from({ length: 4 }, () => ({ status: 429, body: { error: { message: "slow down" } }, headers: { "retry-after": "0" } }));
    const { client, sent } = fake(replies, { maxRetries: 2 });
    const refused = await client.whoami().catch((caught) => caught);
    expect(refused).toBeInstanceOf(RateLimitError);
    expect(refused.retryAfterMs).toBe(0);
    expect(sent).toHaveLength(3);
  });
});

describe("limits", () => {
  test("refuse a publish before sending it", async () => {
    const { client, sent } = fake([], { limits: { files: 2, bytes: 10 } });
    const attempts = [
      { title: "T", files: [{ path: "index.html", content: "a" }, { path: "b", content: "b" }, { path: "c", content: "c" }] },
      { title: "T", html: "more than ten bytes" },
      { title: "T", files: [{ path: "/abs.html", content: "a" }] },
      { title: "T", files: [{ path: "a/../index.html", content: "a" }] },
      { title: "T", files: [{ path: "page.html", content: "a" }] },
      { title: "T", files: [{ path: "index.html", content: "%%", encoding: "base64" as const }] },
      { title: "T", html: "x", files: [] },
      { title: "T" }
    ];
    const kinds = [];
    for (const request of attempts) {
      const refused = await client.publishArtifact(request).catch((caught) => caught);
      expect(refused.clientSide).toBe(true);
      kinds.push(refused.constructor.name);
    }
    expect(kinds).toEqual(["TooLargeError", "TooLargeError", "BadRequestError", "BadRequestError", "BadRequestError", "BadRequestError", "BadRequestError", "BadRequestError"]);
    expect(sent).toHaveLength(0);
  });

  test("count base64 files by their decoded bytes", async () => {
    const { client } = fake([{ status: 201, body: summary }], { limits: { bytes: 3 } });
    await client.publishArtifact({ title: "T", files: [{ path: "index.html", content: "" }, { path: "a.bin", content: "AQID", encoding: "base64" }] });
  });

  test("refuse decoded base64 over the byte limit", async () => {
    const { client, sent } = fake([], { limits: { bytes: 2 } });
    await expect(client.publishArtifact({ title: "T", files: [{ path: "index.html", content: "" }, { path: "a.bin", content: "AQID", encoding: "base64" }] })).rejects.toBeInstanceOf(TooLargeError);
    expect(sent).toHaveLength(0);
  });
});

describe("MCP", () => {
  test("calls the tool with the arguments and returns its structured result", async () => {
    const listing = { artifacts: [summary], next_cursor: null };
    const { client, sent } = fake([{ body: { jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: listing } } }], { apiKey: undefined, accessToken: "oat_test" });
    expect(client.transport).toBe("mcp");
    expect((await client.listArtifacts({ query: "plan" })).artifacts[0].id).toBe("art_1");
    expect(sent[0].url).toBe("https://artifacts.example.com/mcp");
    expect(JSON.parse(String(sent[0].init.body))).toMatchObject({ method: "tools/call", params: { name: "list_artifacts", arguments: { query: "plan" } } });
  });

  test("types a tool error by the status it carries", async () => {
    const error = { status: 409, message: "at 3", code: "version_conflict", current_version: 3 };
    const { client } = fake([{ body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "at 3" }], structuredContent: { error }, isError: true } } }], {
      transport: "mcp"
    });
    const refused = await client.publishVersion("art_1", { html: "x" }).catch((caught) => caught);
    expect(refused).toBeInstanceOf(VersionConflictError);
    expect(refused.currentVersion).toBe(3);
  });

  test("refuses act-as and REST for an OAuth token", () => {
    expect(() => new ArtifactsClient({ baseURL: "https://a.example", accessToken: "oat_x", actAs: { email: "a@example.com" } })).toThrow(BadRequestError);
    expect(() => new ArtifactsClient({ baseURL: "https://a.example", accessToken: "oat_x", transport: "rest" })).toThrow(BadRequestError);
    expect(() => new ArtifactsClient({ baseURL: "https://a.example", apiKey: "sk_art_x", accessToken: "oat_x" })).toThrow(BadRequestError);
  });

  test("sends a data file's bytes as base64 content, and refuses a path with a .. segment before sending", async () => {
    const written = { artifact_id: "art_1", created: true, file: { path: "data/chart.png", version: 1 } };
    const { client, sent } = fake([{ body: { jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: written } } }], { transport: "mcp" });
    expect((await client.writeDataFile("art_1", "data/chart.png", new Uint8Array([0x89, 0x50]))).file.version).toBe(1);
    expect(JSON.parse(String(sent[0].init.body)).params.arguments).toEqual({ artifact_id: "art_1", path: "data/chart.png", content: "iVA=", encoding: "base64" });
    expect(await client.deleteDataFile("art_1", "data/../index.html").catch((caught) => caught)).toBeInstanceOf(BadRequestError);
    expect(sent).toHaveLength(1);
  });
});

describe("files", () => {
  test("reads a directory, leaving out dot files, with binary files as base64", async () => {
    const directory = mkdtempSync(join(tmpdir(), "artifacts-sdk-"));
    try {
      mkdirSync(join(directory, "assets"));
      mkdirSync(join(directory, ".git"));
      writeFileSync(join(directory, "index.html"), "<p>hi</p>");
      writeFileSync(join(directory, "assets", "app.js"), "1");
      writeFileSync(join(directory, "logo.png"), new Uint8Array([137, 80, 78, 71]));
      writeFileSync(join(directory, ".DS_Store"), "x");
      writeFileSync(join(directory, ".git", "HEAD"), "x");
      const files = await filesFromDirectory(directory);
      expect(files).toEqual([
        { path: "assets/app.js", content: "1" },
        { path: "index.html", content: "<p>hi</p>" },
        { path: "logo.png", content: "iVBORw==", encoding: "base64" }
      ]);
      expect(fileBytes({ path: "logo.png", content_type: "image/png", bytes: 4, encoding: "base64", content: "iVBORw==" })).toEqual(new Uint8Array([137, 80, 78, 71]));
      expect(await filesFromDirectory(directory, { files: 2, bytes: 1000 }).catch((caught) => caught)).toBeInstanceOf(TooLargeError);
      expect(await filesFromPath(join(directory, "index.html"))).toEqual([{ path: "index.html", content: "<p>hi</p>" }]);
      expect(await filesFromPath(join(directory, "logo.png")).catch((caught) => caught)).toBeInstanceOf(BadRequestError);
      expect(await filesFromDirectory(join(directory, "assets")).catch((caught) => caught)).toBeInstanceOf(BadRequestError);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("OAuth", () => {
  const rpc = (structuredContent: unknown) => ({ body: { jsonrpc: "2.0", id: 1, result: { content: [], structuredContent } } });
  const tokens = (access: string, refresh: string, expires = 3600) => ({ body: { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: expires, scope: "read write" } });
  const refused = { status: 401, body: { error: { message: "This access token is unknown, expired or revoked" } } };

  test("renews a refused token once, keeps the new refresh token, and calls again", async () => {
    const saved: string[] = [];
    const oauth = { clientId: "https://client.example/meta", refreshToken: "ort_1", onTokens: (t: { refresh_token: string }) => void saved.push(t.refresh_token) };
    const { client, sent } = fake([refused, tokens("oat_2", "ort_2"), rpc({ name: "Ana" })], { apiKey: undefined, accessToken: "oat_1", oauth });
    expect((await client.whoami()).name).toBe("Ana");
    expect(sent.map((each) => each.url)).toEqual(["https://artifacts.example.com/mcp", "https://artifacts.example.com/oauth/token", "https://artifacts.example.com/mcp"]);
    expect(Object.fromEntries(new URLSearchParams(String(sent[1].init.body)))).toEqual({
      grant_type: "refresh_token",
      refresh_token: "ort_1",
      client_id: "https://client.example/meta"
    });
    expect((sent[2].init.headers as Record<string, string>).authorization).toBe("Bearer oat_2");
    expect(saved).toEqual(["ort_2"]);
  });

  test("renews before calling when there is no token yet or it has run out, once for calls made together", async () => {
    const { client, sent } = fake([tokens("oat_1", "ort_2", 0), rpc({ name: "A" }), tokens("oat_2", "ort_3"), rpc({ name: "B" }), rpc({ name: "C" })], {
      apiKey: undefined,
      oauth: { clientId: "c", refreshToken: "ort_1" }
    });
    expect(client.transport).toBe("mcp");
    expect((await client.whoami()).name).toBe("A");
    expect(sent.map((each) => new URL(each.url).pathname)).toEqual(["/oauth/token", "/mcp"]);
    sent.length = 0;
    await Promise.all([client.whoami(), client.whoami()]);
    expect(sent.filter((each) => each.url.endsWith("/oauth/token"))).toHaveLength(1);
    expect(new URLSearchParams(String(sent[0].init.body)).get("refresh_token")).toBe("ort_2");
  });

  test("stops at a refused refresh with the token endpoint's reason", async () => {
    const { client, sent } = fake([refused, { status: 400, body: { error: "invalid_grant", error_description: "This refresh token was already used" } }], {
      apiKey: undefined,
      accessToken: "oat_1",
      oauth: { clientId: "c", refreshToken: "ort_1" }
    });
    const error = await client.whoami().catch((caught) => caught);
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toContain("already used");
    expect(sent).toHaveLength(2);
  });
});

describe("review fixes", () => {
  const rpc = (structuredContent: unknown) => ({ body: { jsonrpc: "2.0", id: 1, result: { content: [], structuredContent } } });
  const tokens = (access: string, refresh: string) => ({ body: { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600, scope: "read write" } });

  test("one caller's abort leaves a shared renewal to the others", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const sent: string[] = [];
    const fetch = (async (url: string | URL, init: RequestInit = {}) => {
      sent.push(String(url));
      if (String(url).endsWith("/oauth/token")) {
        await gate;
        if (init.signal?.aborted) throw init.signal.reason;
        return new Response(JSON.stringify(tokens("oat_2", "ort_2").body));
      }
      return new Response(JSON.stringify(rpc({ name: "Ana" }).body));
    }) as typeof globalThis.fetch;
    const client = new ArtifactsClient({ baseURL: "https://artifacts.example.com", oauth: { clientId: "c", refreshToken: "ort_1" }, fetch });
    const controller = new AbortController();
    const first = client.whoami({ signal: controller.signal });
    const second = client.whoami();
    controller.abort(new Error("gave up"));
    release();
    expect(await first.catch((caught) => caught.message)).toBe("gave up");
    expect((await second).name).toBe("Ana");
    expect(sent.filter((url) => url.endsWith("/oauth/token"))).toHaveLength(1);
  });

  test("calls refused together renew the token once, and each calls again with the new one", async () => {
    let refreshes = 0;
    const fetch = (async (url: string | URL, init: RequestInit = {}) => {
      if (String(url).endsWith("/oauth/token")) {
        refreshes++;
        return new Response(JSON.stringify(tokens("oat_2", `ort_${refreshes + 1}`).body));
      }
      const fresh = (init.headers as Record<string, string>).authorization === "Bearer oat_2";
      return fresh ? new Response(JSON.stringify(rpc({ name: "Ana" }).body)) : new Response(JSON.stringify({ error: { message: "expired" } }), { status: 401 });
    }) as typeof globalThis.fetch;
    const client = new ArtifactsClient({ baseURL: "https://artifacts.example.com", accessToken: "oat_1", oauth: { clientId: "c", refreshToken: "ort_1" }, fetch });
    const replies = await Promise.all([client.whoami(), client.whoami(), client.whoami()]);
    expect(replies.map((reply) => reply.name)).toEqual(["Ana", "Ana", "Ana"]);
    expect(refreshes).toBe(1);
  });

  test("a token endpoint that is down is a server error, and a migration not applied is not retried", async () => {
    const down = fake([{ status: 503, body: { error: "temporarily_unavailable" } }], { apiKey: undefined, oauth: { clientId: "c", refreshToken: "ort_1" }, maxRetries: 0 });
    expect(await down.client.whoami().catch((caught) => caught)).toBeInstanceOf(ServerError);
    const waiting = fake([{ status: 503, body: { error: { message: "Favorites are not enabled yet", code: "not_enabled" } } }]);
    expect(await waiting.client.listVersions("art_1").catch((caught) => caught.code)).toBe("not_enabled");
    expect(waiting.sent).toHaveLength(1);
  });

  test("an MCP rate limit waits as long as its retry_after says", async () => {
    const limited = { body: { jsonrpc: "2.0", id: 1, result: { content: [], isError: true, structuredContent: { error: { status: 429, message: "slow", retry_after: 0 } } } } };
    const { client, sent } = fake([limited, rpc({ name: "Ana" })], { transport: "mcp", retryDelayMs: 60_000 });
    expect((await client.whoami()).name).toBe("Ana");
    expect(sent).toHaveLength(2);
  });

  test("refuses empty html and base64 padding the server would not read", async () => {
    const { client, sent } = fake([]);
    expect((await client.publishArtifact({ title: "T", html: "" }).catch((caught) => caught)).clientSide).toBe(true);
    const files = [{ path: "index.html", content: "x" }, { path: "a.bin", content: "QQ=", encoding: "base64" as const }];
    expect((await client.publishArtifact({ title: "T", files }).catch((caught) => caught)).clientSide).toBe(true);
    expect(sent).toHaveLength(0);
  });
});

test("text files retain their UTF-8 BOM", () => {
  const bytes = new Uint8Array([239, 187, 191, 97, 44, 98, 10]);
  const file = uploadFile("data.csv", bytes);
  expect(new TextEncoder().encode(file.content)).toEqual(bytes);
});
