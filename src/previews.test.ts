import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig, TEAM } from "./config";
import { createSession, mintKey, recordSignIn } from "./identity";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import { fakeRenderer } from "./testing/fake_services";
import { renderThumbnails } from "./thumbnails";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();
const SLACKBOT = "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)";
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

type Person = { id: string; email: string; cookie: string; key: string };
type ToolResult = { isError?: boolean; structuredContent: any; content: { text: string }[] };

beforeEach(() => {
  env = buildEnv({ RENDERER: fakeRenderer().open });
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null = TEAM.id): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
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
  return ((await response.json()) as { result: ToolResult }).result;
}

async function tool(secret: string, name: string, args: Record<string, unknown>): Promise<any> {
  const result = await callTool(secret, name, args);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

const fetchAs = (path: string, agent: string, cookie?: string) =>
  send(new Request(path.startsWith("http") ? path : `${APP}${path}`, { headers: { "user-agent": agent, ...(cookie ? { cookie } : {}) } }));
const publish = (owner: Person, visibility: "private" | "org" | "public", extra: Record<string, unknown> = {}) =>
  tool(owner.key, "publish_artifact", { title: `A ${visibility} page`, description: "Weekly numbers", html: "<h1>Hi</h1>", visibility, ...extra });
const tags = (html: string) => (html.match(/<meta property="og:[^>]+>|<meta name="twitter:card"[^>]+>|<link rel="alternate"[^>]+>/g) ?? []).join("\n");
const tokenOf = (url: string) => url.split("/s/")[1];

describe("Open Graph", () => {
  test("a public page carries its card for whoever fetches it signed out, with its picture once there is one", async () => {
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "public");
    const before = tags(await (await fetchAs(`/a/${id}`, SLACKBOT)).text());
    expect(before).toContain('<meta property="og:title" content="A public page">');
    expect(before).toContain('<meta property="og:description" content="Weekly numbers">');
    expect(before).toContain(`<meta property="og:url" content="${APP}/a/${id}">`);
    expect(before).toContain('<meta name="twitter:card" content="summary">');
    expect(before).not.toContain("og:image");
    expect(before).toContain(`<link rel="alternate" type="application/json+oembed" href="${APP}/oembed?url=${encodeURIComponent(`${APP}/a/${id}`)}&amp;format=json" title="A public page">`);

    await renderThumbnails(assertConfig(env), new Date(), Date.now() + 10_000);
    const after = tags(await (await fetchAs(`/a/${id}`, BROWSER)).text());
    expect(after).toContain(`<meta property="og:image" content="${APP}/a/${id}/thumbnail?v=1">`);
    expect(after).toContain('<meta property="og:image:width" content="1200">');
    expect(after).toContain('<meta name="twitter:card" content="summary_large_image">');
    // A signed-in viewer's page needs no card.
    expect(tags(await (await fetchAs(`/a/${id}`, BROWSER, ana.cookie)).text())).toBe("");
  });

  test("before migration 0024 a public page still carries its card, oEmbed and preview_link answer, all with no picture", async () => {
    env = buildEnv({ RENDERER: fakeRenderer().open }, "0024_notifications.sql");
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "public");
    expect(await renderThumbnails(assertConfig(env), new Date(), Date.now() + 10_000)).toEqual({ skipped: "thumbnails wait for migration 0024_notifications.sql" });
    const card = tags(await (await fetchAs(`/a/${id}`, SLACKBOT)).text());
    expect(card).toContain('<meta property="og:title" content="A public page">');
    expect(card).not.toContain("og:image");
    const oembed = await (await fetchAs(`/oembed?url=${encodeURIComponent(`${APP}/a/${id}`)}`, SLACKBOT)).json();
    expect(oembed).toMatchObject({ type: "link", title: "A public page" });
    expect(oembed).not.toHaveProperty("thumbnail_url");
    expect(await tool(ana.key, "preview_link", { url: `${APP}/a/${id}` })).toMatchObject({ private: false, title: "A public page", thumbnail: null });
  });

  test("a share link with no password carries its card, its picture at the link; one with a password carries none", async () => {
    const ana = await person("ana@string.example");
    const { id, public_url } = await publish(ana, "public");
    await renderThumbnails(assertConfig(env), new Date(), Date.now() + 10_000);
    const token = tokenOf(public_url);
    const card = tags(await (await fetchAs(`/s/${token}`, SLACKBOT)).text());
    expect(card).toContain('<meta property="og:title" content="A public page">');
    expect(card).toContain(`<meta property="og:image" content="${APP}/s/${token}/thumbnail">`);
    const [link] = (await tool(ana.key, "list_share_links", { artifact_id: id })).links;
    await tool(ana.key, "update_share_link", { link_id: link.id, password: "open-sesame" });
    const locked = await (await fetchAs(`/s/${token}`, SLACKBOT)).text();
    expect(tags(locked)).toBe("");
    expect(locked).not.toContain("A public page");

    // A recipient's one-use link previews as nothing and shows its picture to nobody, so no preview stands in for its use.
    const once = await tool(ana.key, "create_share_link", { artifact_id: id, label: "Partner", max_uses: 1 });
    const onceToken = tokenOf(once.url);
    const gate = await (await fetchAs(`/s/${onceToken}`, SLACKBOT)).text();
    expect(tags(gate)).toBe("");
    expect(gate).not.toContain("A public page");
    expect((await fetchAs(`/s/${onceToken}/thumbnail`, BROWSER)).status).toBe(404);
    expect(await tool(ana.key, "preview_link", { url: once.url })).toMatchObject({ private: true, title: "Private artifact", thumbnail: null });
    const oembed = await fetchAs(`/oembed?url=${encodeURIComponent(once.url)}`, SLACKBOT);
    expect(oembed.status).toBe(404);
    expect((await tool(ana.key, "list_share_links", { artifact_id: id })).links.find((each: { id: string }) => each.id === once.id).uses).toBe(0);
  });

  test("a site fetching a card for a page that does not open for anyone gets the same private card for every one of them", async () => {
    const ana = await person("ana@string.example");
    const pages = {
      private: (await publish(ana, "private")).id,
      org: (await publish(ana, "org")).id,
      linkOnly: (await publish(ana, "public")).id
    };
    const [link] = (await tool(ana.key, "list_share_links", { artifact_id: pages.linkOnly })).links;
    await tool(ana.key, "revoke_share_link", { link_id: link.id, reissue: true });
    const cards = new Set<string>();
    for (const id of [...Object.values(pages), "art_doesnotexist"]) {
      const response = await fetchAs(`/a/${id}?v=1`, SLACKBOT);
      expect({ id, status: response.status }).toEqual({ id, status: 200 });
      const html = await response.text();
      expect(html).not.toContain("A private page");
      expect(html).not.toContain("A public page");
      expect(html).not.toContain("A org page");
      expect(html).not.toContain("Weekly numbers");
      // Signing in from the card comes back to the version the link named.
      expect(html).toContain(`/auth/login?return=${encodeURIComponent(`/a/${id}?v=1`)}`);
      cards.add(tags(html).replace(id, "ID"));
    }
    expect([...cards]).toEqual([
      ['<meta property="og:type" content="website">', '<meta property="og:site_name" content="String Artifacts">', '<meta property="og:title" content="Private artifact">', `<meta property="og:url" content="${APP}/a/ID">`, '<meta name="twitter:card" content="summary">'].join("\n")
    ]);
    // A public page deleted, or taken down, answers a fetcher as it answers anyone: 410 and 451, not the card.
    const deleted = (await publish(ana, "public")).id;
    await tool(ana.key, "delete_artifact", { artifact_id: deleted });
    expect((await fetchAs(`/a/${deleted}`, SLACKBOT)).status).toBe(410);
    // Someone in an app's own browser is a person, sent to sign in like any other.
    const inApp = await fetchAs(`/a/${pages.org}`, "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [LinkedInApp]/9.30.1234");
    expect(inApp.status).toBe(302);
    // A person's browser still goes to sign-in.
    const person_ = await fetchAs(`/a/${pages.private}`, BROWSER);
    expect(person_.status).toBe(302);
    expect(person_.headers.get("location")).toBe(`/auth/login?return=${encodeURIComponent(`/a/${pages.private}`)}`);
  });
});

describe("what a preview names and pictures", () => {
  test("a page's owner is named by name alone, and one with no name not at all, never by address", async () => {
    const user = await recordSignIn(env.STORE, "nameless@string.example", "", TEAM.id, NOW());
    const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
    const { id } = await tool(secret, "publish_artifact", { title: "A public page", html: "<h1>Hi</h1>", visibility: "public" });
    const page = await (await fetchAs(`/a/${id}`, SLACKBOT)).text();
    const oembed = await (await fetchAs(`/oembed?url=${encodeURIComponent(`${APP}/a/${id}`)}`, SLACKBOT)).text();
    const preview = await tool(secret, "preview_link", { url: `${APP}/a/${id}` });
    expect(tags(page)).not.toContain("og:description");
    expect(preview.owner).toBeNull();
    for (const text of [tags(page), oembed, JSON.stringify(preview)]) expect(text).not.toContain("nameless@string.example");
  });

  test("shows only the picture of the version it previews, none while a newer one renders", async () => {
    const ana = await person("ana@string.example");
    const { id, public_url } = await publish(ana, "public");
    await renderThumbnails(assertConfig(env), new Date(), Date.now() + 10_000);
    const token = tokenOf(public_url);
    expect((await fetchAs(`/s/${token}/thumbnail`, BROWSER)).status).toBe(200);
    await tool(ana.key, "publish_artifact", { artifact_id: id, html: "<h1>Without the figure</h1>" });
    expect(tags(await (await fetchAs(`/s/${token}`, SLACKBOT)).text())).not.toContain("og:image");
    expect((await fetchAs(`/s/${token}/thumbnail`, BROWSER)).status).toBe(404);
    expect((await tool(ana.key, "preview_link", { url: `${APP}/a/${id}` })).thumbnail).toBeNull();
    await renderThumbnails(assertConfig(env), new Date(), Date.now() + 10_000);
    expect((await tool(ana.key, "preview_link", { url: `${APP}/a/${id}` })).thumbnail).toMatchObject({ url: `${APP}/a/${id}/thumbnail?v=2` });
  });

  test("a recipient's link previews as nothing, as it never embeds: it is for the one person it names", async () => {
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "public");
    await renderThumbnails(assertConfig(env), new Date(), Date.now() + 10_000);
    const theirs = await tool(ana.key, "create_share_link", { artifact_id: id, label: "Partner" });
    const card = await (await fetchAs(`/s/${tokenOf(theirs.url)}`, SLACKBOT)).text();
    expect(tags(card)).toBe("");
    expect((await fetchAs(`/s/${tokenOf(theirs.url)}/thumbnail`, BROWSER)).status).toBe(404);
    expect(await tool(ana.key, "preview_link", { url: theirs.url })).toMatchObject({ private: true, title: "Private artifact" });
    // A card fetcher spends none of the link's uses.
    expect((await tool(ana.key, "list_share_links", { artifact_id: id })).links.find((link: { id: string }) => link.id === theirs.id).uses).toBe(0);
  });
});

describe("oEmbed", () => {
  test("answers a public page with its title, owner and picture, and leaves the picture out when it would not fit", async () => {
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "public");
    await renderThumbnails(assertConfig(env), new Date(), Date.now() + 10_000);
    const ask = (query: Record<string, string>) => send(new Request(`${APP}/oembed?${new URLSearchParams({ url: `${APP}/a/${id}`, ...query })}`));
    const answer = await ask({});
    expect(answer.status).toBe(200);
    expect(answer.headers.get("access-control-allow-origin")).toBe("*");
    expect(await answer.json()).toEqual({
      version: "1.0",
      type: "link",
      title: "A public page",
      author_name: "ana",
      provider_name: "String Artifacts",
      provider_url: APP,
      cache_age: 300,
      thumbnail_url: `${APP}/a/${id}/thumbnail?v=1`,
      thumbnail_width: 1200,
      thumbnail_height: 630
    });
    expect(await (await ask({ maxwidth: "600" })).json()).not.toHaveProperty("thumbnail_url");
    expect((await ask({ format: "xml" })).status).toBe(501);
  });

  test("answers everything else with one 404, a private page, an org page and a page that does not exist alike", async () => {
    const ana = await person("ana@string.example");
    const answers = new Set<string>();
    for (const url of [`${APP}/a/${(await publish(ana, "private")).id}`, `${APP}/a/${(await publish(ana, "org")).id}`, `${APP}/a/art_nope`, `${APP}/s/aaaaaaaaaaaaaaaaaaaaaa`]) {
      const answer = await send(new Request(`${APP}/oembed?${new URLSearchParams({ url })}`));
      answers.add(`${answer.status} ${await answer.text()}`);
    }
    expect([...answers]).toEqual(['404 {"error":"No embed for this link"}']);
    expect((await send(new Request(`${APP}/oembed?url=${encodeURIComponent("https://example.com/a/art_x")}`))).status).toBe(404);
  });
});

describe("preview_link", () => {
  test("shows a caller the page it may open, never a private one's title, and nothing of another organization's", async () => {
    const ana = await person("ana@string.example");
    const maya = await person("maya@string.example");
    const ben = await person("ben@example.com", null);
    const privatePage = (await publish(ana, "private")).id;
    const orgPage = (await publish(ana, "org")).id;
    const publicPage = (await publish(ana, "public")).id;
    await renderThumbnails(assertConfig(env), new Date(), Date.now() + 10_000);
    const preview = (who: Person, id: string) => tool(who.key, "preview_link", { url: `${APP}/a/${id}` });
    const hidden = (id: string) => ({ url: `${APP}/a/${id}`, private: true, title: "Private artifact", description: null, owner: null, version: null, visibility: null, thumbnail: null });

    expect(await preview(ana, privatePage)).toEqual(hidden(privatePage));
    expect(await preview(maya, orgPage)).toEqual({ url: `${APP}/a/${orgPage}`, private: false, title: "A org page", description: "Weekly numbers", owner: "ana", version: 1, visibility: "org", thumbnail: null });
    expect(await preview(ben, orgPage)).toEqual(hidden(orgPage));
    expect(await preview(ben, publicPage)).toMatchObject({ private: false, title: "A public page", thumbnail: { url: `${APP}/a/${publicPage}/thumbnail?v=1`, width: 1200, height: 630 } });
    expect(await preview(ben, "art_nope")).toEqual(hidden("art_nope"));
    const outside = await callTool(ben.key, "preview_link", { url: "https://example.com/a/art_x" });
    expect(outside.isError).toBe(true);
    expect(outside.content[0].text).toBe(`Give a link to an artifact on ${APP}: /a/<id> or a share link /s/<token>`);

    const rest = await send(new Request(`${APP}/api/v1/preview?url=${encodeURIComponent(`${APP}/a/${orgPage}`)}`, { headers: { authorization: `Bearer ${maya.key}` } }));
    expect(rest.status).toBe(200);
    expect(await rest.json()).toMatchObject({ private: false, title: "A org page" });
  });
});
