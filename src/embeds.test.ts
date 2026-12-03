import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import type { Env } from "./config";
import { LINKS_TAG } from "./content";
import { createSession, mintKey, recordSignIn } from "./identity";
import type { KeyLimits } from "./restrictions";
import { APP, buildEnv, CONTENT, FakeContext } from "./testing/fakes";
import { asServed } from "./testing/pages";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const DOCS = "https://docs.example.com";
const WIKI = "https://wiki.example.com";
const NOT_ENABLED = "Embedding is not enabled yet: this server's database is waiting for migration 0029_embeds.sql";
const MAKE_PUBLIC = "Only a public page can be embedded: make it public first";

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };

function setUp(overrides: Partial<Env> = {}, migrationsBefore?: string) {
  env = buildEnv(overrides, migrationsBefore);
  ctx = new FakeContext();
}

beforeEach(() => setUp());

async function person(email: string, organizationID: string | null, scope: "read" | "write" = "write", limits?: Partial<KeyLimits>): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const key = { principalID: user.id, name: "test", scope, canActAs: false, createdBy: user.id, expiresAt: null, limits: limits && { tools: null, max_visibility: null, projects: null, ...limits } };
  return { id: user.id, email, cookie, key: (await mintKey(env.STORE, key, NOW())).secret };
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
  expect({ name, isError: result.isError }).toEqual({ name, isError: true });
  return result.content[0].text;
}

const page = (url: string, cookie?: string) => send(new Request(url.startsWith("http") ? url : `${APP}${url}`, { headers: cookie ? { cookie } : {} }));
const post = (url: string, fields: Record<string, string>, cookie?: string) =>
  send(new Request(`${APP}${url}`, { method: "POST", headers: { origin: APP, ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(fields) }));

const embedSites = (owner: Person, id: string, sites: string[]) => tool(owner.key, "update_artifact_settings", { artifact_id: id, embed_sites: sites });

async function publicPage(owner: Person, title = "Quarterly numbers", html = "<p>revenue 42</p>"): Promise<string> {
  return (await tool(owner.key, "publish_artifact", { title, html, visibility: "public" })).id;
}

/** Follows an embed address to the content URL it redirects to; asserts the redirect. */
async function embedded(address: string, cookie?: string): Promise<string> {
  const response = await page(address, cookie);
  expect({ address, status: response.status }).toEqual({ address, status: 302 });
  expect(response.headers.get("cache-control")).toBe("no-store");
  const location = response.headers.get("location") ?? "";
  expect(location.startsWith(`${CONTENT}/t/`)).toBe(true);
  return location;
}

const frameAncestors = (response: Response) => response.headers.get("content-security-policy")?.match(/frame-ancestors ([^;]+)/)?.[1];

async function events(action: string): Promise<Record<string, unknown>[]> {
  const rows = await env.STORE.query<{ detail: string }>("SELECT detail FROM events WHERE action = ? ORDER BY id", [action]);
  return rows.map((row) => JSON.parse(row.detail) as Record<string, unknown>);
}

describe("turning embedding on", () => {
  test("is off by default; once on, /embed/<id> redirects to the content host, whose frame-ancestors adds the sites, with no-store", async () => {
    const ana = await person("ana@string.example", "team");
    const id = await publicPage(ana);
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).embed).toBeNull();
    expect((await page(`/embed/${id}`)).status).toBe(404);

    const on = await embedSites(ana, id, [`${DOCS}/`, "HTTPS://Wiki.Example.com", DOCS]);
    expect(on.embed).toEqual({
      sites: [DOCS, WIKI],
      url: `${APP}/embed/${id}`,
      snippet: `<iframe src="${APP}/embed/${id}" title="Quarterly numbers" width="100%" height="600" style="border:0" allow="fullscreen; clipboard-write" loading="lazy"></iframe>`
    });
    expect((await tool(ana.key, "list_artifacts", {})).artifacts[0].embed.url).toBe(`${APP}/embed/${id}`);

    const content = await page(await embedded(`/embed/${id}`));
    expect(content.status).toBe(200);
    expect(await content.text()).toBe(asServed("<p>revenue 42</p>"));
    // Every ancestor of the frame is checked, so a page shown inside another site needs both listed.
    expect(frameAncestors(content)).toBe(`${APP} ${DOCS} ${WIKI}`);
    expect(content.headers.get("cache-control")).toBe("no-store");
    expect(content.headers.get("content-security-policy")).toStartWith("sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads;");
    expect(content.headers.get("content-security-policy")).not.toContain("allow-same-origin");

    expect(await events("embed.enable")).toEqual([{ sites: [DOCS, WIKI], previous: null, surface: "mcp", key_id: expect.any(String) }]);
  });

  test("only embed tokens carry the sites: the viewer's frame keeps the app and UI_FRAME_ANCESTORS, which an embed adds to", async () => {
    setUp({ UI_FRAME_ANCESTORS: "https://chat.example.net" });
    const ana = await person("ana@string.example", "team");
    const id = await publicPage(ana);
    await embedSites(ana, id, [DOCS]);
    const viewer = await (await page(`/a/${id}`)).text();
    const frame = viewer.match(/<iframe class="frame" src="([^"]+)"/)?.[1].replace(/&amp;/g, "&") ?? "";
    const framed = await page(frame);
    expect(frameAncestors(framed)).toBe(`${APP} https://chat.example.net`);
    expect(framed.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(frameAncestors(await page(await embedded(`/embed/${id}`)))).toBe(`${APP} https://chat.example.net ${DOCS}`);
  });

  test("each artifact's responses carry its own sites, read again on every request", async () => {
    const ana = await person("ana@string.example", "team");
    const first = await publicPage(ana, "First");
    const second = await publicPage(ana, "Second");
    await embedSites(ana, first, [DOCS]);
    await embedSites(ana, second, ["*"]);
    const firstURL = await embedded(`/embed/${first}`);
    expect(frameAncestors(await page(firstURL))).toBe(`${APP} ${DOCS}`);
    expect(frameAncestors(await page(await embedded(`/embed/${second}`)))).toBe(`${APP} *`);

    expect((await embedSites(ana, first, [WIKI])).embed.sites).toEqual([WIKI]);
    expect(frameAncestors(await page(firstURL))).toBe(`${APP} ${WIKI}`);
    expect((await events("embed.update")).map(({ sites, previous }) => ({ sites, previous }))).toEqual([{ sites: [WIKI], previous: [DOCS] }]);
  });

  test("the sites are origins, any site goes alone, and twenty at most", async () => {
    const ana = await person("ana@string.example", "team");
    const id = await publicPage(ana);
    const notASite = (site: string) => `"${site}" is not a site: give its origin, such as https://docs.example.com or https://*.example.com`;
    for (const site of ["https://docs.example.com/page", "vscode-webview:", "javascript:alert(1)", "docs.example.com", "ftp://docs.example.com", "https://docs.example.com; script-src *"]) {
      expect(await refusal(ana.key, "update_artifact_settings", { artifact_id: id, embed_sites: [site] })).toBe(notASite(site.toLowerCase()));
    }
    expect(await refusal(ana.key, "update_artifact_settings", { artifact_id: id, embed_sites: ["*", DOCS] })).toBe('"*" is any site, so it goes alone');
    expect(await refusal(ana.key, "update_artifact_settings", { artifact_id: id, embed_sites: DOCS })).toStartWith("embed_sites is a list of origins");
    const many = Array.from({ length: 21 }, (_, index) => `https://site${index}.example.com`);
    expect(await refusal(ana.key, "update_artifact_settings", { artifact_id: id, embed_sites: many })).toBe('At most 20 sites may embed a page; use ["*"] for any site');
    expect((await embedSites(ana, id, ["https://*.example.com", "http://localhost:8851"])).embed.sites).toEqual(["https://*.example.com", "http://localhost:8851"]);
  });
});

describe("who may turn it on", () => {
  test("the admin role only; an editor, a read-only key, and a key capped below public are refused, and the cap still lets it be turned off", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publicPage(ana);
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: ben.email }, role: "editor" });
    expect(await refusal(ben.key, "update_artifact_settings", { artifact_id: id, embed_sites: [DOCS] })).toBe(
      "Changing where this artifact is embedded needs the admin role, and you have editor"
    );
    expect((await events("artifact.embed.denied"))[0]).toMatchObject({ result: "denied", needs: "admin", role: "editor" });

    const reader = (await mintKey(env.STORE, { principalID: ana.id, name: "reader", scope: "read", canActAs: false, createdBy: ana.id, expiresAt: null }, NOW())).secret;
    expect(await refusal(reader, "update_artifact_settings", { artifact_id: id, embed_sites: [DOCS] })).toStartWith("This API key is read-only");

    const capped = await person("ana@string.example", "team", "write", { max_visibility: "org" });
    expect(await refusal(capped.key, "update_artifact_settings", { artifact_id: id, embed_sites: [DOCS] })).toStartWith("This API key is capped at org visibility");
    await embedSites(ana, id, [DOCS, WIKI]);
    expect(await refusal(capped.key, "update_artifact_settings", { artifact_id: id, embed_sites: ["*"] })).toStartWith("This API key is capped at org visibility");
    expect((await tool(capped.key, "update_artifact_settings", { artifact_id: id, visibility: "public", embed_sites: [DOCS] })).embed.sites).toEqual([DOCS]);
    expect((await tool(capped.key, "update_artifact_settings", { artifact_id: id, embed_sites: [] })).embed).toBeNull();
    expect((await events("embed.disable")).map(({ sites, previous }) => ({ sites, previous }))).toEqual([{ sites: null, previous: [DOCS] }]);
  });

  test("a private or org page takes no sites until it is public, in the same call if need be", async () => {
    const ana = await person("ana@string.example", "team");
    const id = (await tool(ana.key, "publish_artifact", { title: "Draft", html: "x", visibility: "org" })).id;
    expect(await refusal(ana.key, "update_artifact_settings", { artifact_id: id, embed_sites: [DOCS] })).toBe(MAKE_PUBLIC);
    const both = await tool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "public", embed_sites: [DOCS] });
    expect(both.embed).toMatchObject({ sites: [DOCS], url: `${APP}/embed/${id}` });
    // Once it is not public again, its sites can still be narrowed or cleared, never widened.
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "org" });
    expect(await refusal(ana.key, "update_artifact_settings", { artifact_id: id, embed_sites: [DOCS, WIKI] })).toBe(MAKE_PUBLIC);
    expect((await tool(ana.key, "update_artifact_settings", { artifact_id: id, embed_sites: [DOCS] })).embed.sites).toEqual([DOCS]);
  });
});

describe("who can see an embed", () => {
  test("never the session: private and org pages are missing, even with a member's cookie, and so is a page whose embedding is off", async () => {
    const ana = await person("ana@string.example", "team");
    const id = await publicPage(ana);
    await embedSites(ana, id, [DOCS]);
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "org" });
    for (const cookie of [undefined, ana.cookie]) {
      const refused = await page(`/embed/${id}`, cookie);
      expect(refused.status).toBe(404);
      expect(await refused.text()).toBe("Not found");
      expect(frameAncestors(refused)).toBe("'none'");
    }
    // The setting stays, showing nothing while the page is not public.
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).embed).toEqual({ sites: [DOCS], url: null, snippet: null });
    expect((await page(`/embed/art_${"x".repeat(22)}`)).status).toBe(404);
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "public" });
    const head = await send(new Request(`${APP}/embed/${id}`, { method: "HEAD" }));
    expect(head.status).toBe(302);
  });

  test("an outsider reading the public page learns nothing of where it is embedded", async () => {
    const ana = await person("ana@string.example", "team");
    const cara = await person("cara@example.com", null);
    const id = await publicPage(ana);
    await embedSites(ana, id, [DOCS]);
    expect((await tool(cara.key, "read_artifact", { artifact_id: id })).embed).toBeNull();
  });

  test("once it opens only through its link, it embeds only through that link, never with a password", async () => {
    const ana = await person("ana@string.example", "team");
    const id = await publicPage(ana);
    await embedSites(ana, id, [DOCS]);
    const link = (await tool(ana.key, "list_share_links", { artifact_id: id })).links[0];
    const reissued = (await tool(ana.key, "revoke_share_link", { link_id: link.id, reissue: true })).reissued;
    expect((await page(`/embed/${id}`)).status).toBe(404);
    const embed = (await tool(ana.key, "read_artifact", { artifact_id: id })).embed;
    expect(embed.url).toBe(`${reissued.url}/embed`);
    expect((await page(await embedded(embed.url))).status).toBe(200);

    await tool(ana.key, "update_share_link", { link_id: reissued.id, password: "open sesame" });
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).embed.url).toBeNull();
    expect((await page(embed.url)).status).toBe(404);
  });

  test("never embeds through a link with a use limit or a recipient's link, and a limit stops content already handed out", async () => {
    const ana = await person("ana@string.example", "team");
    const id = await publicPage(ana);
    await embedSites(ana, id, [DOCS]);
    const link = (await tool(ana.key, "list_share_links", { artifact_id: id })).links[0];
    const reissued = (await tool(ana.key, "revoke_share_link", { link_id: link.id, reissue: true })).reissued;
    const embed = (await tool(ana.key, "read_artifact", { artifact_id: id })).embed;
    const content = await embedded(embed.url);
    expect((await page(content)).status).toBe(200);

    await tool(ana.key, "update_share_link", { link_id: reissued.id, max_uses: 5 });
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).embed.url).toBeNull();
    expect((await page(embed.url)).status).toBe(404);
    expect((await page(content)).status).toBe(404);

    const recipient = await tool(ana.key, "create_share_link", { artifact_id: id, label: "Reviewer" });
    expect((await page(`${recipient.url}/embed`)).status).toBe(404);
  });
});

describe("taking an embed down", () => {
  /** A public page embedded on DOCS, its embed address, and a content URL that address already handed out. */
  async function live(owner: Person) {
    const id = await publicPage(owner);
    await embedSites(owner, id, [DOCS]);
    const content = await embedded(`/embed/${id}`);
    expect((await page(content)).status).toBe(200);
    return { id, content };
  }

  test("turning it off, narrowing visibility, takedown and the trash each refuse the address and the content on the next request", async () => {
    const ana = await person("ana@string.example", "team");
    const admin = await person("root@string.example", "team");
    const cases: [string, (id: string) => Promise<unknown>, number][] = [
      ["off", (id) => embedSites(ana, id, []), 404],
      ["narrowed", (id) => tool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "private" }), 404],
      ["taken down", (id) => post(`/admin/artifacts/${id}/takedown`, { reason: "Phishing" }, admin.cookie), 451],
      ["deleted", (id) => tool(ana.key, "delete_artifact", { artifact_id: id }), 410]
    ];
    for (const [what, act, status] of cases) {
      const { id, content } = await live(ana);
      await act(id);
      expect({ what, address: (await page(`/embed/${id}`)).status }).toEqual({ what, address: status });
      expect({ what, content: (await page(content)).status }).toEqual({ what, content: status === 404 ? 404 : status });
    }
  });

  test("a content URL issued by an id embed stops working once the page opens only through its link", async () => {
    const ana = await person("ana@string.example", "team");
    const { id, content } = await live(ana);
    const link = (await tool(ana.key, "list_share_links", { artifact_id: id })).links[0];

    const reissued = (await tool(ana.key, "revoke_share_link", { link_id: link.id, reissue: true })).reissued;
    expect((await page(`/embed/${id}`)).status).toBe(404);
    expect((await page(content)).status).toBe(404);
    expect((await page(await embedded(`${reissued.url}/embed`))).status).toBe(200);
  });

  test("revoking the link refuses an embed made through it, and its content, even with a new link in its place", async () => {
    const ana = await person("ana@string.example", "team");
    const id = await publicPage(ana);
    await embedSites(ana, id, [DOCS]);
    const first = (await tool(ana.key, "list_share_links", { artifact_id: id })).links[0];
    const second = (await tool(ana.key, "revoke_share_link", { link_id: first.id, reissue: true })).reissued;
    const content = await embedded(`${second.url}/embed`);
    expect((await page(content)).status).toBe(200);

    await tool(ana.key, "revoke_share_link", { link_id: second.id, reissue: true });
    expect((await page(`${second.url}/embed`)).status).toBe(410);
    expect((await page(content)).status).toBe(404);
    expect((await events("link.denied")).at(-1)).toMatchObject({ link_id: second.id, deny_reason: "The link was revoked" });
  });
});

describe("the viewer page", () => {
  test("its admins get an Embed panel that turns embedding on, shows the iframe to copy, and turns it off", async () => {
    const ana = await person("ana@string.example", "team");
    const ben = await person("ben@string.example", "team");
    const id = await publicPage(ana);
    expect(await (await page(`/a/${id}`, ana.cookie)).text()).toContain('<summary class="button">Embed</summary>');
    expect(await (await page(`/a/${id}`, ben.cookie)).text()).not.toContain(">Embed");

    expect((await post(`/a/${id}/embed`, { sites: "" }, ana.cookie)).status).toBe(400);
    expect((await post(`/a/${id}/embed`, { sites: `${DOCS}\n${WIKI}` }, ana.cookie)).status).toBe(303);
    const on = await (await page(`/a/${id}`, ana.cookie)).text();
    expect(on).toContain('<summary class="button">Embed (on)</summary>');
    expect(on).toContain(`&lt;iframe src=&quot;${APP}/embed/${id}&quot;`);
    expect(on).toContain(`${DOCS}\n${WIKI}</textarea>`);

    expect((await post(`/a/${id}/embed`, { any: "1", sites: DOCS }, ana.cookie)).status).toBe(400);
    expect((await post(`/a/${id}/embed`, { any: "1" }, ana.cookie)).status).toBe(303);
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).embed.sites).toEqual(["*"]);
    expect((await post(`/a/${id}/embed`, { off: "1" }, ana.cookie)).status).toBe(303);
    expect((await tool(ana.key, "read_artifact", { artifact_id: id })).embed).toBeNull();
  });
});

describe("before migration 0029", () => {
  test("embedding reports not enabled yet, summaries carry no embed, the addresses are missing and the viewer has no panel", async () => {
    setUp({}, "0029_embeds.sql");
    const ana = await person("ana@string.example", "team");
    const id = await publicPage(ana);
    expect(await refusal(ana.key, "update_artifact_settings", { artifact_id: id, embed_sites: [DOCS] })).toBe(NOT_ENABLED);
    const read = await tool(ana.key, "read_artifact", { artifact_id: id });
    expect(read.embed).toBeNull();
    expect((await tool(ana.key, "update_artifact_settings", { artifact_id: id, title: "Renamed" })).title).toBe("Renamed");
    expect((await page(`/embed/${id}`)).status).toBe(404);
    expect((await page(`${read.public_url}/embed`)).status).toBe(404);
    expect(await (await page(`/a/${id}`, ana.cookie)).text()).not.toContain(">Embed");
  });
});
