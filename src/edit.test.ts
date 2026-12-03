import { beforeEach, describe, expect, test } from "bun:test";

import { base64Encode } from "./crypto_helpers";
import { mintKey, recordSignIn } from "./identity";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };

async function keyFor(email: string, scope: "read" | "write" = "write", organizationID: string | null = "team"): Promise<string> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  return (await mintKey(env.STORE, { principalID: user.id, name: "test", scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW())).secret;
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
  expect(result.isError).toBe(true);
  return result.content[0].text;
}

const PIXEL = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3]);

async function read(secret: string, id: string, path: string, version?: number): Promise<string | null> {
  return (await tool(secret, "read_artifact", { artifact_id: id, path, ...(version ? { version } : {}) })).file.content;
}

describe("edit_artifact", () => {
  let ana: string;
  let id: string;

  beforeEach(async () => {
    ana = await keyFor("ana@string.example");
    id = (
      await tool(ana, "publish_artifact", {
        title: "Site",
        files: [
          { path: "index.html", content: "<h1>Hello</h1><p>one two one</p>" },
          { path: "style.css", content: "h1 { color: red; }" },
          { path: "old.js", content: "console.log('old');" },
          { path: "logo.png", content: base64Encode(PIXEL), encoding: "base64" }
        ]
      })
    ).id;
  });

  test("writes, replaces and removes files, carries the rest over, and leaves the last version as it was", async () => {
    const edited = await tool(ana, "edit_artifact", {
      artifact_id: id,
      expected_version: 1,
      files: [
        { path: "style.css", content: "h1 { color: blue; }" },
        { path: "app.js", content: "console.log('new');" }
      ],
      replace: [{ path: "index.html", find: "<h1>Hello</h1>", replace_with: "<h1>Hi</h1>" }],
      remove: ["old.js"]
    });
    expect(edited).toMatchObject({ id, version: 2, warnings: [] });
    expect(await read(ana, id, "index.html")).toBe("<h1>Hi</h1><p>one two one</p>");
    expect(await read(ana, id, "style.css")).toBe("h1 { color: blue; }");
    expect(await read(ana, id, "app.js")).toBe("console.log('new');");
    const logo = (await tool(ana, "read_artifact", { artifact_id: id, path: "logo.png" })).file;
    expect(logo).toMatchObject({ encoding: "base64", content: base64Encode(PIXEL) });
    expect((await tool(ana, "read_artifact", { artifact_id: id })).files.map((file: { path: string }) => file.path)).toEqual(["index.html", "style.css", "logo.png", "app.js"]);
    expect(await refusal(ana, "read_artifact", { artifact_id: id, path: "old.js" })).toStartWith('No file "old.js" in version 2');

    expect(await read(ana, id, "index.html", 1)).toBe("<h1>Hello</h1><p>one two one</p>");
    expect(await read(ana, id, "old.js", 1)).toBe("console.log('old');");
    const prefixes = await env.STORE.query<{ blob_prefix: string }>("SELECT blob_prefix FROM versions WHERE artifact_id = ? ORDER BY version", [id]);
    expect(new Set(prefixes.map((row) => row.blob_prefix)).size).toBe(2);
    const [latest] = (await tool(ana, "list_versions", { artifact_id: id })).versions;
    expect(latest.message).toBe("Edited style.css, app.js, index.html; removed old.js");
  });

  test("replaces the one match, or the occurrence asked for, and refuses a missing or ambiguous one with nothing published", async () => {
    expect(await refusal(ana, "edit_artifact", { artifact_id: id, expected_version: 1, replace: [{ path: "index.html", find: "three", replace_with: "3" }] })).toBe(
      '"three" is not in index.html; read it again before editing'
    );
    expect(await refusal(ana, "edit_artifact", { artifact_id: id, expected_version: 1, replace: [{ path: "index.html", find: "one", replace_with: "1" }] })).toBe(
      '"one" appears more than once in index.html; pass occurrence or more of the text around it'
    );
    expect(
      await refusal(ana, "edit_artifact", { artifact_id: id, expected_version: 1, replace: [{ path: "index.html", find: "one", replace_with: "1", occurrence: 3 }] })
    ).toBe('"one" appears 2 times in index.html, not 3');
    expect((await tool(ana, "read_artifact", { artifact_id: id })).version.version).toBe(1);

    await tool(ana, "edit_artifact", {
      artifact_id: id,
      expected_version: 1,
      replace: [
        { path: "index.html", find: "one", replace_with: "1", occurrence: 2 },
        { path: "index.html", find: "two ", replace_with: "" }
      ],
      message: "Numbers"
    });
    expect(await read(ana, id, "index.html")).toBe("<h1>Hello</h1><p>one 1</p>");
    expect((await tool(ana, "list_versions", { artifact_id: id })).versions[0].message).toBe("Numbers");

    // Overlapping matches count too: "abab" is in "ababab" twice.
    await tool(ana, "edit_artifact", { artifact_id: id, expected_version: 2, files: [{ path: "runs.txt", content: "ababab" }] });
    expect(await refusal(ana, "edit_artifact", { artifact_id: id, expected_version: 3, replace: [{ path: "runs.txt", find: "abab", replace_with: "X" }] })).toBe(
      '"abab" appears more than once in runs.txt; pass occurrence or more of the text around it'
    );
    await tool(ana, "edit_artifact", { artifact_id: id, expected_version: 3, replace: [{ path: "runs.txt", find: "abab", replace_with: "X", occurrence: 2 }] });
    expect(await read(ana, id, "runs.txt")).toBe("abX");
  });

  test("handles large overlapping matches and a late occurrence without quadratic scanning", async () => {
    const size = 1_000_000;
    const find = "a".repeat(size / 2);
    await tool(ana, "edit_artifact", { artifact_id: id, expected_version: 1, files: [{ path: "runs.txt", content: "a".repeat(size) }] });
    expect(await refusal(ana, "edit_artifact", {
      artifact_id: id, expected_version: 2, replace: [{ path: "runs.txt", find, replace_with: "X" }]
    })).toContain("appears more than once");
    await tool(ana, "edit_artifact", {
      artifact_id: id, expected_version: 2, replace: [{ path: "runs.txt", find, replace_with: "X", occurrence: size / 2 + 1 }]
    });
    expect(await read(ana, id, "runs.txt")).toBe(`${find}X`);
  });

  test("reports a file missing from storage as the server's fault, not as text that is not UTF-8", async () => {
    const version = await env.STORE.first<{ blob_prefix: string }>("SELECT blob_prefix FROM versions WHERE artifact_id = ? AND version = 1", [id]);
    await env.FILES.delete([`${version?.blob_prefix}/index.html`]);
    const response = await send(
      new Request(`${APP}/api/v1/artifacts/${id}/edit`, {
        method: "POST",
        headers: { authorization: `Bearer ${ana}`, "content-type": "application/json" },
        body: JSON.stringify({ expected_version: 1, replace: [{ path: "index.html", find: "one", replace_with: "1", occurrence: 1 }] })
      })
    );
    expect(response.status).toBe(500);
  });

  test("refuses an edit that names a stale version, nothing, one file twice, a binary file or index.html's removal", async () => {
    await tool(ana, "edit_artifact", { artifact_id: id, expected_version: 1, remove: ["old.js"] });
    const edit = (args: Record<string, unknown>) => refusal(ana, "edit_artifact", { artifact_id: id, expected_version: 2, ...args });
    expect(await refusal(ana, "edit_artifact", { artifact_id: id, expected_version: 1, remove: ["style.css"] })).toBe(
      "The artifact is at version 2, not 1; read it again before editing"
    );
    const stale = await callTool(ana, "edit_artifact", { artifact_id: id, expected_version: 1, remove: ["style.css"] });
    expect(stale.structuredContent).toMatchObject({ error: { status: 409, code: "version_conflict", current_version: 2 } });
    expect(await refusal(ana, "edit_artifact", { artifact_id: id, remove: ["style.css"] })).toBe("expected_version is required");
    expect(await edit({})).toBe("Send files, replace or remove: an edit that changes nothing publishes nothing");
    expect(await edit({ files: [{ path: "style.css", content: "x" }], remove: ["style.css"] })).toBe('"style.css" is in both files and remove; name each file in one of them');
    expect(await edit({ files: [{ path: "a.css", content: "x" }, { path: "a.css", content: "y" }] })).toBe('"a.css" appears twice in files');
    expect(await edit({ remove: ["old.js"] })).toStartWith('No file "old.js" in version 2; files: ');
    expect(await edit({ replace: [{ path: "logo.png", find: "PNG", replace_with: "JPG" }] })).toBe('"logo.png" is not a text file; send it whole in files');
    expect(await edit({ replace: [{ path: "index.html", find: "", replace_with: "x" }] })).toBe("find is required");
    expect(await edit({ replace: Array.from({ length: 101 }, () => ({ path: "index.html", find: "one", replace_with: "1" })) })).toBe(
      "Send at most 100 replacements an edit; send a file whole in files to change more of it"
    );
    expect(await edit({ replace: [{ path: "index.html", find: "a" }] })).toBe("replace[0].replace_with must be a string");
    expect(await edit({ remove: "style.css" })).toBe("remove must be a list");
    expect(await edit({ remove: ["index.html"] })).toBe("Every artifact needs an index.html; it is the page people open");
    expect(await edit({ files: [{ path: "../escape.html", content: "x" }] })).toStartWith('Bad file path "../escape.html"');
    expect(await edit({ files: [{ path: "a.bin", content: "AAAAA", encoding: "base64" }] })).toBe('"a.bin" is not valid base64');
    expect((await tool(ana, "read_artifact", { artifact_id: id })).version.version).toBe(2);
  });

  test("keeps a text file's BOM and refuses to rewrite one that is not UTF-8", async () => {
    const bytes = (...values: number[]) => base64Encode(new Uint8Array(values));
    const text = (await tool(ana, "publish_artifact", {
      title: "Text",
      files: [
        { path: "index.html", content: "<p>x</p>" },
        { path: "bom.txt", content: bytes(0xef, 0xbb, 0xbf, 0x61, 0x62), encoding: "base64" },
        { path: "latin.txt", content: bytes(0x63, 0x61, 0x66, 0xe9), encoding: "base64" }
      ]
    })).id;
    await tool(ana, "edit_artifact", { artifact_id: text, expected_version: 1, replace: [{ path: "bom.txt", find: "b", replace_with: "c" }] });
    // read_artifact decodes text without its BOM; the five bytes are the BOM and "ac".
    expect((await tool(ana, "read_artifact", { artifact_id: text, path: "bom.txt" })).file).toMatchObject({ content: "ac", bytes: 5 });
    expect(await refusal(ana, "edit_artifact", { artifact_id: text, expected_version: 2, replace: [{ path: "latin.txt", find: "caf", replace_with: "kaf" }] })).toBe(
      '"latin.txt" is not UTF-8 text; send it whole in files'
    );
  });

  test("needs the editor role and a key that can write, and refuses what the caller cannot see as missing", async () => {
    const reader = await keyFor("ana.reader@string.example", "read");
    const ben = await keyFor("ben@string.example");
    const args = { artifact_id: id, expected_version: 1, remove: ["old.js"] };
    expect(await refusal(ben, "edit_artifact", args)).toBe("No such artifact, or you cannot see it");
    await tool(ana, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: "ben@string.example" }, role: "viewer" });
    expect(await refusal(ben, "edit_artifact", args)).toBe("Editing this artifact needs the editor role, and you have viewer");
    await tool(ana, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: "ana.reader@string.example" }, role: "editor" });
    expect(await refusal(reader, "edit_artifact", args)).toBe(`This API key is read-only, so it may not call edit_artifact; ask its owner for one that can write, at ${APP}/agents`);
    await tool(ana, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: "ben@string.example" }, role: "editor" });
    expect((await tool(ben, "edit_artifact", args)).version).toBe(2);
    const denied = await env.STORE.query<{ action: string }>("SELECT action FROM events WHERE action LIKE '%.denied' ORDER BY id");
    // A read-only key is refused before the tool runs, as a call it may not make.
    expect(denied.map((event) => event.action)).toEqual(["artifact.edit.denied", "artifact.edit.denied", "tool.call.denied"]);
  });

  test("is scanned like any publish: a public artifact refuses a secret an edit would add", async () => {
    await tool(ana, "update_artifact_settings", { artifact_id: id, visibility: "public" });
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    expect(await refusal(ana, "edit_artifact", { artifact_id: id, expected_version: 1, replace: [{ path: "index.html", find: "Hello", replace_with: secret }] })).toStartWith(
      "This looks like it holds secrets, so it cannot be public"
    );
  });

  test("REST maps POST /api/v1/artifacts/:id/edit onto it", async () => {
    const response = await send(
      new Request(`${APP}/api/v1/artifacts/${id}/edit`, {
        method: "POST",
        headers: { authorization: `Bearer ${ana}`, "content-type": "application/json" },
        body: JSON.stringify({ expected_version: 1, replace: [{ path: "style.css", find: "red", replace_with: "green" }] })
      })
    );
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ id, version: 2 });
    expect(await read(ana, id, "style.css")).toBe("h1 { color: green; }");
  });
});
