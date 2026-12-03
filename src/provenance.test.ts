import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { createService, createSession, mintKey, recordSignIn } from "./identity";
import { APP, applyMigrationTo, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; cookie: string; key: string };

const HELPDESK_PROVENANCE = {
  agent: "helpdesk",
  channel: "web-chat",
  conversation_url: "https://helpdesk.example.com/c/conv_7Hq2",
  session_id: "conv_7Hq2",
  model: "claude-opus-5-5"
};
const STAFF_ONLY = [HELPDESK_PROVENANCE.conversation_url, HELPDESK_PROVENANCE.session_id, HELPDESK_PROVENANCE.model, "web-chat"];

async function person(email: string, organizationID: string | null): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, cookie, key: secret };
}

async function delegatedKey(): Promise<string> {
  const helpdesk = await createService(env.STORE, "helpdesk", NOW());
  return (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW())).secret;
}

async function callTool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}, path = "/mcp"): Promise<ToolResult> {
  const response = await send(
    new Request(`${APP}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(path === "/mcp" ? { authorization: `Bearer ${secret}` } : {}), ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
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

const pageText = async (id: string, cookie?: string) => (await send(new Request(`${APP}/a/${id}`, { headers: cookie ? { cookie } : {} }))).text();

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

describe("the provenance a publisher declares", () => {
  const INVALID: [string, unknown][] = [
    ["an unknown field", { agent: "helpdesk", prompt: "make me a page" }],
    ["a non-https conversation_url", { conversation_url: "http://helpdesk.example.com/c/1" }],
    ["a javascript: conversation_url", { conversation_url: "javascript:alert(1)" }],
    ["a non-https source_url", { source_url: "ftp://claude.ai/a/1" }],
    ["a URL that is not one", { source_url: "https//claude.ai" }],
    // Every field within its own limit; three-byte characters push the whole past 2 KB.
    [
      "over 2 KB in all",
      {
        agent: "a".repeat(40),
        channel: "c".repeat(40),
        conversation_url: `https://x.example/${"a".repeat(482)}`,
        source_url: `https://y.example/${"b".repeat(482)}`,
        session_id: "€".repeat(200),
        model: "€".repeat(100)
      }
    ],
    ["an agent that is not a slug", { agent: "Helpdesk" }],
    ["an agent over 40 characters", { agent: "a".repeat(41) }],
    ["a model over 100 characters", { model: "m".repeat(101) }],
    ["an empty value", { channel: "" }],
    ["a value that is not text", { session_id: 42 }],
    ["a control character", { session_id: "conv\n1" }],
    ["a list instead of an object", ["helpdesk"]],
    ["text instead of an object", "helpdesk"]
  ];

  for (const [name, provenance] of INVALID) {
    test(`refuses ${name} through REST with a 400 and through MCP, publishing nothing`, async () => {
      const ana = await person("ana@string.example", null);
      const viaREST = await rest(ana.key, "POST", "/api/v1/artifacts", { title: "x", html: "x", provenance });
      expect(viaREST.status).toBe(400);
      expect(((await viaREST.json()) as { error: { message: string } }).error.message).toContain("provenance");
      const viaMCP = await callTool(ana.key, "publish_artifact", { title: "x", html: "x", provenance });
      expect(viaMCP.isError).toBe(true);
      expect(viaMCP.content[0].text).toContain("provenance");
      expect(await env.STORE.first<{ n: number }>("SELECT COUNT(*) AS n FROM versions")).toEqual({ n: 0 });
    });
  }

  test("is stored as given, with the surface the service saw", async () => {
    const ana = await person("ana@string.example", null);
    const viaMCP = await callTool(ana.key, "publish_artifact", { title: "One", html: "x", provenance: HELPDESK_PROVENANCE });
    const viaREST = await rest(ana.key, "POST", "/api/v1/artifacts", { title: "Two", html: "x", provenance: { agent: "claude-code" } });
    const viaPathKey = await callTool("", "publish_artifact", { title: "Three", html: "x" }, {}, `/${ana.key}/mcp`);
    const rows = await env.STORE.query<{ artifact_id: string; surface: string; provenance: string | null }>("SELECT artifact_id, surface, provenance FROM versions");
    const byID = Object.fromEntries(rows.map((row) => [row.artifact_id, row]));
    expect(byID[viaMCP.structuredContent.id]).toMatchObject({ surface: "mcp", provenance: JSON.stringify(HELPDESK_PROVENANCE) });
    expect(byID[((await viaREST.json()) as { id: string }).id]).toMatchObject({ surface: "rest", provenance: '{"agent":"claude-code"}' });
    expect(byID[viaPathKey.structuredContent.id]).toMatchObject({ surface: "mcp", provenance: null });
  });

  test("lands in the event log with the surface, and a browser change records the browser", async () => {
    const ana = await person("ana@string.example", null);
    const created = await callTool(ana.key, "publish_artifact", { title: "Logged", html: "x", provenance: HELPDESK_PROVENANCE });
    const settings = await send(
      new Request(`${APP}/a/${created.structuredContent.id}/settings`, { method: "POST", headers: { cookie: ana.cookie, origin: APP }, body: new URLSearchParams({ visibility: "org" }) })
    );
    expect(settings.status).toBe(303);
    const events = await env.STORE.query<{ action: string; detail: string }>("SELECT action, detail FROM events ORDER BY id");
    expect(events.map((event) => [event.action, JSON.parse(event.detail).surface])).toEqual([
      ["artifact.create", "mcp"],
      ["artifact.settings", "browser"]
    ]);
    expect(JSON.parse(events[0].detail).provenance).toEqual(HELPDESK_PROVENANCE);
    const admin = await (await send(new Request(`${APP}/admin/audit`, { headers: { cookie: ana.cookie } }))).text();
    expect(admin).toContain(HELPDESK_PROVENANCE.session_id);
  });
});

describe("who sees how a page was made", () => {
  let ana: Person;
  let dee: Person;
  let staffPage: string;
  let customerPage: string;
  let delegated: string;

  beforeEach(async () => {
    ana = await person("ana@string.example", null);
    await person("cara@example.com", "team");
    dee = await person("dee@example.com", "team");
    staffPage = (await callTool(ana.key, "publish_artifact", { title: "Staff page", html: "x", visibility: "public", provenance: HELPDESK_PROVENANCE })).structuredContent.id;
    delegated = await delegatedKey();
    customerPage = (
      await callTool(delegated, "publish_artifact", { title: "Cara's page", html: "x", visibility: "org", provenance: HELPDESK_PROVENANCE }, { "x-act-as": "cara@example.com" })
    ).structuredContent.id;
  });

  test("staff get the whole record in read_artifact and list_versions, through MCP and REST", async () => {
    const read = await callTool(ana.key, "read_artifact", { artifact_id: staffPage });
    expect(read.structuredContent.version).toMatchObject({ surface: "mcp", made_by: { agent: "helpdesk", label: "helpdesk" }, provenance: HELPDESK_PROVENANCE });
    const versions = await callTool(ana.key, "list_versions", { artifact_id: staffPage });
    expect(versions.structuredContent.versions[0].provenance).toEqual(HELPDESK_PROVENANCE);
    const viaREST = (await (await rest(ana.key, "GET", `/api/v1/artifacts/${staffPage}/versions`)).json()) as { versions: { provenance: unknown }[] };
    expect(viaREST.versions[0].provenance).toEqual(HELPDESK_PROVENANCE);
  });

  test("a customer gets who made it, through what and with which model, and none of the rest", async () => {
    const asDee = { "x-act-as": "dee@example.com" };
    const read = await callTool(delegated, "read_artifact", { artifact_id: customerPage }, asDee);
    expect(read.structuredContent.made_by).toEqual({ agent: "helpdesk", label: "helpdesk" });
    expect(read.structuredContent.version.surface).toBe("mcp");
    expect(read.structuredContent.version.made_by).toEqual({ agent: "helpdesk", label: "helpdesk" });
    expect("provenance" in read.structuredContent.version).toBe(false);
    expect(read.structuredContent.provenance).toMatchObject({ agent: "helpdesk", model: HELPDESK_PROVENANCE.model });
    const versions = await callTool(delegated, "list_versions", { artifact_id: customerPage }, asDee);
    const listed = await callTool(delegated, "list_artifacts", {}, asDee);
    for (const text of STAFF_ONLY) {
      if (text !== HELPDESK_PROVENANCE.model) {
        expect(JSON.stringify(read.structuredContent)).not.toContain(text);
        expect(read.content[0].text).not.toContain(text);
      }
      expect(JSON.stringify(versions.structuredContent)).not.toContain(text);
      expect(JSON.stringify(listed.structuredContent)).not.toContain(text);
    }
  });

  test("on the viewer page staff see How it was made; a customer and a signed-out visitor see only Made by", async () => {
    const staffView = await pageText(staffPage, ana.cookie);
    expect(staffView).toContain("How it was made");
    expect(staffView).toContain(`href="${HELPDESK_PROVENANCE.conversation_url}"`);
    expect(staffView).toContain(`session ${HELPDESK_PROVENANCE.session_id}`);
    expect(staffView).toContain(`model ${HELPDESK_PROVENANCE.model}`);

    for (const view of [await pageText(customerPage, dee.cookie), await pageText(staffPage)]) {
      expect(view).toContain("Made by helpdesk through MCP");
      expect(view).not.toContain("How it was made");
      for (const text of STAFF_ONLY) expect(view).not.toContain(text);
    }
  });
});

describe("made_by on every summary", () => {
  const LABELS: [string, string][] = [
    ["claude-code", "Claude Code"],
    ["gate-inbox", "Gate Inbox"],
    ["gate-inbox-claude", "Gate Inbox"],
    ["gate-inbox-opencode", "Gate Inbox"],
    ["codex", "Codex"],
    ["claude-import", "Imported from Claude"],
    ["my-own-bot", "my-own-bot"],
    ["constructor", "constructor"]
  ];

  test("labels each agent the contract names, and any other by its own name", async () => {
    const ana = await person("ana@string.example", null);
    for (const [agent, label] of LABELS) {
      const published = await callTool(ana.key, "publish_artifact", { title: agent, html: "x", provenance: { agent } });
      expect(published.structuredContent.made_by).toEqual({ agent, label });
    }
  });

  test("follows the current version in list items, publish, settings and read, over REST and MCP", async () => {
    const ana = await person("ana@string.example", null);
    const created = await rest(ana.key, "POST", "/api/v1/artifacts", { title: "Mine", html: "x", provenance: { agent: "helpdesk" } });
    const { id, made_by } = (await created.json()) as { id: string; made_by: unknown };
    expect(made_by).toEqual({ agent: "helpdesk", label: "helpdesk" });
    const listedREST = (await (await rest(ana.key, "GET", "/api/v1/artifacts")).json()) as { artifacts: { made_by: unknown }[] };
    expect(listedREST.artifacts[0].made_by).toEqual({ agent: "helpdesk", label: "helpdesk" });
    const listedMCP = await callTool(ana.key, "list_artifacts", {});
    expect(listedMCP.structuredContent.artifacts[0].made_by).toEqual({ agent: "helpdesk", label: "helpdesk" });
    const patched = (await (await rest(ana.key, "PATCH", `/api/v1/artifacts/${id}`, { title: "Renamed" })).json()) as { made_by: unknown };
    expect(patched.made_by).toEqual({ agent: "helpdesk", label: "helpdesk" });

    const next = await callTool(ana.key, "publish_artifact", { artifact_id: id, html: "v2" });
    expect(next.structuredContent.made_by).toBeNull();
    expect((await callTool(ana.key, "read_artifact", { artifact_id: id })).structuredContent.made_by).toBeNull();
    const old = await callTool(ana.key, "read_artifact", { artifact_id: id, version: 1 });
    expect(old.structuredContent.version.made_by).toEqual({ agent: "helpdesk", label: "helpdesk" });
  });
});

describe("a database a person has not migrated to 0004 yet", () => {
  test("still publishes and reads, and once migrated keeps old versions empty and records new ones", async () => {
    env = buildEnv({}, "0004");
    const ana = await person("ana@string.example", null);
    const before = await callTool(ana.key, "publish_artifact", { title: "Before", html: "x", provenance: HELPDESK_PROVENANCE });
    expect(before.isError).toBeUndefined();
    expect(before.structuredContent.made_by).toBeNull();
    const listed = await callTool(ana.key, "list_artifacts", {});
    expect(listed.structuredContent.artifacts[0]).toMatchObject({ title: "Before", made_by: null });
    const read = await callTool(ana.key, "read_artifact", { artifact_id: before.structuredContent.id });
    expect(read.structuredContent.version).toMatchObject({ surface: null, made_by: null, provenance: null });
    expect(await pageText(before.structuredContent.id, ana.cookie)).toContain("nothing recorded");

    await applyMigrationTo(env.STORE, "0004_provenance.sql");
    const after = await callTool(ana.key, "publish_artifact", { artifact_id: before.structuredContent.id, html: "y", provenance: HELPDESK_PROVENANCE });
    expect(after.structuredContent.made_by).toEqual({ agent: "helpdesk", label: "helpdesk" });
    const versions = await callTool(ana.key, "list_versions", { artifact_id: before.structuredContent.id });
    expect(versions.structuredContent.versions.map((version: { surface: string | null; provenance: unknown }) => [version.surface, version.provenance])).toEqual([
      ["mcp", HELPDESK_PROVENANCE],
      [null, null]
    ]);
  });
});
