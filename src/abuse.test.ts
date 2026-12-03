import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig, type Env, TEAM } from "./config";
import { createService, createSession, mintKey, recordSignIn } from "./identity";
import { APP, applyMigrationTo, blobKeys, buildEnv, CONTENT, FakeContext } from "./testing/fakes";
import { runJobs } from "./jobs";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; cookie: string; key: string };

const AWS_KEY = ["AK", "IA", "IOSFODNN7EXAMPLE"].join("");
const LEAKY = `<p>deploy with ${AWS_KEY}</p>`;

function useEnv(overrides: Partial<Env> = {}, migrationsBefore?: string) {
  env = buildEnv(overrides, migrationsBefore);
}

beforeEach(() => {
  useEnv();
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null = TEAM.id): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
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

async function publish(secret: string, args: Record<string, unknown>) {
  const result = await callTool(secret, "publish_artifact", args);
  if (result.isError) throw new Error(result.content[0].text);
  return result.structuredContent as { id: string; warnings: unknown[] };
}

const page = (path: string, cookie?: string, host = APP) => send(new Request(`${host}${path}`, { headers: cookie ? { cookie } : {} }));

const post = (path: string, fields: Record<string, string>, cookie?: string) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { origin: APP, ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(fields) }));

async function frameURL(id: string, cookie?: string): Promise<string> {
  const match = (await (await page(`/a/${id}`, cookie)).text()).match(/<iframe class="frame" src="([^"]+)"/);
  if (!match) throw new Error("viewer page has no iframe");
  return match[1].replace(/&amp;/g, "&");
}

const events = (action: string) =>
  env.STORE.query<{ artifact_id: string | null; detail: string }>("SELECT artifact_id, detail FROM events WHERE action = ? ORDER BY id", [action]);

describe("secret scan", () => {
  test("refuses a public publish that holds a secret, naming it, and stores nothing", async () => {
    const ana = await person("ana@string.example");
    const refused = await callTool(ana.key, "publish_artifact", { title: "Leak", html: LEAKY, visibility: "public" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("index.html line 1: aws_access_key_id (AKIA…)");
    expect(refused.content[0].text).not.toContain(AWS_KEY);
    expect(await env.STORE.first<{ n: number }>("SELECT COUNT(*) AS n FROM artifacts")).toEqual({ n: 0 });
    expect(await blobKeys(env.FILES)).toHaveLength(0);
  });

  test("publishes a private or org one with warnings and an event", async () => {
    const ana = await person("ana@string.example");
    for (const visibility of ["private", "org"]) {
      const published = await publish(ana.key, { title: "Notes", visibility, files: [{ path: "index.html", content: "ok" }, { path: ".env", content: `KEY=${AWS_KEY}` }] });
      expect(published.warnings).toEqual([{ path: ".env", line: 1, kind: "aws_access_key_id", masked: "AKIA…" }]);
    }
    const warned = await events("artifact.secret_warning");
    expect(warned).toHaveLength(2);
    expect(JSON.parse(warned[0].detail)).toMatchObject({ version: 1, findings: [{ path: ".env", kind: "aws_access_key_id" }] });
    expect((await publish(ana.key, { title: "Clean", html: "<p>fine</p>" })).warnings).toEqual([]);
  });

  test("refuses a new version of a public artifact, and turning one with a secret public", async () => {
    const ana = await person("ana@string.example");
    const open = await publish(ana.key, { title: "Open", html: "fine", visibility: "public" });
    const next = await callTool(ana.key, "publish_artifact", { artifact_id: open.id, html: LEAKY });
    expect(next.isError).toBe(true);
    const quiet = await publish(ana.key, { title: "Quiet", html: LEAKY });
    const settings = await callTool(ana.key, "update_artifact_settings", { artifact_id: quiet.id, visibility: "public" });
    expect(settings.isError).toBe(true);
    expect(settings.content[0].text).toContain("aws_access_key_id");
    const rest = await send(
      new Request(`${APP}/api/v1/artifacts/${quiet.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${ana.key}`, "content-type": "application/json" },
        body: JSON.stringify({ visibility: "public" })
      })
    );
    expect(rest.status).toBe(400);
    const form = await post(`/a/${quiet.id}/settings`, { visibility: "public" }, ana.cookie);
    expect(form.status).toBe(400);
    expect((await callTool(ana.key, "update_artifact_settings", { artifact_id: quiet.id, visibility: "org" })).isError).toBeUndefined();
    expect((await callTool(ana.key, "update_artifact_settings", { artifact_id: open.id, visibility: "public" })).isError).toBeUndefined();
  });

  test("a secret in any earlier version keeps the artifact from going public", async () => {
    const ana = await person("ana@string.example");
    const { id } = await publish(ana.key, { title: "History", html: LEAKY });
    await publish(ana.key, { artifact_id: id, html: "<p>clean now</p>" });
    const settings = await callTool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "public" });
    expect(settings.content[0].text).toContain("Version 1 looks like it holds secrets");
    const republished = await callTool(ana.key, "publish_artifact", { artifact_id: id, html: "<p>clean</p>", visibility: "public" });
    expect(republished.content[0].text).toContain("Version 1 looks like it holds secrets");
    expect((await callTool(ana.key, "read_artifact", { artifact_id: id })).structuredContent.visibility).toBe("private");
  });

  test("going public reads only the scanned part of each file", async () => {
    const ana = await person("ana@string.example");
    const big = `${"x".repeat(2 * 1024 * 1024)}${AWS_KEY}`;
    const { id } = await publish(ana.key, {
      title: "Big",
      files: [
        { path: "index.html", content: "<p>fine</p>" },
        { path: "notes.txt", content: big },
        { path: "logo.png", content: Buffer.from(AWS_KEY).toString("base64"), encoding: "base64" }
      ]
    });
    expect((await callTool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "public" })).isError).toBeUndefined();
  });
});

describe("robots", () => {
  test("robots.txt disallows every crawler on both hosts but for the app host's llms.txt, and lets link-card fetchers read only pages, links and pictures there", async () => {
    const content = await page("/robots.txt", undefined, CONTENT);
    expect(content.status).toBe(200);
    expect(await content.text()).toBe("User-agent: *\nDisallow: /\n");
    const app = await (await page("/robots.txt", undefined, APP)).text();
    expect(app.endsWith("\n\nUser-agent: *\nAllow: /llms.txt\nDisallow: /\n")).toBe(true);
    expect(app.match(/^Allow: \/llms\.txt$/gm)).toHaveLength(1);
    expect(app).toContain("User-agent: Slackbot-LinkExpanding\n");
    expect(app).toContain("User-agent: LinkedInBot\n");
    expect(app).toContain("Allow: /a/\nAllow: /s/\nAllow: /oembed\nAllow: /thumbnails/\nDisallow: /\n");
    expect(app).not.toMatch(/Googlebot|bingbot/i);
  });

  test("noindex on every app page and every content response", async () => {
    const ana = await person("ana@string.example");
    const { id } = await publish(ana.key, { title: "Open", html: "fine", visibility: "public" });
    const viewer = await page(`/a/${id}`);
    expect(viewer.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await viewer.text()).toContain('<meta name="robots" content="noindex,nofollow">');
    expect((await page("/", ana.cookie)).headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const content = await send(new Request(await frameURL(id)));
    expect(content.status).toBe(200);
    expect(content.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const missing = await page("/t/nope/index.html", undefined, CONTENT);
    expect(missing.status).toBe(404);
    expect(missing.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });
});

describe("rate limits", () => {
  test("per key, separately for writes and reads, over MCP and REST", async () => {
    useEnv({ KEY_WRITES_PER_MINUTE: "2", KEY_READS_PER_MINUTE: "3" });
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    await publish(ana.key, { title: "One", html: "1" });
    await publish(ana.key, { title: "Two", html: "2" });
    const third = await callTool(ana.key, "publish_artifact", { title: "Three", html: "3" });
    expect(third.isError).toBe(true);
    expect(third.content[0].text).toContain("per-minute limit for publishes and other changes");
    expect((await callTool(ana.key, "delete_artifact", { artifact_id: "art_x" })).content[0].text).toContain("per-minute limit");
    await publish(ben.key, { title: "Ben's", html: "b" });

    for (let call = 0; call < 3; call++) expect((await callTool(ana.key, "whoami", {})).isError).toBeUndefined();
    const rest = await send(new Request(`${APP}/api/v1/me`, { headers: { authorization: `Bearer ${ana.key}` } }));
    expect(rest.status).toBe(429);
    expect(rest.headers.get("retry-after")).toBe("60");
  });

  test("a Cloudflare binding decides when one is bound", async () => {
    const keys: string[] = [];
    useEnv({ KEY_READS_LIMITER: { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) } });
    const ana = await person("ana@string.example");
    expect((await callTool(ana.key, "list_artifacts", {})).isError).toBe(true);
    expect(keys).toEqual([(await env.STORE.first<{ id: string }>("SELECT id FROM api_keys WHERE principal_id = ?", [ana.id]))!.id]);
  });

  test("sign-ins per address, counted at the callback only", async () => {
    useEnv({ SIGN_INS_PER_MINUTE: "1" });
    const headers = { "cf-connecting-ip": "203.0.113.9" };
    for (let start = 0; start < 3; start++) expect((await send(new Request(`${APP}/auth/login`, { headers }))).status).toBe(302);
    expect((await send(new Request(`${APP}/auth/callback?state=x&code=y`, { headers }))).status).toBe(403);
    expect((await send(new Request(`${APP}/auth/callback?state=x&code=y`, { headers }))).status).toBe(429);
    expect((await send(new Request(`${APP}/auth/callback?state=x&code=y`, { headers: { "cf-connecting-ip": "203.0.113.10" } }))).status).toBe(403);
  });

  test("a delegated key shares one bucket whoever it acts for", async () => {
    useEnv({ KEY_READS_PER_MINUTE: "1" });
    const helpdesk = await createService(env.STORE, "helpdesk", NOW());
    const { secret } = await mintKey(env.STORE, { principalID: helpdesk.id, name: "d", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW());
    const asPerson = (email: string) =>
      send(new Request(`${APP}/api/v1/me`, { headers: { authorization: `Bearer ${secret}`, "x-act-as": email } }));
    expect((await asPerson("a@example.com")).status).toBe(200);
    expect((await asPerson("b@example.com")).status).toBe(429);
  });
});

describe("quotas", () => {
  test("artifacts and bytes per organization, answered with 413 naming the quota", async () => {
    useEnv({ QUOTA_ARTIFACTS: "1", QUOTA_BYTES: "10" });
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const { id } = await publish(ana.key, { title: "One", html: "12345" });
    const second = await callTool(ben.key, "publish_artifact", { title: "Two", html: "1" });
    expect(second.isError).toBe(true);
    expect(second.content[0].text).toContain("quota of 1 artifacts (quota_artifacts)");
    const big = await callTool(ana.key, "publish_artifact", { artifact_id: id, html: "123456" });
    expect(big.content[0].text).toContain("(quota_bytes)");
    expect((await callTool(ana.key, "publish_artifact", { artifact_id: id, html: "12345" })).isError).toBeUndefined();
  });

  test("publishes per key per day, and admins raise each quota on /admin", async () => {
    useEnv({ QUOTA_PUBLISHES_PER_DAY: "2", QUOTA_ARTIFACTS: "2" });
    const admin = await person("root@string.example");
    const { id } = await publish(admin.key, { title: "One", html: "1" });
    await publish(admin.key, { artifact_id: id, html: "2" });
    const third = await callTool(admin.key, "publish_artifact", { artifact_id: id, html: "3" });
    expect(third.content[0].text).toContain("quota of 2 publishes a day (quota_publishes_per_day)");

    const keyID = (await env.STORE.first<{ id: string }>("SELECT id FROM api_keys WHERE principal_id = ?", [admin.id]))!.id;
    expect((await post("/admin/quotas/keys", { key_id: keyID, quota_publishes_per_day: "10" }, admin.cookie)).status).toBe(303);
    await publish(admin.key, { title: "Two", html: "2" });
    expect((await callTool(admin.key, "publish_artifact", { title: "Three", html: "3" })).content[0].text).toContain("quota_artifacts");
    expect((await post("/admin/quotas/organizations", { organization_id: TEAM.id, quota_gb: "1", quota_artifacts: "3" }, admin.cookie)).status).toBe(303);
    await publish(admin.key, { title: "Three", html: "3" });

    expect(await (await page("/admin/pages", admin.cookie)).text()).toContain("3 of 3");
    expect(await (await page("/admin/keys", admin.cookie)).text()).toContain("10 publishes a day");
    expect((await events("organization.quota")).map((event) => JSON.parse(event.detail))).toMatchObject([
      { organization_id: TEAM.id, quota_bytes: 1024 ** 3, quota_artifacts: 3 }
    ]);
    expect(await events("key.quota")).toHaveLength(1);
    expect((await post("/admin/quotas/organizations", { organization_id: TEAM.id, quota_gb: "-1" }, admin.cookie)).status).toBe(400);
  });

  test("the trash counts until the purge job removes it, and a restored version's files count once", async () => {
    useEnv({ QUOTA_ARTIFACTS: "1", QUOTA_BYTES: "10" });
    const ana = await person("ana@string.example");
    const { id } = await publish(ana.key, { title: "One", html: "12345" });
    await publish(ana.key, { artifact_id: id, html: "1" });
    expect((await callTool(ana.key, "restore_version", { artifact_id: id, version: 1 })).isError).toBeUndefined();
    expect((await callTool(ana.key, "publish_artifact", { artifact_id: id, html: "1234" })).isError).toBeUndefined();

    expect((await callTool(ana.key, "delete_artifact", { artifact_id: id })).isError).toBeUndefined();
    expect((await callTool(ana.key, "publish_artifact", { title: "Two", html: "1" })).content[0].text).toContain("(quota_artifacts)");
    expect((await callTool(ana.key, "purge_artifact", { artifact_id: id })).isError).toBeUndefined();
    await runJobs(assertConfig(env), new Date(Date.now() + 60_000));
    expect((await callTool(ana.key, "publish_artifact", { title: "Two", html: "1" })).isError).toBeUndefined();
  });

  test("a publish filed in a project is scanned and counts against its organization's quota", async () => {
    useEnv({ QUOTA_ARTIFACTS: "2" });
    const ana = await person("ana@string.example");
    const project = (await callTool(ana.key, "create_project", { name: "Launch" })).structuredContent as { id: string };
    const leak = await callTool(ana.key, "publish_artifact", { title: "Leak", html: LEAKY, visibility: "public", project_id: project.id });
    expect(leak.content[0].text).toContain("aws_access_key_id");
    expect(project.id).toStartWith("prj_");
    const warned = (await callTool(ana.key, "publish_artifact", { title: "Notes", html: LEAKY, project_id: project.id })).structuredContent;
    expect(warned.warnings).toHaveLength(1);
    expect(warned.project?.id).toBe(project.id);
    await publish(ana.key, { title: "Elsewhere", html: "fine" });
    const third = await callTool(ana.key, "publish_artifact", { title: "Third", html: "fine", project_id: project.id });
    expect(third.content[0].text).toContain("quota of 2 artifacts (quota_artifacts)");
  });

  test("a saved override round-trips exactly through the form", async () => {
    const admin = await person("root@string.example");
    await post("/admin/quotas/organizations", { organization_id: TEAM.id, quota_gb: String(5 * 1024 ** 2 / 1024 ** 3), quota_artifacts: "" }, admin.cookie);
    const shown = (await (await page("/admin/pages", admin.cookie)).text()).match(/name="quota_gb"[^>]*value="([^"]*)"/)?.[1];
    expect(shown).toBeDefined();
    await post("/admin/quotas/organizations", { organization_id: TEAM.id, quota_gb: shown ?? "", quota_artifacts: "7" }, admin.cookie);
    expect(await env.STORE.first<{ quota_bytes: number; quota_artifacts: number }>("SELECT quota_bytes, quota_artifacts FROM organization_settings")).toEqual({ quota_bytes: 5 * 1024 ** 2, quota_artifacts: 7 });
  });

  test("a publish that fails spends none of the daily quota, and a lowered quota counts what was used", async () => {
    useEnv({ QUOTA_PUBLISHES_PER_DAY: "2" });
    const ana = await person("ana@string.example");
    const { id } = await publish(ana.key, { title: "One", html: "1" });
    expect((await callTool(ana.key, "publish_artifact", { artifact_id: id, html: "2", expected_version: 9 })).content[0].text).toContain("version 1, not 9");
    expect((await callTool(ana.key, "publish_artifact", { artifact_id: id, html: "<p>v2</p>" })).isError).toBeUndefined();
    expect((await callTool(ana.key, "publish_artifact", { artifact_id: id, html: "<p>v3</p>" })).content[0].text).toContain("quota_publishes_per_day");

    const admin = await person("root@string.example");
    const keyID = (await env.STORE.first<{ id: string }>("SELECT id FROM api_keys WHERE principal_id = ?", [ana.id]))!.id;
    await post("/admin/quotas/keys", { key_id: keyID, quota_publishes_per_day: "3" }, admin.cookie);
    expect((await callTool(ana.key, "publish_artifact", { artifact_id: id, html: "<p>v3</p>" })).isError).toBeUndefined();
    await post("/admin/quotas/keys", { key_id: keyID, quota_publishes_per_day: "1" }, admin.cookie);
    expect((await callTool(ana.key, "publish_artifact", { artifact_id: id, html: "<p>v4</p>" })).content[0].text).toContain("quota of 1 publishes a day");
  });
});

describe("abuse reports and takedown", () => {
  async function publicPage() {
    const ana = await person("ana@string.example");
    const admin = await person("root@string.example");
    const { id } = await publish(ana.key, { title: "Launch checklist", html: "<p>launch</p>", visibility: "public" });
    return { ana, admin, id };
  }

  test("a public page links to a report form anyone can send, and admins see it", async () => {
    const { ana, admin, id } = await publicPage();
    expect(await (await page(`/a/${id}`)).text()).toContain(`href="/report/${id}"`);
    const hidden = await publish(ana.key, { title: "Private", html: "p" });
    expect(await (await page(`/a/${hidden.id}`, ana.cookie)).text()).not.toContain("/report/");

    const form = await page(`/report/${id}`);
    expect(form.status).toBe(200);
    expect(await form.text()).toContain("Launch checklist");
    expect((await post(`/report/${id}`, { reason: "", email: "" })).status).toBe(400);
    expect((await post(`/report/${id}`, { reason: "phishing", email: "not an email" })).status).toBe(400);
    const sent = await post(`/report/${id}`, { reason: "It asks for bank passwords", email: "Reporter@Example.com" });
    expect(sent.status).toBe(303);
    expect(sent.headers.get("location")).toBe(`/report/${id}?sent=1`);
    expect(await (await page(`/report/${id}?sent=1`)).text()).toContain("we have your report");
    expect((await env.STORE.query("SELECT artifact_id, reason, reporter_email, handled_at FROM abuse_reports"))).toEqual([
      { artifact_id: id, reason: "It asks for bank passwords", reporter_email: "reporter@example.com", handled_at: null }
    ]);
    expect(await (await page("/admin/pages", admin.cookie)).text()).toContain("It asks for bank passwords");

    expect((await page(`/report/${hidden.id}`)).status).toBe(404);
    expect((await post(`/report/${hidden.id}`, { reason: "x" })).status).toBe(404);

    expect((await callTool(ana.key, "delete_artifact", { artifact_id: id })).isError).toBeUndefined();
    expect(await (await page("/admin/pages", admin.cookie)).text()).not.toContain("It asks for bank passwords");
  });

  test("reports are rate limited per address", async () => {
    useEnv({ ABUSE_REPORTS_PER_MINUTE: "1" });
    const { id } = await publicPage();
    expect((await post(`/report/${id}`, { reason: "spam" })).status).toBe(303);
    expect((await post(`/report/${id}`, { reason: "spam" })).status).toBe(429);
  });

  test("a takedown answers 451 everywhere, tells only the owner why, and is reversible", async () => {
    const { ana, admin, id } = await publicPage();
    const colleague = await person("cam@string.example");
    const customer = await person("buyer@example.com", null);
    const frame = await frameURL(id);
    await post(`/report/${id}`, { reason: "phishing" });

    expect((await post(`/admin/artifacts/${id}/takedown`, { reason: "" }, admin.cookie)).status).toBe(400);
    expect((await post(`/admin/artifacts/${id}/takedown`, { reason: "Phishing for bank logins" }, customer.cookie)).status).toBe(404);
    expect((await post(`/admin/artifacts/${id}/takedown`, { reason: "Phishing for bank logins" }, admin.cookie)).status).toBe(303);

    const signedOut = await page(`/a/${id}`);
    expect(signedOut.status).toBe(451);
    expect(await signedOut.text()).not.toContain("Phishing for bank logins");
    const owner = await page(`/a/${id}`, ana.cookie);
    expect(owner.status).toBe(451);
    expect(await owner.text()).toContain("Phishing for bank logins");
    const content = await send(new Request(frame));
    expect(content.status).toBe(451);
    expect(content.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect((await callTool(colleague.key, "read_artifact", { artifact_id: id })).content[0].text).toContain("taken down");

    const ownersCard = (await callTool(ana.key, "list_artifacts", { scope: "mine" })).structuredContent.artifacts[0];
    expect(ownersCard.taken_down).toMatchObject({ reason: "Phishing for bank logins" });
    expect(await (await page("/", ana.cookie)).text()).toContain("Taken down by an admin: Phishing for bank logins");
    const shared = (await callTool(colleague.key, "list_artifacts", { scope: "org" })).structuredContent.artifacts[0];
    expect(shared.taken_down).toMatchObject({ reason: null });
    expect((await callTool(ana.key, "publish_artifact", { artifact_id: id, html: "new" })).content[0].text).toContain("took this artifact down");
    expect((await env.STORE.query("SELECT outcome FROM abuse_reports"))).toEqual([{ outcome: "taken_down" }]);

    expect((await post(`/admin/artifacts/${id}/reinstate`, {}, admin.cookie)).status).toBe(303);
    expect((await page(`/a/${id}`)).status).toBe(200);
    expect((await events("artifact.takedown")).map((event) => [event.artifact_id, JSON.parse(event.detail).reason])).toEqual([[id, "Phishing for bank logins"]]);
    expect((await events("artifact.reinstate")).map((event) => event.artifact_id)).toEqual([id]);
  });

  test("admins take down by link and dismiss reports; owners can still delete", async () => {
    const { ana, admin, id } = await publicPage();
    await post(`/report/${id}`, { reason: "spam" });
    const reportID = (await env.STORE.first<{ id: string }>("SELECT id FROM abuse_reports", []))!.id;
    expect((await post(`/admin/reports/${reportID}/dismiss`, {}, admin.cookie)).status).toBe(303);
    expect(await env.STORE.first<{ outcome: string; handled_by: string }>("SELECT outcome, handled_by FROM abuse_reports")).toEqual({ outcome: "dismissed", handled_by: admin.id });

    expect((await post("/admin/takedowns", { artifact: `${APP}/a/${id}?v=1`, reason: "Malware" }, admin.cookie)).status).toBe(303);
    expect((await post("/admin/takedowns", { artifact: "art_missing", reason: "Malware" }, admin.cookie)).status).toBe(404);
    expect(await (await page("/admin/pages", admin.cookie)).text()).toContain("Malware");
    expect((await callTool(ana.key, "delete_artifact", { artifact_id: id })).isError).toBeUndefined();
  });
});

describe("a database a person has not migrated to 0008 yet", () => {
  test("publishes with the scan, enforces no quotas, offers no reports, and turns them on once migrated", async () => {
    useEnv({ QUOTA_ARTIFACTS: "1", KEY_WRITES_PER_MINUTE: "1", ABUSE_REPORTS_PER_MINUTE: "1" }, "0008");
    const ana = await person("ana@string.example");
    const admin = await person("root@string.example");
    const { id } = await publish(ana.key, { title: "One", html: "fine", visibility: "public" });
    expect((await publish(ana.key, { title: "Two", html: LEAKY })).warnings).toHaveLength(1);
    expect((await callTool(ana.key, "publish_artifact", { title: "Three", html: LEAKY, visibility: "public" })).isError).toBe(true);
    const viewer = await page(`/a/${id}`);
    expect(viewer.status).toBe(200);
    expect(await viewer.text()).not.toContain("/report/");
    expect((await page(`/report/${id}`)).status).toBe(404);
    expect(await (await page("/admin/pages", admin.cookie)).text()).toContain("Starts once a person applies");
    expect((await post(`/admin/artifacts/${id}/takedown`, { reason: "x" }, admin.cookie)).status).toBe(400);
    expect((await callTool(ana.key, "list_artifacts", {})).structuredContent.artifacts[0].taken_down).toBeNull();

    await applyMigrationTo(env.STORE, "0008_abuse.sql");
    expect((await callTool(ana.key, "publish_artifact", { title: "Four", html: "4" })).content[0].text).toContain("(quota_artifacts)");
    expect((await callTool(ana.key, "publish_artifact", { title: "Five", html: "5" })).content[0].text).toContain("per-minute limit");
    expect((await post(`/report/${id}`, { reason: "spam" })).status).toBe(303);
    expect((await post(`/admin/artifacts/${id}/takedown`, { reason: "spam" }, admin.cookie)).status).toBe(303);
    expect((await page(`/a/${id}`)).status).toBe(451);
  });
});
