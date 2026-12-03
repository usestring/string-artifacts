import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig, TEAM } from "./config";
import { mintViewToken } from "./content";
import { createSession, mintKey, recordSignIn } from "./identity";
import { runJobs } from "./jobs";
import { PURGE_TRASH } from "./purge";
import { BrowserGone } from "./renderer";
import { APP, buildEnv, CONTENT, FakeContext } from "./testing/fakes";
import { asServed } from "./testing/pages";
import { fakeRenderer, FakeSlack } from "./testing/fake_services";
import { RENDER_THUMBNAILS, renderThumbnails, signedThumbnailURL, thumbnailOf } from "./thumbnails";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
let browser: ReturnType<typeof fakeRenderer>;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();
const MINUTE = 60_000;
const PAGE = "<!doctype html><title>Q4</title><h1>Q4 numbers</h1>";

type Person = { id: string; email: string; cookie: string; key: string };

beforeEach(() => {
  browser = fakeRenderer();
  env = buildEnv({ RENDERER: browser.open });
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null = TEAM.id): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, email, cookie, key: secret };
}

async function tool(secret: string, name: string, args: Record<string, unknown>): Promise<any> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  const { result } = (await response.json()) as { result: { isError?: boolean; structuredContent: any; content: { text: string }[] } };
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

const open = (url: string, cookie?: string) => send(new Request(url.startsWith("http") ? url : `${APP}${url}`, { headers: cookie ? { cookie } : {} }));
const render = (now = new Date()) => renderThumbnails(assertConfig(env), now, Date.now() + 30_000);
const rows = () => env.STORE.query<{ artifact_id: string; version: number; status: string; attempts: number; error: string | null }>(
  "SELECT artifact_id, version, status, attempts, error FROM thumbnails ORDER BY artifact_id, version"
);
const publish = (owner: Person, visibility: "private" | "org" | "public", title = "Q4 numbers") => tool(owner.key, "publish_artifact", { title, html: PAGE, visibility });

describe("rendering", () => {
  test("pictures each live artifact's current version once, in the content host's sandboxed page, as its owner reads it", async () => {
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "private");
    expect(await render()).toEqual({ due: 1, rendered: 1, failed: 0 });
    expect(await render()).toEqual({ due: 0, rendered: 0, failed: 0 });
    expect(browser.state).toEqual({ opened: 1, closed: 1, fail: null });
    expect(await rows()).toEqual([{ artifact_id: id, version: 1, status: "ready", attempts: 1, error: null }]);

    const [{ url, size }] = browser.rendered;
    expect(size).toEqual({ width: 1200, height: 630 });
    expect(url.startsWith(`${CONTENT}/shot/`)).toBe(true);
    const shot = await open(url);
    expect(shot.status).toBe(200);
    expect(shot.headers.get("content-security-policy")).toBe(`default-src 'none'; style-src 'unsafe-inline'; frame-src ${CONTENT}; frame-ancestors 'none'; form-action 'none'; base-uri 'none'`);
    const wrapper = await shot.text();
    const frame = wrapper.match(/<iframe src="([^"]+)" sandbox="allow-scripts"><\/iframe>/)?.[1].replace(/&amp;/g, "&");
    expect(frame).toBe(`${CONTENT}/t/${url.slice(`${CONTENT}/shot/`.length)}/index.html`);
    expect(wrapper).not.toContain("allow-same-origin");

    // The frame is the page as published with only its storage script, under the content sandbox, and only the content host may frame it.
    const page = await open(frame!);
    expect(page.status).toBe(200);
    expect(await page.text()).toBe(asServed(PAGE, ""));
    const policy = page.headers.get("content-security-policy")!;
    expect(policy).toStartWith("sandbox allow-scripts ");
    expect(policy).not.toContain("allow-same-origin");
    expect(policy).toContain(`; frame-ancestors ${CONTENT};`);

    await tool(ana.key, "publish_artifact", { artifact_id: id, html: "<h1>v2</h1>" });
    expect(await render()).toEqual({ due: 1, rendered: 1, failed: 0 });
    expect((await rows()).map((row) => row.version)).toEqual([1, 2]);
  });

  test("a viewer's token opens no renderer's page, a render token lasts ten minutes, and a deleted page is not rendered", async () => {
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "private");
    const config = assertConfig(env);
    const viewerToken = await mintViewToken(config, { artifactID: id, version: 1, viewerID: ana.id });
    expect((await open(`${CONTENT}/shot/${viewerToken}`)).status).toBe(404);
    const stale = await mintViewToken(config, { artifactID: id, version: 1, viewerID: ana.id, render: true }, Date.now() - 11 * MINUTE);
    expect((await open(`${CONTENT}/shot/${stale}`)).status).toBe(404);
    const fresh = await mintViewToken(config, { artifactID: id, version: 1, viewerID: ana.id, render: true }, Date.now() - 9 * MINUTE);
    expect((await open(`${CONTENT}/shot/${fresh}`)).status).toBe(200);

    await tool(ana.key, "delete_artifact", { artifact_id: id });
    expect((await open(`${CONTENT}/shot/${fresh}`)).status).toBe(410);
    expect(await render()).toEqual({ due: 0, rendered: 0, failed: 0 });
    expect(browser.state.opened).toBe(0);
  });

  test("a version that cannot be rendered is tried again an hour on, three times in all", async () => {
    const ana = await person("ana@string.example");
    await publish(ana, "org");
    browser.state.fail = new Error("The page answered 500");
    expect(await render()).toEqual({ due: 1, rendered: 0, failed: 1 });
    expect(await rows()).toMatchObject([{ status: "failed", attempts: 1, error: "The page answered 500" }]);
    expect(await render()).toEqual({ due: 0, rendered: 0, failed: 0 });
    const later = (minutes: number) => new Date(Date.now() + minutes * MINUTE);
    expect(await render(later(61))).toEqual({ due: 1, rendered: 0, failed: 1 });
    browser.state.fail = null;
    // The third try is the last; after it nothing is tried again, rendered or not.
    expect(await render(later(61))).toEqual({ due: 1, rendered: 1, failed: 0 });
    expect(await rows()).toMatchObject([{ status: "ready", attempts: 3, error: null }]);
  });

  test("a browser that goes away costs the page no try, and ends the run", async () => {
    const ana = await person("ana@string.example");
    await publish(ana, "org", "One");
    await publish(ana, "org", "Two");
    browser.state.fail = new BrowserGone("The browser closed the connection");
    expect(await render()).toEqual({ due: 2, rendered: 0, failed: 1 });
    expect(browser.rendered).toHaveLength(1);
    expect(await rows()).toMatchObject([{ status: "failed", attempts: 0, error: "The browser closed the connection" }]);
    browser.state.fail = null;
    expect(await render(new Date(Date.now() + 61 * MINUTE))).toEqual({ due: 2, rendered: 2, failed: 0 });
  });

  test("a run starts no picture it has too little time left for, and a disabled owner's pages wait for another owner", async () => {
    const ana = await person("ana@string.example");
    const maya = await person("maya@string.example");
    await publish(ana, "org");
    expect(await renderThumbnails(assertConfig(env), new Date(), Date.now() + 1_000)).toEqual({ due: 1, rendered: 0, failed: 0 });
    expect(browser.state.opened).toBe(0);
    await env.STORE.run("UPDATE principals SET disabled_at = ? WHERE id = ?", [NOW(), ana.id]);
    expect(await render()).toEqual({ due: 0, rendered: 0, failed: 0 });
    await env.STORE.run("UPDATE artifacts SET owner_id = ?", [maya.id]);
    expect(await render()).toEqual({ due: 1, rendered: 1, failed: 0 });
  });

  test("runs at the same moment render each version once", async () => {
    const ana = await person("ana@string.example");
    await publish(ana, "org", "One");
    await publish(ana, "org", "Two");
    const results = await Promise.all([render(), render()]);
    expect(results.reduce((sum, result) => sum + Number(result.rendered), 0)).toBe(2);
    expect(browser.rendered).toHaveLength(2);
  });

  test("skips without a browser, and before migration 0024", async () => {
    env = buildEnv();
    expect(await runJobs(assertConfig(env), new Date(), [RENDER_THUMBNAILS])).toEqual({ "render-thumbnails": { skipped: "no browser: bind BROWSER or set BROWSER_URL" } });
    env = buildEnv({ RENDERER: browser.open }, "0024_notifications.sql");
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "public");
    expect(await render()).toEqual({ skipped: "thumbnails wait for migration 0024_notifications.sql" });
    const gallery = await open("/", ana.cookie);
    expect(gallery.status).toBe(200);
    expect(await gallery.text()).not.toContain("/thumbnail");
    expect((await open(`/a/${id}/thumbnail`)).status).toBe(404);
  });
});

describe("serving", () => {
  test("the gallery shows each card's picture, which only those who may open the page get", async () => {
    const ana = await person("ana@string.example");
    const ben = await person("ben@example.com", null);
    const { id } = await publish(ana, "private");
    await render();
    const gallery = await (await open("/", ana.cookie)).text();
    expect(gallery).toContain(`<img src="/a/${id}/thumbnail?v=1" alt="" loading="lazy" width="1200" height="630">`);

    const mine = await open(`/a/${id}/thumbnail?v=1`, ana.cookie);
    expect(mine.status).toBe(200);
    expect(mine.headers.get("content-type")).toBe("image/jpeg");
    expect(mine.headers.get("x-content-type-options")).toBe("nosniff");
    const bytes = new Uint8Array(await mine.arrayBuffer());
    expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]);
    const picture = new TextDecoder().decode(bytes.subarray(4));
    expect(picture).toStartWith("picture ");

    for (const cookie of [ben.cookie, undefined]) {
      const refused = await open(`/a/${id}/thumbnail?v=1`, cookie);
      expect(refused.status).toBe(404);
      expect(await refused.text()).not.toContain(picture);
    }
    // A newer version shows no picture until its own is rendered, since what v1 showed may be gone from v2; v1's
    // picture still goes with v1, to whoever opens that version.
    await tool(ana.key, "publish_artifact", { artifact_id: id, html: "<h1>v2</h1>" });
    expect(await (await open("/", ana.cookie)).text()).not.toContain(`/a/${id}/thumbnail`);
    expect((await open(`/a/${id}/thumbnail?v=2`, ana.cookie)).status).toBe(404);
    expect((await open(`/a/${id}/thumbnail?v=1`, ana.cookie)).status).toBe(200);
    await render();
    expect(await (await open("/", ana.cookie)).text()).toContain(`/a/${id}/thumbnail?v=2"`);
  });

  test("a public page's picture opens for anyone at its address, and through its link while the link previews: live, with nothing to give", async () => {
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "public");
    await render();
    expect((await open(`/a/${id}/thumbnail`)).status).toBe(200);
    const [link] = (await tool(ana.key, "list_share_links", { artifact_id: id })).links;
    const token = String(link.url).split("/s/")[1];
    expect((await open(`/s/${token}/thumbnail`)).status).toBe(200);

    // A link with a password previews to nobody, so its picture shows to nobody, even past the password.
    await tool(ana.key, "update_share_link", { link_id: link.id, password: "open-sesame" });
    expect((await open(`/s/${token}/thumbnail`)).status).toBe(404);
    const passed = await send(
      new Request(`${APP}/s/${token}`, { method: "POST", headers: { origin: APP, "content-type": "application/x-www-form-urlencoded" }, body: "password=open-sesame" })
    );
    const pass = passed.headers.get("set-cookie")!.split(";")[0];
    expect((await open(`/s/${token}/thumbnail`, pass)).status).toBe(404);

    await tool(ana.key, "update_share_link", { link_id: link.id, password: null });
    expect((await open(`/s/${token}/thumbnail`)).status).toBe(200);
    await tool(ana.key, "revoke_share_link", { link_id: link.id });
    expect((await open(`/s/${token}/thumbnail`)).status).toBe(404);
    // Revoking switches the page to opening only through a live link, so its address shows nothing to anyone either.
    expect((await open(`/a/${id}/thumbnail`)).status).toBe(404);
  });

  test("a signed picture link works while the page is org or public in its organization, and never once it is private", async () => {
    env = buildEnv({ RENDERER: browser.open, SLACK_API: new FakeSlack() });
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "org");
    await render();
    const config = assertConfig(env);
    const signed = await signedThumbnailURL(config, id, 1, TEAM.id);
    expect((await open(signed)).status).toBe(200);
    expect((await open(await signedThumbnailURL(config, id, 1, "77"))).status).toBe(404);
    expect((await open(signed.replace(`.${TEAM.id}.`, ".77."))).status).toBe(404);
    expect((await open(await signedThumbnailURL(config, id, 1, TEAM.id, Date.now() - 31 * 86_400_000))).status).toBe(404);

    await tool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "private" });
    expect((await open(signed)).status).toBe(404);
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "public" });
    expect((await open(signed)).status).toBe(200);
    // It stops when the server no longer has a Slack app.
    const unbound = env;
    env = { ...unbound, SLACK_API: undefined };
    expect((await open(signed)).status).toBe(404);
    env = unbound;
    await tool(ana.key, "delete_artifact", { artifact_id: id });
    expect((await open(signed)).status).toBe(404);
  });

  test("purging a page removes its pictures with its files", async () => {
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "private");
    await render();
    const config = assertConfig(env);
    const picture = await thumbnailOf(config, id, 1);
    expect(picture?.blob_key).toBe(`artifacts/${id}/thumbnails/1.jpg`);
    await tool(ana.key, "purge_artifact", { artifact_id: id });
    await runJobs(config, new Date(), [PURGE_TRASH]);
    expect(await rows()).toEqual([]);
    expect(await config.blobs.get(picture!.blob_key)).toBeNull();
  });
});
