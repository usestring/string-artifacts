import { beforeEach, describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";

import { base64Encode } from "./crypto_helpers";
import { mintKey, recordSignIn } from "./identity";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";
import { unzipFiles } from "./zip";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
/** One entry to write; `declared` overrides the uncompressed size the directory records. */
type Member = { name: string; data?: string | Uint8Array; declared?: number };

/** A zip as desktop tools write one: deflated entries, a local header each, then the central directory. */
function zipOf(members: Member[]): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  for (const member of members) {
    const name = encoder.encode(member.name);
    const data = typeof member.data === "string" ? encoder.encode(member.data) : (member.data ?? new Uint8Array());
    const packed = deflateRawSync(data);
    const crc = Bun.hash.crc32(data);
    const size = member.declared ?? data.length;
    const local = new Uint8Array(30 + name.length + packed.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(8, 8, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, packed.length, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    local.set(packed, 30 + name.length);
    const entry = new Uint8Array(46 + name.length);
    const ev = new DataView(entry.buffer);
    ev.setUint32(0, 0x02014b50, true);
    ev.setUint16(10, 8, true);
    ev.setUint32(16, crc, true);
    ev.setUint32(20, packed.length, true);
    ev.setUint32(24, size, true);
    ev.setUint16(28, name.length, true);
    ev.setUint32(42, offset, true);
    entry.set(name, 46);
    locals.push(local);
    directory.push(entry);
    offset += local.length;
  }
  const directorySize = directory.reduce((sum, entry) => sum + entry.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, members.length, true);
  endView.setUint16(10, members.length, true);
  endView.setUint32(12, directorySize, true);
  endView.setUint32(16, offset, true);
  const parts = [...locals, ...directory, end];
  const archive = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    archive.set(part, at);
    at += part.length;
  }
  return archive;
}

async function keyFor(email: string): Promise<string> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], "team", NOW());
  return (await mintKey(env.STORE, { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW())).secret;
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

const LIMITS = { files: 500, bytes: 25 * 1024 * 1024 };

describe("publishing a zip", () => {
  test("publishes a zipped folder as the folder's files, without what macOS adds", async () => {
    const ana = await keyFor("ana@string.example");
    const zip = zipOf([
      { name: "site/" },
      { name: "site/index.html", data: '<link rel="stylesheet" href="css/app.css"><h1>Q3</h1>' },
      { name: "site/css/app.css", data: "h1 { color: teal }" },
      { name: "site/.DS_Store", data: "junk" },
      { name: "__MACOSX/site/._index.html", data: "junk" }
    ]);
    const published = await tool(ana, "publish_artifact", { title: "Q3", zip: base64Encode(zip) });
    const read = await tool(ana, "read_artifact", { artifact_id: published.id });
    expect(read.files.map((file: { path: string }) => file.path).sort()).toEqual(["css/app.css", "index.html"]);
    expect((await tool(ana, "read_artifact", { artifact_id: published.id, path: "css/app.css" })).file.content).toBe("h1 { color: teal }");
  });

  test("refuses an entry whose path climbs out of the folder", async () => {
    const zip = zipOf([{ name: "index.html", data: "<p>hi</p>" }, { name: "../../etc/cron.d/evil", data: "x" }]);
    await expect(unzipFiles(zip, LIMITS)).rejects.toThrow('"../../etc/cron.d/evil" points outside');
  });

  test("stops inflating an entry that unpacks past the size it declares", async () => {
    const zip = zipOf([{ name: "index.html", data: new Uint8Array(64 * 1024), declared: 16 }]);
    await expect(unzipFiles(zip, LIMITS)).rejects.toMatchObject({ status: 400, message: expect.stringContaining("more than its declared 16 bytes") });
  });

  test("refuses an archive whose declared sizes exceed the version limit before inflating any of it", async () => {
    const zip = zipOf([{ name: "index.html", data: "<p>hi</p>", declared: 2048 }]);
    await expect(unzipFiles(zip, { files: 500, bytes: 1024 })).rejects.toMatchObject({ status: 413 });
  });
});
