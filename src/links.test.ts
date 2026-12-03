import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig } from "./config";
import { contentURL, LINKS_TAG, mintViewToken } from "./content";
import { createSession, mintAgentKey, mintKey, recordSignIn } from "./identity";
import { APP, applyMigrationTo, buildEnv, CONTENT, FakeContext, readOnlyRefused } from "./testing/fakes";
import { asServed } from "./testing/pages";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const NO_SUCH_ARTIFACT = "No such artifact, or you cannot see it";
const NO_SUCH_LINK = "No such link, or you cannot see it";
const NOT_ENABLED = "Share links are not enabled yet: this server's database is waiting for migration 0013_share_links.sql";
const LIMITS_NOT_ENABLED = "Link labels and use limits are not enabled yet: this server's database is waiting for migration 0027_link_limits.sql";
const LINK_URL = new RegExp(`^${APP}/s/[\\w-]{22}$`);
const GENERATED = /^[0-9a-hjkmnp-tv-z]{4}(-[0-9a-hjkmnp-tv-z]{4}){3}$/;
const GONE = "<h1>This link no longer works</h1>";

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null, scope: "read" | "write" = "write"): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope, canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, email, cookie, key: secret };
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

/** A tool call that has to succeed. */
async function tool(secret: string, name: string, args: Record<string, unknown>): Promise<any> {
  const result = await callTool(secret, name, args);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

/** A tool call that has to fail, returning why. */
async function refusal(secret: string, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await callTool(secret, name, args);
  expect({ name, isError: result.isError }).toEqual({ name, isError: true });
  return result.content[0].text;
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

const page = (url: string, cookie?: string) => send(new Request(url.startsWith("http") ? url : `${APP}${url}`, { headers: cookie ? { cookie } : {} }));
const post = (url: string, fields: Record<string, string>, cookie?: string) =>
  send(new Request(url.startsWith("http") ? url : `${APP}${url}`, { method: "POST", headers: { origin: APP, ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(fields) }));

/** The iframe a page hands the browser, which is how anyone reaches artifact bytes; null when it has none. */
function frameIn(html: string): string | null {
  return html.match(/<iframe class="frame" src="([^"]+)"/)?.[1].replace(/&amp;/g, "&") ?? null;
}

async function publicPage(owner: Person, title = "Quarterly numbers", html = "<p>revenue 42</p>"): Promise<{ id: string; url: string; public_url: string }> {
  const created = await tool(owner.key, "publish_artifact", { title, html, visibility: "public" });
  return { id: created.id, url: created.url, public_url: created.public_url };
}

const linksOf = (owner: Person, id: string) => tool(owner.key, "list_share_links", { artifact_id: id });
const linkIn = async (owner: Person, id: string, linkID: string) => (await linksOf(owner, id)).links.find((link: { id: string }) => link.id === linkID);

async function events(action: string): Promise<{ actor_id: string; artifact_id: string | null; detail: Record<string, unknown> }[]> {
  const rows = await env.STORE.query<{ actor_id: string; artifact_id: string | null; detail: string }>("SELECT actor_id, artifact_id, detail FROM events WHERE action = ? ORDER BY id", [action]);
  return rows.map((row) => ({ ...row, detail: JSON.parse(row.detail) as Record<string, unknown> }));
}

const token = (url: string) => url.slice(`${APP}/s/`.length);

/** The cookies a response sets, as the browser sends them back. */
const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

/** A browser opening a link: its Open button or password form, then the page with the cookies that set, which it keeps. */
async function openOnce(url: string, fields: Record<string, string> = {}, cookies = ""): Promise<{ cookies: string; html: string }> {
  const opened = await post(url, fields, cookies || undefined);
  expect(opened.status).toBe(303);
  const held = [cookies, cookiesOf(opened)].filter(Boolean).join("; ");
  const shown = await page(url, held);
  expect(shown.status).toBe(200);
  return { cookies: held, html: await shown.text() };
}

describe("making an artifact public gives it a share link", () => {
  test("public_url is the link on every summary, it opens the page for anyone, and url keeps opening it too", async () => {
    const ana = await person("ana@string.example", "team");
    const draft = await tool(ana.key, "publish_artifact", { title: "Draft", html: "<p>draft</p>" });
    expect(draft.public_url).toBeNull();

    const made = await tool(ana.key, "update_artifact_settings", { artifact_id: draft.id, visibility: "public" });
    expect(made.url).toBe(`${APP}/a/${draft.id}`);
    expect(made.public_url).toMatch(LINK_URL);
    const link: string = made.public_url;
    expect((await tool(ana.key, "read_artifact", { artifact_id: draft.id })).public_url).toBe(link);
    expect((await tool(ana.key, "list_artifacts", {})).artifacts[0].public_url).toBe(link);

    const visit = await page(link);
    expect(visit.status).toBe(200);
    const html = await visit.text();
    expect(html).toContain("<title>Draft · String Artifacts</title>");
    expect(html).toContain('<meta name="robots" content="noindex,nofollow">');
    expect(visit.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const frame = frameIn(html);
    expect(frame?.startsWith(`${CONTENT}/t/`)).toBe(true);
    const content = await page(frame ?? "");
    expect(content.status).toBe(200);
    expect(await content.text()).toBe(asServed("<p>draft</p>"));
    expect((await page(`/a/${draft.id}`)).status).toBe(200);

    const listed = await linksOf(ana, draft.id);
    expect(listed).toMatchObject({ artifact_id: draft.id, visibility: "public", public_mode: "id", public_url: link });
    expect(listed.links).toHaveLength(1);
    expect(listed.links[0]).toMatchObject({ url: link, state: "live", expires_at: null, password: false, created_by: "ana", revoked_at: null, uses: 1 });
    expect(typeof listed.links[0].last_used_at).toBe("string");
    expect((await events("link.create")).map((event) => event.detail)).toEqual([
      { link_id: listed.links[0].id, expires_at: null, password: false, surface: "mcp", key_id: expect.any(String) }
    ]);
  });

  test("a new public artifact gets one at once, and a page made private and public again keeps its link", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    expect(made.public_url).toMatch(LINK_URL);

    expect((await tool(ana.key, "update_artifact_settings", { artifact_id: made.id, visibility: "private" })).public_url).toBeNull();
    expect((await page(made.public_url)).status).toBe(404);
    expect((await tool(ana.key, "update_artifact_settings", { artifact_id: made.id, visibility: "public" })).public_url).toBe(made.public_url);
    expect((await page(made.public_url)).status).toBe(200);
    expect((await linksOf(ana, made.id)).links).toHaveLength(1);
  });

  test("a link to a page deleted since answers like a revoked one, saying nothing of the page", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana, "Gone soon");
    await tool(ana.key, "delete_artifact", { artifact_id: made.id });
    const visit = await page(made.public_url);
    expect(visit.status).toBe(410);
    const text = await visit.text();
    expect(text).toContain("<h1>This link no longer works</h1>");
    for (const leak of ["Gone soon", "deleted", "trash"]) expect(text).not.toContain(leak);
  });

  test("a link that is not one is a 404, whatever it looks like", async () => {
    for (const path of ["/s/nothing", `/s/${"A".repeat(22)}`, `/s/${"A".repeat(23)}`]) expect((await page(path)).status).toBe(404);
  });
});

describe("revoking a link", () => {
  test("with reissue, the old link answers 410 with nothing about the page, the new one opens it, and /a/<id> stops opening for people with no role", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const cara = await person("cara@example.com", null);
    const made = await publicPage(ana, "Pricing secret plan");
    expect((await page(`/a/${made.id}`, cara.cookie)).status).toBe(200);
    expect((await tool(cara.key, "read_artifact", { artifact_id: made.id })).title).toBe("Pricing secret plan");
    const old = (await linksOf(ana, made.id)).links[0];

    const revoked = await tool(ana.key, "revoke_share_link", { link_id: old.id, reissue: true });
    expect(revoked).toMatchObject({ artifact_id: made.id, public_mode: "link", revoked: { id: old.id, state: "revoked", url: null } });
    expect(revoked.reissued.url).toMatch(LINK_URL);
    expect(revoked.reissued.url).not.toBe(made.public_url);

    const gone = await page(made.public_url);
    expect(gone.status).toBe(410);
    const goneText = await gone.text();
    expect(goneText).toContain("<h1>This link no longer works</h1>");
    for (const leak of ["Pricing", made.id, "/t/", CONTENT, ana.email]) expect(goneText).not.toContain(leak);
    expect((await page(revoked.reissued.url)).status).toBe(200);

    // Nobody with no role opens it by its id any more, signed in or not; its owner and organization still do.
    const anonymous = await page(`/a/${made.id}`);
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get("location")).toBe(`/auth/login?return=${encodeURIComponent(`/a/${made.id}`)}`);
    expect((await page(`/a/${made.id}`, cara.cookie)).status).toBe(404);
    expect(await refusal(cara.key, "read_artifact", { artifact_id: made.id })).toBe(NO_SUCH_ARTIFACT);
    expect((await page(`/a/${made.id}`, ana.cookie)).status).toBe(200);
    expect((await page(`/a/${made.id}`, ben.cookie)).status).toBe(200);
    expect((await tool(ana.key, "read_artifact", { artifact_id: made.id })).public_url).toBe(revoked.reissued.url);

    expect((await events("link.revoke")).map((event) => event.detail)).toEqual([
      { link_id: old.id, reissued: revoked.reissued.id, public_mode: "link", surface: "mcp", key_id: expect.any(String) }
    ]);
    expect((await events("link.create")).at(-1)?.detail).toMatchObject({ link_id: revoked.reissued.id, replaces: old.id });
    // Anyone can ask for a dead link as often as they like, so a minute's visits log once.
    for (let visit = 0; visit < 3; visit++) expect((await page(made.public_url)).status).toBe(410);
    const denied = await events("link.denied");
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ actor_id: "svc_system", artifact_id: made.id });
    expect(denied[0].detail).toEqual({ result: "denied", deny_reason: "The link was revoked", status: 410, link_id: old.id, visitor: "anonymous" });
  });

  test("without reissue nothing opens it for anyone, and the content an anonymous visitor reached stops at once", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    const frame = frameIn(await (await page(made.public_url)).text()) ?? "";
    expect((await page(frame)).status).toBe(200);
    const old = (await linksOf(ana, made.id)).links[0];

    const revoked = await tool(ana.key, "revoke_share_link", { link_id: old.id });
    expect(revoked.reissued).toBeNull();
    expect((await page(frame)).status).toBe(404);
    expect((await page(`/a/${made.id}`)).status).toBe(302);
    expect((await tool(ana.key, "read_artifact", { artifact_id: made.id })).public_url).toBeNull();
    expect(await refusal(ana.key, "revoke_share_link", { link_id: old.id, reissue: true })).toStartWith("This link was revoked on ");
    expect(await refusal(ana.key, "update_share_link", { link_id: old.id, expires_at: "" })).toStartWith("This link was revoked on ");

    const fresh = await tool(ana.key, "create_share_link", { artifact_id: made.id });
    expect(fresh).toMatchObject({ state: "live", password: false, expires_at: null });
    expect((await page(fresh.url)).status).toBe(200);
    expect((await page(`/a/${made.id}`)).status).toBe(302);
  });

  test("a reissued link keeps the expiry still ahead and the password", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    const old = (await linksOf(ana, made.id)).links[0];
    const later = new Date(Date.now() + 3_600_000).toISOString();
    await tool(ana.key, "update_share_link", { link_id: old.id, expires_at: later, password: "open sesame" });
    const { reissued } = await tool(ana.key, "revoke_share_link", { link_id: old.id, reissue: true });
    expect(reissued).toMatchObject({ expires_at: later, password: true, state: "live" });
    expect(await (await page(reissued.url)).text()).toContain("This page needs a password");
    const passed = await post(reissued.url, { password: "open sesame" });
    expect(passed.status).toBe(303);
  });
});

describe("a link's expiry", () => {
  test("takes effect at the time it names, and a later one opens the link again", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    const link = (await linksOf(ana, made.id)).links[0];
    const inAnHour = new Date(Date.now() + 3_600_000).toISOString();
    expect(await tool(ana.key, "update_share_link", { link_id: link.id, expires_at: inAnHour })).toMatchObject({ expires_at: inAnHour, state: "live", public_mode: "link" });
    expect((await page(made.public_url)).status).toBe(200);
    expect(await refusal(ana.key, "update_share_link", { link_id: link.id, expires_at: "2020-01-01T00:00:00Z" })).toBe(
      "expires_at must be a time in the future, such as 2026-12-31T00:00:00Z"
    );

    // The hour passes.
    await env.STORE.run("UPDATE share_links SET expires_at = ? WHERE id = ?", [new Date(Date.now() - 1000).toISOString(), link.id]);
    expect((await page(made.public_url)).status).toBe(410);
    expect((await linksOf(ana, made.id)).links[0]).toMatchObject({ state: "expired", url: made.public_url });
    expect((await events("link.denied")).map((event) => event.detail.deny_reason)).toEqual(["The link expired"]);
    // The expiry closed the page's own address too, so once it passes nothing opens the page for anyone.
    expect((await tool(ana.key, "read_artifact", { artifact_id: made.id })).public_url).toBeNull();
    expect((await page(`/a/${made.id}`)).status).toBe(302);
    expect(await (await page(`/a/${made.id}`, ana.cookie)).text()).toContain("<strong>No public link</strong>");

    await tool(ana.key, "update_share_link", { link_id: link.id, expires_at: new Date(Date.now() + 60_000).toISOString() });
    expect((await page(made.public_url)).status).toBe(200);
    await tool(ana.key, "update_share_link", { link_id: link.id, expires_at: null });
    expect((await linksOf(ana, made.id)).links[0]).toMatchObject({ state: "live", expires_at: null });
  });

  test("once only the link opens a page, its expiry also stops the content it opened", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    const { reissued } = await tool(ana.key, "revoke_share_link", { link_id: (await linksOf(ana, made.id)).links[0].id, reissue: true });
    const frame = frameIn(await (await page(reissued.url)).text()) ?? "";
    expect((await page(frame)).status).toBe(200);
    await env.STORE.run("UPDATE share_links SET expires_at = ? WHERE id = ?", [new Date(Date.now() - 1000).toISOString(), reissued.id]);
    expect((await page(frame)).status).toBe(404);
    expect((await tool(ana.key, "read_artifact", { artifact_id: made.id })).public_url).toBeNull();
    // An expired link gives way to a new one.
    const fresh = await tool(ana.key, "create_share_link", { artifact_id: made.id });
    expect((await page(fresh.url)).status).toBe(200);
    const states = new Map((await linksOf(ana, made.id)).links.map((link: { id: string; state: string }) => [link.id, link.state]));
    // The link that expired stays expired, though the new one replaced it: only an admin's revoke shows as revoked.
    expect(states).toEqual(new Map([[fresh.id, "live"], [reissued.id, "expired"], [(await events("link.revoke"))[0].detail.link_id as string, "revoked"]]));
    expect(await refusal(ana.key, "update_share_link", { link_id: reissued.id, expires_at: "" })).toStartWith("This link expired and was replaced on ");
    expect((await events("link.create")).at(-1)?.detail).toMatchObject({ link_id: fresh.id, replaces: reissued.id });
  });
});

describe("a password on a link", () => {
  test("is asked for before the page, and a wrong answer never gets the content URL", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana, "Board deck");
    const link = (await linksOf(ana, made.id)).links[0];
    expect(await tool(ana.key, "update_share_link", { link_id: link.id, password: "correct horse" })).toMatchObject({ password: true });

    const asked = await page(made.public_url);
    expect(asked.status).toBe(200);
    const form = await asked.text();
    expect(form).toContain("This page needs a password");
    for (const leak of ["Board deck", made.id, "/t/", CONTENT]) expect(form).not.toContain(leak);

    const wrong = await post(made.public_url, { password: "wrong horse" });
    expect(wrong.status).toBe(403);
    expect(wrong.headers.get("set-cookie")).toBeNull();
    const wrongText = await wrong.text();
    expect(wrongText).toContain("That password is not right.");
    for (const leak of ["Board deck", "/t/", CONTENT]) expect(wrongText).not.toContain(leak);
    expect((await events("link.denied")).map((event) => event.detail)).toEqual([
      { result: "denied", deny_reason: "Wrong password", status: 403, link_id: link.id, visitor: "anonymous" }
    ]);

    const right = await post(made.public_url, { password: "correct horse" });
    expect(right.status).toBe(303);
    expect(right.headers.get("location")).toBe(`/s/${token(made.public_url)}`);
    const [cookie, use] = right.headers.getSetCookie();
    expect(cookie).toMatch(new RegExp(`^__Secure-artifacts_link=\\d+\\.[\\w-]+; Path=/s/${token(made.public_url)}; Secure; HttpOnly; SameSite=Lax; Max-Age=3600$`));
    expect(use).toMatch(new RegExp(`^__Secure-artifacts_use=${link.id}\\.\\d+\\.[\\w-]+; Path=/s/${token(made.public_url)}; Secure; HttpOnly; SameSite=Lax; Max-Age=86400$`));
    const pass = cookie.split(";")[0];
    const opened = await page(made.public_url, cookiesOf(right));
    expect(opened.status).toBe(200);
    const frame = frameIn(await opened.text()) ?? "";
    expect(frame).not.toContain("correct");
    expect(await (await page(frame)).text()).toBe(asServed("<p>revenue 42</p>"));
    expect((await linksOf(ana, made.id)).links[0].uses).toBe(1);

    // A pass is for one link and one password.
    const other = await publicPage(ana, "Other");
    await tool(ana.key, "update_share_link", { link_id: (await linksOf(ana, other.id)).links[0].id, password: "correct horse" });
    expect(await (await page(other.public_url, pass)).text()).toContain("This page needs a password");
    await tool(ana.key, "update_share_link", { link_id: link.id, password: "battery staple" });
    expect(await (await page(made.public_url, pass)).text()).toContain("This page needs a password");
    expect((await events("link.update")).map((event) => event.detail.password)).toEqual(["set", "set", "changed"]);

    expect(await tool(ana.key, "update_share_link", { link_id: link.id, password: "" })).toMatchObject({ password: false });
    expect(frameIn(await (await page(made.public_url)).text())).not.toBeNull();
    expect((await events("link.update")).at(-1)?.detail.password).toBe("removed");
    expect(await refusal(ana.key, "update_share_link", { link_id: link.id, password: "short" })).toBe('password must be 6 to 200 characters, or "" for none');
    expect(await refusal(ana.key, "update_share_link", { link_id: link.id })).toBe("Give expires_at, password, generate_password, label or max_uses to change");
  });

  test("anonymous password, expired and revoked refusals appear in the organization's denied audit events", async () => {
    const ana = await person("ana@string.example", "team");
    await env.STORE.run("INSERT INTO organizations (id, name, created_at) VALUES ('team', 'Staff', ?) ON CONFLICT (id) DO NOTHING", [NOW()]);
    await env.STORE.run("INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES ('team', ?, 'admin', ?)", [ana.id, NOW()]);
    const made = await publicPage(ana);
    const link = (await linksOf(ana, made.id)).links[0];
    await tool(ana.key, "update_share_link", { link_id: link.id, password: "correct horse" });

    expect((await post(made.public_url, { password: "wrong password" })).status).toBe(403);
    await env.STORE.run("UPDATE events SET at = ? WHERE action = 'link.denied'", [new Date(Date.now() - 61_000).toISOString()]);
    await env.STORE.run("UPDATE share_links SET expires_at = ? WHERE id = ?", [new Date(Date.now() - 1_000).toISOString(), link.id]);
    expect((await page(made.public_url)).status).toBe(410);
    await env.STORE.run("UPDATE events SET at = ? WHERE action = 'link.denied'", [new Date(Date.now() - 61_000).toISOString()]);
    await env.STORE.run("UPDATE share_links SET expires_at = NULL WHERE id = ?", [link.id]);
    await tool(ana.key, "revoke_share_link", { link_id: link.id });
    expect((await page(made.public_url)).status).toBe(410);

    const log = await tool(ana.key, "list_audit_events", { result: "denied", artifact_id: made.id });
    expect(log.organization.id).toBe("team");
    expect(log.events).toHaveLength(3);
    expect(log.events.map((event: any) => event.deny_reason).sort()).toEqual(["The link expired", "The link was revoked", "Wrong password"]);
    for (const event of log.events) {
      expect(event).toMatchObject({ action: "link.denied", result: "denied", actor: { kind: "service" }, detail: { visitor: "anonymous" } });
    }
  });

  test("five wrong answers within a minute lock the form for a minute, even to the right one", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await tool(ana.key, "publish_artifact", { title: "Locked", html: "x", visibility: "public" });
    const link = (await linksOf(ana, made.id)).links[0];
    await tool(ana.key, "update_share_link", { link_id: link.id, password: "correct horse" });

    for (let attempt = 0; attempt < 5; attempt++) expect((await post(made.public_url, { password: `guess ${attempt}` })).status).toBe(403);
    const locked = await post(made.public_url, { password: "correct horse" });
    expect(locked.status).toBe(429);
    expect(locked.headers.get("retry-after")).toBe("60");
    expect(locked.headers.get("set-cookie")).toBeNull();
    expect(await locked.text()).toContain("Five wrong passwords in a minute locked this link");
    expect(await events("link.denied")).toHaveLength(5);

    // A minute after the fifth.
    await env.STORE.run("UPDATE share_links SET failures_since = ? WHERE id = ?", [new Date(Date.now() - 61_000).toISOString(), link.id]);
    expect((await post(made.public_url, { password: "correct horse" })).status).toBe(303);
  });

  test("answers sent all at once get five tries between them", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await tool(ana.key, "publish_artifact", { title: "Burst", html: "x", visibility: "public" });
    const link = (await linksOf(ana, made.id)).links[0];
    await tool(ana.key, "update_share_link", { link_id: link.id, password: "correct horse" });
    const statuses = await Promise.all(Array.from({ length: 20 }, (_, attempt) => post(made.public_url, { password: `guess ${attempt}` }).then((response) => response.status)));
    expect(statuses.filter((status) => status === 403)).toHaveLength(5);
    expect(statuses.filter((status) => status === 429)).toHaveLength(15);
    expect((await post(made.public_url, { password: "correct horse" })).status).toBe(429);
  });

  test("wrong answers spread over more than a minute never lock it", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await tool(ana.key, "publish_artifact", { title: "Slow", html: "x", visibility: "public" });
    const link = (await linksOf(ana, made.id)).links[0];
    await tool(ana.key, "update_share_link", { link_id: link.id, password: "correct horse" });
    for (let attempt = 0; attempt < 4; attempt++) await post(made.public_url, { password: "nope nope" });
    await env.STORE.run("UPDATE share_links SET failures_since = ? WHERE id = ?", [new Date(Date.now() - 61_000).toISOString(), link.id]);
    expect((await post(made.public_url, { password: "nope nope" })).status).toBe(403);
    expect(await env.STORE.first<{ failures: number }>("SELECT failures FROM share_links WHERE id = ?", [link.id])).toEqual({ failures: 1 });
    expect((await post(made.public_url, { password: "correct horse" })).status).toBe(303);
  });

  test("a link made with a password asks for it from the start", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    await tool(ana.key, "revoke_share_link", { link_id: (await linksOf(ana, made.id)).links[0].id });
    const created = await tool(ana.key, "create_share_link", { artifact_id: made.id, password: "correct horse", expires_at: new Date(Date.now() + 86_400_000).toISOString() });
    expect(created).toMatchObject({ password: true, state: "live" });
    expect(await (await page(created.url)).text()).toContain("This page needs a password");
    expect((await events("link.create")).at(-1)?.detail).toMatchObject({ link_id: created.id, password: true });
  });
});

describe("reporting a page opened through its link", () => {
  test("works for someone holding only the link, after its password, and not once the link is revoked", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana, "Free gift cards");
    const old = (await linksOf(ana, made.id)).links[0];
    const { reissued } = await tool(ana.key, "revoke_share_link", { link_id: old.id, reissue: true });
    expect((await page(`/report/${made.id}`)).status).toBe(404);

    const linkPage = await (await page(reissued.url)).text();
    expect(linkPage).toContain(`<a class="report" href="/s/${token(reissued.url)}/report">Report abuse</a>`);
    const form = await page(`${reissued.url}/report`);
    expect(form.status).toBe(200);
    expect(await form.text()).toContain(`action="/s/${token(reissued.url)}/report"`);
    const sent = await post(`${reissued.url}/report`, { reason: "phishing", email: "" });
    expect(sent.status).toBe(303);
    expect(sent.headers.get("location")).toBe(`/s/${token(reissued.url)}/report?sent=1`);
    expect(await env.STORE.query("SELECT artifact_id, reason FROM abuse_reports")).toEqual([{ artifact_id: made.id, reason: "phishing" }]);

    await tool(ana.key, "update_share_link", { link_id: reissued.id, password: "correct horse" });
    const asked = await post(`${reissued.url}/report`, { reason: "again", email: "" });
    expect(asked.headers.get("location")).toBe(`/s/${token(reissued.url)}`);
    expect((await page(`${made.public_url}/report`)).status).toBe(410);
    const put = await send(new Request(`${reissued.url}/report`, { method: "PUT", headers: { origin: APP }, body: new URLSearchParams({ reason: "x" }) }));
    expect(put.headers.get("location")).toStartWith("/auth/login");
    expect(await env.STORE.query("SELECT reason FROM abuse_reports")).toEqual([{ reason: "phishing" }]);
  });
});

describe("a link's report page", () => {
  test("says no more than the link's own page once the page behind it is gone or no longer public", async () => {
    const ana = await person("ana@string.example", "team");
    const deleted = await publicPage(ana, "Deleted later");
    await tool(ana.key, "delete_artifact", { artifact_id: deleted.id });
    for (const response of [await page(`${deleted.public_url}/report`), await post(`${deleted.public_url}/report`, { reason: "spam", email: "" })]) {
      expect(response.status).toBe(410);
      const text = await response.text();
      expect(text).toContain("<h1>This link no longer works</h1>");
      for (const leak of ["Deleted later", "deleted on", "trash"]) expect(text).not.toContain(leak);
    }
    const hidden = await publicPage(ana, "Private later");
    await tool(ana.key, "update_artifact_settings", { artifact_id: hidden.id, visibility: "private" });
    const notPublic = await page(`${hidden.public_url}/report`);
    expect(notPublic.status).toBe(404);
    expect(await notPublic.text()).toContain(NO_SUCH_LINK);
  });
});

describe("who may manage links", () => {
  test("only the artifact's admins, with a key that can write, and a link of a page someone cannot see is as missing as none", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const cara = await person("cara@example.com", null);
    const reader = await person("ana@string.example", "team", "read");
    const made = await publicPage(ana);
    const link = (await linksOf(ana, made.id)).links[0];
    const needsAdmin = (role: string) => `Managing the links of this artifact needs the admin role, and you have ${role}`;

    expect(await refusal(ben.key, "list_share_links", { artifact_id: made.id })).toBe(needsAdmin("viewer"));
    expect(await refusal(ben.key, "create_share_link", { artifact_id: made.id })).toBe(needsAdmin("viewer"));
    expect(await refusal(ben.key, "revoke_share_link", { link_id: link.id })).toBe(needsAdmin("viewer"));
    expect(await refusal(ben.key, "update_share_link", { link_id: link.id, password: "correct horse" })).toBe(needsAdmin("viewer"));
    expect(await refusal(cara.key, "list_share_links", { artifact_id: made.id })).toBe(needsAdmin("viewer"));
    expect(await refusal(reader.key, "revoke_share_link", { link_id: link.id })).toBe(readOnlyRefused("revoke_share_link"));

    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: made.id, principal: { email: ben.email }, role: "editor" });
    expect(await refusal(ben.key, "update_share_link", { link_id: link.id, expires_at: "" })).toBe(needsAdmin("editor"));
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: made.id, principal: { email: ben.email }, role: "admin" });
    expect((await tool(ben.key, "list_share_links", { artifact_id: made.id })).links).toHaveLength(1);

    await tool(ben.key, "revoke_share_link", { link_id: link.id, reissue: true });
    expect(await refusal(cara.key, "list_share_links", { artifact_id: made.id })).toBe(NO_SUCH_ARTIFACT);
    expect(await refusal(cara.key, "revoke_share_link", { link_id: link.id })).toBe(NO_SUCH_LINK);
    expect(await refusal(ana.key, "revoke_share_link", { link_id: "lnk_nothing" })).toBe(NO_SUCH_LINK);

    const denied = await env.STORE.query<{ action: string }>("SELECT action FROM events WHERE action IN ('artifact.links.denied', 'artifact.list_links.denied', 'tool.call.denied')");
    expect(denied.length).toBe(9);
  });

  test("a link opens only a public page: none is made for another, and the one it had waits until it is public again", async () => {
    const ana = await person("ana@string.example", "team");
    const draft = await tool(ana.key, "publish_artifact", { title: "Draft", html: "x", visibility: "org" });
    expect(await refusal(ana.key, "create_share_link", { artifact_id: draft.id })).toBe(
      "A link opens a public artifact for anyone, and this one is not public; make it public first, which also gives it a link"
    );
    const made = await publicPage(ana);
    expect(await refusal(ana.key, "create_share_link", { artifact_id: made.id })).toBe(
      "This artifact has a live link already: change it with update_share_link, or replace it with revoke_share_link and reissue; or give the new one a label, for a recipient"
    );
    await tool(ana.key, "update_artifact_settings", { artifact_id: made.id, visibility: "private" });
    const link = (await linksOf(ana, made.id)).links[0];
    expect(link.state).toBe("live");
    expect(await refusal(ana.key, "revoke_share_link", { link_id: link.id, reissue: true })).toBe(
      "A link opens a public artifact for anyone, and this one is not public; make it public first, which also gives it a link; revoke this link without reissue"
    );
    expect((await tool(ana.key, "revoke_share_link", { link_id: link.id })).reissued).toBeNull();
  });

  test("an agent sees a link-only page only while its sponsor could", async () => {
    const ana = await person("ana@string.example", "team");
    const cara = await person("cara@example.com", null);
    const made = await publicPage(ana, "Shared out");
    const agent = await tool(cara.key, "create_agent", { name: "Claude", agent_type: "claude" });
    const minted = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "read", canActAs: false, createdBy: cara.id, expiresAt: null }, NOW());
    if (!minted) throw new Error("no key minted");
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: made.id, principal: { principal_id: agent.id }, role: "viewer" });
    expect((await tool(minted.secret, "read_artifact", { artifact_id: made.id })).title).toBe("Shared out");
    expect((await tool(minted.secret, "list_artifacts", {})).artifacts.map((artifact: { id: string }) => artifact.id)).toEqual([made.id]);

    await tool(ana.key, "revoke_share_link", { link_id: (await linksOf(ana, made.id)).links[0].id, reissue: true });
    expect(await refusal(minted.secret, "read_artifact", { artifact_id: made.id })).toBe(
      `${NO_SUCH_ARTIFACT}. The person who made this agent can give it a role on artifact ${made.id} at ${APP}/agents/${agent.id}`
    );
    expect((await tool(minted.secret, "list_artifacts", {})).artifacts).toEqual([]);
  });
});

describe("the REST routes", () => {
  test("map onto the link tools, and a link reached through another artifact's path is missing", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    const other = await publicPage(ana, "Other");

    const listed = await rest(ana.key, "GET", `/api/v1/artifacts/${made.id}/links`);
    expect(listed.status).toBe(200);
    const link = ((await listed.json()) as any).links[0];

    const patched = await rest(ana.key, "PATCH", `/api/v1/artifacts/${made.id}/links/${link.id}`, { password: "correct horse" });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ id: link.id, password: true });
    const elsewhere = await rest(ana.key, "PATCH", `/api/v1/artifacts/${other.id}/links/${link.id}`, { password: "" });
    expect(elsewhere.status).toBe(404);
    expect(await elsewhere.json()).toEqual({ error: { message: NO_SUCH_LINK } });

    const revoked = await rest(ana.key, "POST", `/api/v1/artifacts/${made.id}/links/${link.id}/revoke`, { reissue: false });
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toMatchObject({ public_mode: "link", reissued: null, revoked: { id: link.id, state: "revoked" } });

    const created = await rest(ana.key, "POST", `/api/v1/artifacts/${made.id}/links`, { expires_at: new Date(Date.now() + 60_000).toISOString() });
    expect(created.status).toBe(201);
    expect(((await created.json()) as any).url).toMatch(LINK_URL);
    expect((await rest(ana.key, "DELETE", `/api/v1/artifacts/${made.id}/links`)).status).toBe(405);
  });
});

describe("the Links panel", () => {
  test("lets an owner copy, expire, protect, revoke and reissue a link, and stays off a viewer's page", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const made = await publicPage(ana);
    const link = (await linksOf(ana, made.id)).links[0];
    const panel = await (await page(`/a/${made.id}`, ana.cookie)).text();
    expect(panel).toContain('<summary class="button">Links</summary>');
    expect(panel).toContain(
      `<input class="secret" id="link-${link.id}" readonly value="${made.public_url}" aria-label="Link address"><button type="button" data-copy="link-${link.id}" hidden>Copy</button>`
    );
    expect(panel).toContain("Its own address also opens it for anyone until a link is revoked or protected.");
    expect(panel).toContain('<script defer src="/ui/viewer.js"></script>');
    expect(await (await page(`/a/${made.id}`, ben.cookie)).text()).not.toContain("Links</summary>");
    const base = `/a/${made.id}/links/${link.id}`;

    const minute = new Date(Date.now() + 3_600_000).toISOString().slice(0, 16);
    expect((await post(`${base}/expiry`, { expires_at: minute }, ana.cookie)).status).toBe(303);
    expect((await linksOf(ana, made.id)).links[0].expires_at).toBe(`${minute}:00.000Z`);
    expect((await post(`${base}/expiry`, { expires_at: "tomorrow" }, ana.cookie)).status).toBe(400);
    expect((await post(`${base}/password`, { password: "" }, ana.cookie)).status).toBe(400);
    expect((await post(`${base}/password`, { password: "correct horse" }, ana.cookie)).status).toBe(303);
    expect((await linksOf(ana, made.id)).links[0].password).toBe(true);
    expect((await post(`${base}/password`, { remove: "1", password: "" }, ana.cookie)).status).toBe(303);
    expect((await linksOf(ana, made.id)).links[0].password).toBe(false);
    expect((await post(`${base}/expiry`, { expires_at: "" }, ana.cookie)).status).toBe(303);
    expect((await linksOf(ana, made.id)).links[0].expires_at).toBeNull();
    expect((await post(`${base}/password`, { password: "correct horse" }, ben.cookie)).status).toBe(403);

    expect((await post(`${base}/revoke`, { reissue: "1" }, ana.cookie)).status).toBe(303);
    const after = await linksOf(ana, made.id);
    expect(after.links.map((entry: { state: string }) => entry.state)).toEqual(["live", "revoked"]);
    const reissued = await (await page(`/a/${made.id}`, ana.cookie)).text();
    expect(reissued).toContain(after.links[0].url);
    expect(reissued).toContain("Only its links open it for people it isn't shared with.");

    expect((await post(`/a/${made.id}/links/${after.links[0].id}/revoke`, { reissue: "0" }, ana.cookie)).status).toBe(303);
    expect(await (await page(`/a/${made.id}`, ana.cookie)).text()).toContain("No public link");
    expect((await post(`/a/${made.id}/links`, { expires_at: "", password: "" }, ana.cookie)).status).toBe(303);
    expect((await linksOf(ana, made.id)).links[0].state).toBe("live");
  });
});

describe("a database a person has not migrated to 0013 yet", () => {
  test("opens public pages by their id as before, says links are not enabled, and takes the migration without a step between", async () => {
    env = buildEnv({}, "0013");
    const ana = await person("ana@string.example", "team");
    const made = await tool(ana.key, "publish_artifact", { title: "Old", html: "<p>old</p>", visibility: "public" });
    expect(made.public_url).toBe(`${APP}/a/${made.id}`);
    expect((await tool(ana.key, "publish_artifact", { title: "Hidden", html: "x" })).public_url).toBeNull();
    const anonymous = await page(`/a/${made.id}`);
    expect(anonymous.status).toBe(200);
    expect(await (await page(frameIn(await anonymous.text()) ?? "")).text()).toBe(asServed("<p>old</p>"));
    for (const [name, args] of [
      ["list_share_links", { artifact_id: made.id }],
      ["create_share_link", { artifact_id: made.id }],
      ["update_share_link", { link_id: "lnk_any", password: "" }],
      ["revoke_share_link", { link_id: "lnk_any" }]
    ] as const) {
      expect(await refusal(ana.key, name, args)).toBe(NOT_ENABLED);
    }
    expect((await rest(ana.key, "GET", `/api/v1/artifacts/${made.id}/links`)).status).toBe(503);
    expect((await page(`/s/${"A".repeat(22)}`)).status).toBe(404);
    expect(await (await page(`/a/${made.id}`, ana.cookie)).text()).not.toContain("Links</summary>");

    await applyMigrationTo(env.STORE, "0013_share_links.sql");
    // Published as public before links existed: it has none, and keeps opening by its id.
    expect((await tool(ana.key, "read_artifact", { artifact_id: made.id })).public_url).toBe(`${APP}/a/${made.id}`);
    expect(await linksOf(ana, made.id)).toMatchObject({ public_mode: "id", links: [] });
    const link = await tool(ana.key, "create_share_link", { artifact_id: made.id });
    expect((await tool(ana.key, "read_artifact", { artifact_id: made.id })).public_url).toBe(link.url);
    expect((await page(`/a/${made.id}`)).status).toBe(200);
    await tool(ana.key, "revoke_share_link", { link_id: link.id, reissue: true });
    expect((await page(`/a/${made.id}`)).status).toBe(302);
  });
});

describe("a use limit", () => {
  test("a single-use link opens once: that browser keeps the page and its files for a day, and any other gets a 410 that names nothing", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana, "Partner terms");
    const link = await tool(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient A", max_uses: 1 });
    expect(link).toMatchObject({ label: "Recipient A", max_uses: 1, uses: 0, state: "live", password: false, public_mode: "link" });
    expect(link.url).toMatch(LINK_URL);

    // A link preview or a mail scanner fetches the address, and spends nothing.
    for (let fetch = 0; fetch < 3; fetch++) {
      const asked = await page(link.url);
      expect(asked.status).toBe(200);
      const text = await asked.text();
      expect(text).toContain("<h1>Open the shared page</h1>");
      expect(text).toContain("This link opens one more time; this browser then keeps the page for a day.");
      for (const leak of ["Partner terms", made.id, "/t/", CONTENT]) expect(text).not.toContain(leak);
    }
    expect((await linksOf(ana, made.id)).links[0]).toMatchObject({ id: link.id, uses: 0 });

    const browser = await openOnce(link.url);
    const frame = frameIn(browser.html) ?? "";
    expect(await (await page(frame)).text()).toBe(asServed("<p>revenue 42</p>"));
    // Its reloads and the page's files spend nothing more.
    expect(frameIn(await (await page(link.url, browser.cookies)).text())).not.toBeNull();
    expect((await page(frame)).status).toBe(200);
    expect(await linkIn(ana, made.id, link.id)).toMatchObject({ uses: 1, max_uses: 1, state: "used_up" });

    for (const visit of [await page(link.url), await post(link.url, {}), await page(`${link.url}/report`)]) {
      expect(visit.status).toBe(410);
      const text = await visit.text();
      expect(text).toContain(GONE);
      for (const leak of ["Partner terms", made.id, "/t/", CONTENT]) expect(text).not.toContain(leak);
    }
    expect((await events("link.use")).map((event) => [event.actor_id, event.detail])).toEqual([
      ["svc_system", { link_id: link.id, uses: 1, max_uses: 1, label: "Recipient A", visitor: "anonymous" }]
    ]);
    // Anyone can ask for a dead link as often as they like, so a minute's refusals log once.
    expect((await events("link.denied")).map((event) => event.detail)).toEqual([
      { result: "denied", deny_reason: "The link was used up", status: 410, link_id: link.id, visitor: "anonymous" }
    ]);

    // A higher limit opens it for one more browser.
    expect(await tool(ana.key, "update_share_link", { link_id: link.id, max_uses: 2 })).toMatchObject({ state: "live", max_uses: 2 });
    expect(await (await page(link.url)).text()).toContain("This link opens one more time");
  });

  test("opens racing for a link's last uses spend no more than it has", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    const link = await tool(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient A", max_uses: 3 });
    const statuses = await Promise.all(Array.from({ length: 12 }, () => post(link.url, {}).then((response) => response.status)));
    expect(statuses.filter((status) => status === 303)).toHaveLength(3);
    expect(statuses.filter((status) => status === 410)).toHaveLength(9);
    expect(await linkIn(ana, made.id, link.id)).toMatchObject({ uses: 3, state: "used_up" });
    expect(await events("link.use")).toHaveLength(3);
  });

  test("with a password, only the right one spends the use, and the browser holding it types it again, spending nothing, once its hour is up", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana, "Board deck");
    const link = await tool(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient A", max_uses: 1, password: "correct horse" });
    const asked = await (await page(link.url)).text();
    expect(asked).toContain("This page needs a password");
    expect(asked).toContain("This link opens one more time; this browser then keeps the page for a day.");
    expect((await post(link.url, { password: "wrong horse" })).status).toBe(403);
    expect((await linksOf(ana, made.id)).links[0].uses).toBe(0);

    const right = await post(link.url, { password: "correct horse" });
    expect(right.status).toBe(303);
    const [pass, use] = right.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);
    expect([pass.split("=")[0], use.split("=")[0]]).toEqual(["__Secure-artifacts_link", "__Secure-artifacts_use"]);
    expect(frameIn(await (await page(link.url, `${pass}; ${use}`)).text())).not.toBeNull();
    expect((await page(link.url)).status).toBe(410);

    const again = await (await page(link.url, use)).text();
    expect(again).toContain("Whoever shared this link protected it with a password.");
    const passed = await post(link.url, { password: "correct horse" }, use);
    expect(passed.headers.getSetCookie().map((cookie) => cookie.split("=")[0])).toEqual(["__Secure-artifacts_link"]);
    expect(frameIn(await (await page(link.url, `${use}; ${cookiesOf(passed)}`)).text())).not.toBeNull();
    expect((await linkIn(ana, made.id, link.id)).uses).toBe(1);
  });

  test("revoking a used-up link shuts out the browser that spent its use too", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    const link = await tool(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient A", max_uses: 1 });
    const browser = await openOnce(link.url);
    const frame = frameIn(browser.html) ?? "";
    expect((await page(link.url, browser.cookies)).status).toBe(200);
    await tool(ana.key, "revoke_share_link", { link_id: link.id });
    const gone = await page(link.url, browser.cookies);
    expect(gone.status).toBe(410);
    expect(await gone.text()).toContain(GONE);
    expect((await page(frame)).status).toBe(404);
  });

  test.each([null, "Recipient A"])("an unlimited link labelled %s counts every browser's use and logs at most one a minute", async (label) => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    const link = label === null
      ? (await linksOf(ana, made.id)).links[0]
      : await tool(ana.key, "create_share_link", { artifact_id: made.id, label });
    for (let browser = 0; browser < 3; browser++) expect((await page(link.url)).status).toBe(200);
    expect((await linkIn(ana, made.id, link.id)).uses).toBe(3);
    expect((await events("link.use")).map((event) => event.detail)).toEqual([
      { link_id: link.id, uses: 1, ...(label ? { label } : {}), visitor: "anonymous" }
    ]);
    await env.STORE.run("UPDATE events SET at = ? WHERE action = ? AND artifact_id = ?", [new Date(Date.now() - 61_000).toISOString(), "link.use", made.id]);
    expect((await page(link.url)).status).toBe(200);
    expect((await linkIn(ana, made.id, link.id)).uses).toBe(4);
    expect((await events("link.use")).map((event) => event.detail.uses)).toEqual([1, 4]);
  });

  test("a signed-in visitor's use is recorded as them", async () => {
    const ana = await person("ana@string.example", "team");
    const cara = await person("cara@example.com", null);
    const made = await publicPage(ana);
    const link = await tool(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient A", max_uses: 1 });
    await openOnce(link.url, {}, cara.cookie);
    expect((await events("link.use")).map((event) => [event.actor_id, event.detail])).toEqual([
      [cara.id, { link_id: link.id, uses: 1, max_uses: 1, label: "Recipient A", surface: "browser" }]
    ]);
  });
});

describe("several links on one page", () => {
  test("each recipient gets a link of its own; revoking one stops it and the page it opened, and leaves the others", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana, "Pricing");
    const alpha = await tool(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient A", password: "alpha secret" });
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    const beta = await tool(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient B", max_uses: 2, expires_at: tomorrow });
    const listed = await linksOf(ana, made.id);
    expect(listed.links.map((link: { label: string | null; state: string }) => [link.label, link.state])).toEqual([
      ["Recipient B", "live"],
      ["Recipient A", "live"],
      [null, "live"]
    ]);
    // The public link stays the one public_url gives everyone who can read the page.
    expect(listed.public_url).toBe(made.public_url);
    expect((await tool(ana.key, "read_artifact", { artifact_id: made.id })).public_url).toBe(made.public_url);

    const frames = {
      alpha: frameIn((await openOnce(alpha.url, { password: "alpha secret" })).html) ?? "",
      beta: frameIn((await openOnce(beta.url)).html) ?? "",
      public: frameIn(await (await page(made.public_url)).text()) ?? ""
    };
    for (const frame of Object.values(frames)) expect((await page(frame)).status).toBe(200);

    await tool(ana.key, "revoke_share_link", { link_id: alpha.id });
    expect((await page(alpha.url)).status).toBe(410);
    expect((await page(frames.alpha)).status).toBe(404);
    expect((await page(frames.beta)).status).toBe(200);
    expect((await page(frames.public)).status).toBe(200);

    // An expiry stops the page its link opened at the minute it names, and only that one.
    await env.STORE.run("UPDATE share_links SET expires_at = ? WHERE id = ?", [new Date(Date.now() - 1000).toISOString(), beta.id]);
    expect((await page(frames.beta)).status).toBe(404);
    expect((await page(frames.public)).status).toBe(200);
  });

  test("reissuing a recipient's link keeps its label, password, limit and expiry, with every use unspent", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    const later = new Date(Date.now() + 86_400_000).toISOString();
    const link = await tool(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient A", max_uses: 1, password: "correct horse", expires_at: later });
    await openOnce(link.url, { password: "correct horse" });
    const { reissued } = await tool(ana.key, "revoke_share_link", { link_id: link.id, reissue: true });
    expect(reissued).toMatchObject({ label: "Recipient A", max_uses: 1, uses: 0, password: true, expires_at: later, state: "live" });
    const states = new Map((await linksOf(ana, made.id)).links.map((entry: { id: string; state: string }) => [entry.id, entry.state]));
    expect([states.get(reissued.id), states.get(link.id)]).toEqual(["live", "revoked"]);
    expect((await events("link.create")).at(-1)?.detail).toMatchObject({ link_id: reissued.id, label: "Recipient A", max_uses: 1, password: true, replaces: link.id });
    expect(await (await page(reissued.url)).text()).toContain("This page needs a password");
  });

  test("only the page's admins see a recipient's link, and renaming it is theirs too", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const made = await publicPage(ana);
    const link = await tool(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient A" });
    // A label alone protects nothing, so the page's own address stays open.
    expect(link).toMatchObject({ public_mode: "id", password: false, max_uses: null });
    const seen = await tool(ben.key, "read_artifact", { artifact_id: made.id });
    expect(seen.public_url).toBe(made.public_url);
    expect(JSON.stringify(seen)).not.toContain(link.url);
    expect(await refusal(ben.key, "list_share_links", { artifact_id: made.id })).toBe("Managing the links of this artifact needs the admin role, and you have viewer");

    expect(await tool(ana.key, "update_share_link", { link_id: link.id, label: "  Recipient B  " })).toMatchObject({ label: "Recipient B" });
    expect((await events("link.update")).at(-1)?.detail).toMatchObject({ link_id: link.id, label: "Recipient B" });
    const publicLink = (await linksOf(ana, made.id)).links.find((entry: { label: string | null }) => entry.label === null);
    expect(await refusal(ana.key, "update_share_link", { link_id: publicLink.id, label: "Recipient C" })).toBe(
      "The public link has no label; make a recipient a link of its own with create_share_link and a label"
    );
    for (const label of ["", " ", "x".repeat(61), "line\nbreak"]) {
      expect(await refusal(ana.key, "update_share_link", { link_id: link.id, label })).toBe("label must be 1 to 60 characters, with no control characters");
    }
    expect(await refusal(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient C", max_uses: 10_001 })).toBe(
      "max_uses must be a whole number from 1 to 10000, or 0 for no limit"
    );

    // With the public link revoked, nothing opens the page for everyone, while the recipient's link still opens it for its holder.
    await tool(ana.key, "revoke_share_link", { link_id: publicLink.id });
    expect((await tool(ben.key, "read_artifact", { artifact_id: made.id })).public_url).toBeNull();
    expect((await page(link.url)).status).toBe(200);
  });

  test("a page holds up to 50 live links, counting only those that still open", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    // 49 recipients' links beside the public link.
    for (let index = 0; index < 49; index++) {
      await env.STORE.run("INSERT INTO share_links (id, artifact_id, token_hash, created_by, created_at, label) VALUES (?, ?, ?, ?, ?, ?)", [
        `lnk_cap${index}`,
        made.id,
        `digest_${index}`,
        ana.id,
        NOW(),
        `Recipient ${index}`
      ]);
    }
    expect(await refusal(ana.key, "create_share_link", { artifact_id: made.id, label: "One too many", password: "correct horse" })).toBe(
      "This artifact has 50 live links, the most it may have; revoke one first"
    );
    // Turned away, it neither recorded a link nor closed the page's own address.
    expect(await events("link.create")).toHaveLength(1);
    expect((await linksOf(ana, made.id)).public_mode).toBe("id");
    await env.STORE.run("UPDATE share_links SET max_uses = 1, uses = 1 WHERE id = 'lnk_cap0'");
    // Two makes at once for the one place left: the write counts the live links itself, so only one gets it.
    const raced = await Promise.all(["Recipient X", "Recipient Y"].map((label) => callTool(ana.key, "create_share_link", { artifact_id: made.id, label })));
    expect(raced.map((result) => result.isError ?? false).sort()).toEqual([false, true]);
    expect((await linksOf(ana, made.id)).links.filter((link: { state: string }) => link.state === "live")).toHaveLength(50);
    expect(await events("link.create")).toHaveLength(2);

    // Reissuing a used-up link would add one more live link, so at the cap it changes nothing; a live one swaps in place.
    expect(await refusal(ana.key, "revoke_share_link", { link_id: "lnk_cap0", reissue: true })).toBe("This artifact has 50 live links, the most it may have; revoke one first");
    expect(await env.STORE.first<{ revoked_at: string | null }>("SELECT revoked_at FROM share_links WHERE id = 'lnk_cap0'")).toEqual({ revoked_at: null });
    expect(await events("link.revoke")).toHaveLength(0);
    const { reissued } = await tool(ana.key, "revoke_share_link", { link_id: "lnk_cap1", reissue: true });
    expect(reissued).toMatchObject({ label: "Recipient 1", state: "live" });
    expect((await linksOf(ana, made.id)).links.filter((link: { state: string }) => link.state === "live")).toHaveLength(50);
  });

  test("lists every live link first, however many used-up ones there are", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    const recipient = await tool(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient A" });
    for (let index = 0; index < 110; index++) {
      await env.STORE.run("INSERT INTO share_links (id, artifact_id, token_hash, created_by, created_at, label, max_uses, uses) VALUES (?, ?, ?, ?, ?, ?, 1, 1)", [
        `lnk_spent${index}`,
        made.id,
        `digest_spent${index}`,
        ana.id,
        new Date(Date.now() + 1000 + index).toISOString(),
        `Spent ${index}`
      ]);
    }
    const { links } = await linksOf(ana, made.id);
    expect(links).toHaveLength(100);
    expect(links.slice(0, 2).map((link: { id: string; state: string }) => [link.id, link.state])).toEqual([
      [recipient.id, "live"],
      [(await env.STORE.first<{ id: string }>("SELECT id FROM share_links WHERE artifact_id = ? AND label IS NULL", [made.id]))?.id, "live"]
    ]);
    expect(await (await page(`/a/${made.id}`, ana.cookie)).text()).not.toContain("No public link");
  });
});

describe("a protected link", () => {
  test("closes the page's own address to people with no role on it, so its password, expiry or use limit holds", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const cara = await person("cara@example.com", null);
    const protections: [string, Record<string, unknown>][] = [
      ["a password", { password: "correct horse" }],
      ["an expiry", { expires_at: new Date(Date.now() + 86_400_000).toISOString() }],
      ["a use limit", { max_uses: 5 }]
    ];
    for (const [kind, protection] of protections) {
      const made = await publicPage(ana, `Protected by ${kind}`);
      expect((await page(`/a/${made.id}`)).status).toBe(200);
      const link = await tool(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient A", ...protection });
      expect({ kind, public_mode: link.public_mode }).toEqual({ kind, public_mode: "link" });
      expect((await page(`/a/${made.id}`)).status).toBe(302);
      expect((await page(`/a/${made.id}`, cara.cookie)).status).toBe(404);
      expect(await refusal(cara.key, "read_artifact", { artifact_id: made.id })).toBe(NO_SUCH_ARTIFACT);
      expect((await page(`/a/${made.id}`, ana.cookie)).status).toBe(200);
      expect((await page(`/a/${made.id}`, ben.cookie)).status).toBe(200);
      expect((await events("link.create")).at(-1)?.detail).toMatchObject({ link_id: link.id, public_mode: "link" });
    }

    // So does protecting the public link, and the event says so.
    const made = await publicPage(ana, "Protected later");
    const [publicLink] = (await linksOf(ana, made.id)).links;
    expect(await tool(ana.key, "update_share_link", { link_id: publicLink.id, max_uses: 10 })).toMatchObject({ max_uses: 10, public_mode: "link" });
    expect((await page(`/a/${made.id}`)).status).toBe(302);
    expect((await events("link.update")).at(-1)?.detail).toMatchObject({ link_id: publicLink.id, max_uses: 10, public_mode: "link" });
  });
});

describe("a generated password", () => {
  test("comes back once, apart from the link, and is never stored, listed or logged", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    const result = await callTool(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient A", max_uses: 3, generate_password: true });
    const link = result.structuredContent;
    const password: string = link.generated_password;
    expect(password).toMatch(GENERATED);
    expect(link).toMatchObject({ password: true, label: "Recipient A", public_mode: "link" });
    expect(result.content[0].text).toEndWith("The password is shown only this once: send generated_password to the recipient apart from url, such as in another message.");

    const everywhere = JSON.stringify([await linksOf(ana, made.id), await env.STORE.query("SELECT * FROM share_links"), await env.STORE.query("SELECT * FROM events")]);
    expect(everywhere).not.toContain(password);
    expect((await events("link.create")).at(-1)?.detail).toMatchObject({ link_id: link.id, password: true, generated: true });
    expect((await linksOf(ana, made.id)).links[0]).not.toHaveProperty("generated_password");

    expect((await post(link.url, { password })).status).toBe(303);
    const changed = await tool(ana.key, "update_share_link", { link_id: link.id, generate_password: true });
    expect(changed.generated_password).toMatch(GENERATED);
    expect(changed.generated_password).not.toBe(password);
    expect((await events("link.update")).at(-1)?.detail).toMatchObject({ link_id: link.id, password: "changed", generated: true });
    expect((await post(link.url, { password })).status).toBe(403);
    expect((await post(link.url, { password: changed.generated_password })).status).toBe(303);
    expect(JSON.stringify(await env.STORE.query("SELECT * FROM events"))).not.toContain(changed.generated_password);

    expect(await refusal(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient B", password: "my own words", generate_password: true })).toBe(
      "Give password or generate_password, not both"
    );
  });
});

describe("the frame a link's page hands out", () => {
  test("is bound to that link: another link's revoke leaves it, and it reads nothing else", async () => {
    const ana = await person("ana@string.example", "team");
    const config = assertConfig(env);
    const made = await publicPage(ana);
    const other = await publicPage(ana, "Other");
    const link = await tool(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient A", max_uses: 1 });
    await tool(ana.key, "create_share_link", { artifact_id: other.id, label: "Recipient A", max_uses: 1 });
    const frame = frameIn((await openOnce(link.url)).html) ?? "";
    expect(frame.startsWith(`${CONTENT}/t/${made.id}.1.${link.id}.`)).toBe(true);
    // A token naming this link reads no other page, which opens only through its own links.
    const elsewhere = contentURL(config, await mintViewToken(config, { artifactID: other.id, version: 1, viewerID: null, linkID: link.id }));
    expect((await page(elsewhere)).status).toBe(404);

    // One minted before links were bound reads a page that opens only through its links while its public link is live.
    const unbound = contentURL(config, await mintViewToken(config, { artifactID: made.id, version: 1, viewerID: null }));
    expect((await page(unbound)).status).toBe(200);
    await tool(ana.key, "revoke_share_link", { link_id: (await linksOf(ana, made.id)).links.find((entry: { label: string | null }) => entry.label === null).id });
    expect((await page(unbound)).status).toBe(404);
    expect((await page(frame)).status).toBe(200);
  });
});

describe("the Links panel for recipients", () => {
  test("makes a recipient's link with a password shown once, apart from the link, with its own copy button", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    const panel = await (await page(`/a/${made.id}`, ana.cookie)).text();
    expect(panel).toContain("<strong>New recipient link</strong>");
    expect(panel).toContain('<input type="radio" name="password_mode" value="generate" checked> Generate');

    const created = await post(`/a/${made.id}/links`, { label: "Recipient A", expires_at: "", max_uses: "1", password_mode: "generate", password: "" }, ana.cookie);
    expect(created.status).toBe(200);
    expect(created.headers.get("cache-control")).toBe("private, no-store");
    const shown = await created.text();
    const password = shown.match(/id="link-password" readonly value="([^"]+)"/)?.[1] ?? "";
    expect(password).toMatch(GENERATED);
    expect(shown).toContain('<details class="menu" open><summary class="button">Links</summary>');
    expect(shown).toContain('<strong>Password for “Recipient A”</strong> <span class="small muted">Shown once. Send it apart from the link.</span>');
    expect(shown).toContain('<button type="button" data-copy="link-password" hidden>Copy</button>');
    const [recipient] = (await linksOf(ana, made.id)).links;
    expect(recipient).toMatchObject({ label: "Recipient A", max_uses: 1, password: true });
    expect(shown).toContain(`<button type="button" data-copy="link-${recipient.id}" hidden>Copy</button>`);
    expect(shown).toContain("used 0 of 1");
    expect(await (await page(`/a/${made.id}`, ana.cookie)).text()).not.toContain(password);
    expect((await post(recipient.url, { password })).status).toBe(303);

    const base = `/a/${made.id}/links/${recipient.id}`;
    expect((await post(`${base}/uses`, { max_uses: "3" }, ana.cookie)).status).toBe(303);
    expect((await linksOf(ana, made.id)).links[0].max_uses).toBe(3);
    expect((await post(`${base}/uses`, { max_uses: "many" }, ana.cookie)).status).toBe(400);
    expect((await post(`${base}/uses`, { max_uses: "" }, ana.cookie)).status).toBe(303);
    expect((await linksOf(ana, made.id)).links[0].max_uses).toBeNull();
    const regenerated = await post(`${base}/password`, { generate: "1", password: "" }, ana.cookie);
    expect(regenerated.status).toBe(200);
    expect((await regenerated.text()).match(/id="link-password" readonly value="([^"]+)"/)?.[1]).toMatch(GENERATED);
    // A typed password wins over Generate, and None makes a link with no password.
    expect((await post(`/a/${made.id}/links`, { label: "Recipient B", password_mode: "generate", password: "typed words", max_uses: "1" }, ana.cookie)).status).toBe(303);
    expect((await linksOf(ana, made.id)).links[0]).toMatchObject({ label: "Recipient B", password: true, max_uses: 1 });
    expect((await events("link.create")).at(-1)?.detail).not.toHaveProperty("generated");
    expect((await post(`/a/${made.id}/links`, { label: "Recipient C", password_mode: "none", max_uses: "" }, ana.cookie)).status).toBe(303);
    expect((await linksOf(ana, made.id)).links[0]).toMatchObject({ label: "Recipient C", password: false, max_uses: null });
  });
});

describe("the REST routes for recipients", () => {
  test("take a label, a use limit and generate_password, and change the limit", async () => {
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    const created = await rest(ana.key, "POST", `/api/v1/artifacts/${made.id}/links`, { label: "Recipient A", max_uses: 1, generate_password: true });
    expect(created.status).toBe(201);
    const link = (await created.json()) as any;
    expect(link).toMatchObject({ label: "Recipient A", max_uses: 1, password: true, public_mode: "link" });
    expect(link.generated_password).toMatch(GENERATED);
    const patched = await rest(ana.key, "PATCH", `/api/v1/artifacts/${made.id}/links/${link.id}`, { max_uses: 0 });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ id: link.id, max_uses: null });
  });
});

describe("a database a person has not migrated to 0027 yet", () => {
  test("keeps one link a page and says labels and use limits are not enabled, while generated passwords, protection, uses and bound frames work", async () => {
    env = buildEnv({}, "0027_link_limits.sql");
    const ana = await person("ana@string.example", "team");
    const made = await publicPage(ana);
    const [link] = (await linksOf(ana, made.id)).links;
    expect(link).toMatchObject({ label: null, max_uses: null, state: "live" });
    for (const [name, args] of [
      ["create_share_link", { artifact_id: made.id, label: "Recipient A" }],
      ["create_share_link", { artifact_id: made.id, max_uses: 1 }],
      ["update_share_link", { link_id: link.id, max_uses: 1 }],
      ["update_share_link", { link_id: link.id, label: "Recipient A" }]
    ] as const) {
      expect(await refusal(ana.key, name, args)).toBe(LIMITS_NOT_ENABLED);
    }
    expect(await refusal(ana.key, "create_share_link", { artifact_id: made.id })).toBe(
      "This artifact has a live link already: change it with update_share_link, or replace it with revoke_share_link and reissue"
    );
    const panel = await (await page(`/a/${made.id}`, ana.cookie)).text();
    expect(panel).toContain("Links</summary>");
    expect(panel).not.toContain("New recipient link");
    expect(panel).not.toContain("Set uses");

    const changed = await tool(ana.key, "update_share_link", { link_id: link.id, generate_password: true });
    expect(changed).toMatchObject({ password: true, public_mode: "link" });
    expect(changed.generated_password).toMatch(GENERATED);
    expect((await page(`/a/${made.id}`)).status).toBe(302);
    const browser = await openOnce(made.public_url, { password: changed.generated_password });
    const frame = frameIn(browser.html) ?? "";
    expect((await page(frame)).status).toBe(200);
    expect(frameIn(await (await page(made.public_url, browser.cookies)).text())).not.toBeNull();
    expect((await events("link.use")).map((event) => event.detail)).toEqual([{ link_id: link.id, uses: 1, visitor: "anonymous" }]);
    await tool(ana.key, "revoke_share_link", { link_id: link.id });
    expect((await page(frame)).status).toBe(404);

    await applyMigrationTo(env.STORE, "0027_link_limits.sql");
    expect(await tool(ana.key, "create_share_link", { artifact_id: made.id, label: "Recipient A", max_uses: 1 })).toMatchObject({ label: "Recipient A", max_uses: 1, state: "live" });
    expect((await tool(ana.key, "create_share_link", { artifact_id: made.id })).label).toBeNull();
    expect((await linksOf(ana, made.id)).links.filter((entry: { state: string }) => entry.state === "live")).toHaveLength(2);
  });
});
