import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig, TEAM } from "./config";
import { createSession, mintKey, recordSignIn } from "./identity";
import { notify } from "./notifications";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import { fakeRenderer, FakeMailer, FakeSlack, slackEventRequest } from "./testing/fake_services";
import { renderThumbnails, signedThumbnailURL } from "./thumbnails";
import worker from "./worker";

/**
 * The ticket's promise, end to end: no private title, thumbnail or text reaches anyone without access, through any
 * of the ways a link or a notification travels. Every page here says SECRET in its title, description, text and
 * comments, and every picture of it carries SECRET in its bytes; each surface is asked as each audience that may not
 * see the page, and nothing it answers or sends may hold the word. The same surfaces asked as those who may see the
 * page show it, so the test cannot pass by showing nothing at all.
 */

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
let slack: FakeSlack;
let mailer: FakeMailer;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();
const SECRET = "SECRET";
const BOT = "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)";
const SIGNING = "slack-signing-secret";

type Person = { id: string; email: string; cookie: string; key: string };

beforeEach(() => {
  slack = new FakeSlack(
    "T_STRING",
    [
      { id: "U_ANA", email: "ana@string.example" },
      { id: "U_MAYA", email: "maya@string.example" },
      { id: "U_GUEST", email: "guest@string.example", guest: true },
      { id: "U_BEN", email: "ben@example.com" },
      { id: "U_CY", email: "cy@example.com" }
    ],
    { C_INTERNAL: { members: ["U_ANA", "U_MAYA"] }, C_WITH_GUEST: { members: ["U_ANA", "U_MAYA", "U_GUEST"] }, C_CONNECT: { is_shared: true, is_ext_shared: true }, D_GUEST: { is_im: true, user: "U_GUEST" } }
  );
  mailer = new FakeMailer();
  env = buildEnv({ SLACK_API: slack, SLACK_SIGNING_SECRET: SIGNING, MAILER: mailer, RENDERER: fakeRenderer(`${SECRET} picture`).open });
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null): Promise<Person> {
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

const body = async (response: Response) => new TextDecoder().decode(await response.arrayBuffer());
const get = async (url: string, headers: Record<string, string> = {}) => body(await send(new Request(url.startsWith("http") ? url : `${APP}${url}`, { headers })));

async function slackPaste(url: string, user: string, channel = "C_INTERNAL", team = "T_STRING"): Promise<string> {
  slack.calls.length = 0;
  await send(slackEventRequest(`${APP}/integrations/slack/events`, SIGNING, { type: "event_callback", team_id: team, event: { type: "link_shared", channel, user, message_ts: "1.2", links: [{ url }] } }));
  await ctx.settle();
  return JSON.stringify(slack.calls);
}

const page = (title: string) => `<!doctype html><title>${title}</title><h1>${SECRET} text of ${title}</h1>`;

describe("no private title, picture or text reaches anyone without access", () => {
  test("through link previews, Open Graph, oEmbed, pictures, Slack unfurls and notifications", async () => {
    const ana = await person("ana@string.example", TEAM.id);
    const maya = await person("maya@string.example", TEAM.id);
    await person("guest@string.example", TEAM.id);
    const ben = await person("ben@example.com", null);
    const cy = await person("cy@example.com", null);
    const make = (visibility: string, title: string) =>
      tool(ana.key, "publish_artifact", { title: `${SECRET} ${title}`, description: `${SECRET} description`, html: page(title), visibility });
    const hidden = await make("private", "private page");
    const orgPage = await make("org", "org page");
    const open = await make("public", "public page");
    const config = assertConfig(env);
    await renderThumbnails(config, new Date(), Date.now() + 10_000);
    const signedOrg = await signedThumbnailURL(config, orgPage.id, 1, TEAM.id);

    // Threads on the org page: one for everyone it is shared with, one internal to its organization.
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: orgPage.id, principal: { email: ben.email }, role: "commenter" });
    await notify(config, new Date(), Date.now() + 10_000);
    await tool(maya.key, "create_comment", { artifact_id: orgPage.id, body: `${SECRET} comment, @ben@example.com` });
    const internal = await tool(maya.key, "create_comment", { artifact_id: orgPage.id, body: `${SECRET} internal, @ben@example.com @ana@string.example`, internal: true });
    await tool(ana.key, "reply_to_comment", { comment_id: internal.id, body: `${SECRET} internal reply` });
    // Shared with cy and taken back before the job runs: cy never had it when anything was sent.
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: hidden.id, principal: { email: cy.email }, role: "viewer" });
    await tool(ana.key, "unshare_resource", { resource_type: "artifact", resource_id: hidden.id, principal: { email: cy.email } });
    // Shared with an address nobody has signed in with: nothing goes to whoever reads it.
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: hidden.id, principal: { email: "stranger@example.com" }, role: "viewer" });
    await notify(config, new Date(), Date.now() + 10_000);
    const delivered = [...slack.made("chat.postMessage")];
    const sentTo = (slackID: string, email: string) =>
      JSON.stringify([...delivered.filter((message) => message.channel === slackID), ...mailer.sent.filter((mail) => mail.to === email)]);

    const leaks: string[] = [];
    const refuse = (where: string, text: string) => {
      if (text.includes(SECRET)) leaks.push(`${where}: ${text.slice(Math.max(0, text.indexOf(SECRET) - 80), text.indexOf(SECRET) + 80)}`);
    };

    for (const { id, url } of [hidden, orgPage]) {
      refuse(`card for a fetcher of ${id}`, await get(url, { "user-agent": BOT }));
      refuse(`page for cy of ${id}`, await get(url, { cookie: cy.cookie }));
      refuse(`oEmbed of ${id}`, await get(`/oembed?url=${encodeURIComponent(url)}`));
      for (const headers of [{}, { cookie: cy.cookie }] as Record<string, string>[]) refuse(`picture of ${id} for ${JSON.stringify(headers)}`, await get(`/a/${id}/thumbnail?v=1`, headers));
      refuse(`preview_link by cy of ${id}`, JSON.stringify(await tool(cy.key, "preview_link", { url })));
      refuse(`Slack Connect paste of ${id}`, await slackPaste(url, "U_ANA", "C_CONNECT"));
      refuse(`paste in a channel with a guest of ${id}`, await slackPaste(url, "U_ANA", "C_WITH_GUEST"));
      refuse(`guest's paste of ${id}`, await slackPaste(url, "U_GUEST"));
      refuse(`paste in a DM with a guest of ${id}`, await slackPaste(url, "U_ANA", "D_GUEST"));
      refuse(`outsider's paste of ${id}`, await slackPaste(url, "U_CY"));
      refuse(`paste in another workspace of ${id}`, await slackPaste(url, "U_ANA", "C_INTERNAL", "T_OTHER"));
    }
    // A private page previews as private to everyone where it is pasted, its owner included.
    refuse("owner's preview_link of the private page", JSON.stringify(await tool(ana.key, "preview_link", { url: hidden.url })));
    refuse("owner's paste of the private page", await slackPaste(hidden.url, "U_ANA"));
    // A page made private stops its signed picture at once.
    await tool(ana.key, "update_artifact_settings", { artifact_id: orgPage.id, visibility: "private" });
    refuse("signed picture of a page made private", await get(signedOrg));
    await tool(ana.key, "update_artifact_settings", { artifact_id: orgPage.id, visibility: "org" });
    // Nothing ben or cy received holds what they could not see: ben the open thread only, cy nothing at all.
    refuse("what cy received", sentTo("U_CY", cy.email));
    refuse("what was mailed to an address nobody signed in with", JSON.stringify(mailer.sent.filter((mail) => mail.to === "stranger@example.com")));
    expect(sentTo("U_BEN", ben.email)).not.toContain("internal");
    // ben's organization is not the one the Slack workspace serves, so even a full member there hears by email.
    expect(delivered.filter((message) => message.channel === "U_BEN")).toEqual([]);
    expect(leaks).toEqual([]);

    // A public page's owner is named by name, never by the address a nameless account has.
    const nameless = await person("nameless@string.example", TEAM.id);
    await env.STORE.run("UPDATE principals SET name = '' WHERE id = ?", [nameless.id]);
    const theirs = await tool(nameless.key, "publish_artifact", { title: "Their page", html: page("their page"), visibility: "public" });
    for (const text of [await get(theirs.url, { "user-agent": BOT }), await get(`/oembed?url=${encodeURIComponent(theirs.url)}`), await slackPaste(theirs.url, "U_CY")]) {
      expect(text).not.toContain("nameless@string.example");
    }

    // The same surfaces show the page to those who may see it, so the word is there to find.
    expect(await get(open.url, { "user-agent": BOT })).toContain(`${SECRET} public page`);
    expect(await get(`/oembed?url=${encodeURIComponent(open.url)}`)).toContain(`${SECRET} public page`);
    expect(await get(`/a/${hidden.id}/thumbnail?v=1`, { cookie: ana.cookie })).toContain(`${SECRET} picture`);
    expect(await get(signedOrg)).toContain(`${SECRET} picture`);
    expect(await slackPaste(orgPage.url, "U_MAYA")).toContain(`${SECRET} org page`);
    expect(JSON.stringify(await tool(maya.key, "preview_link", { url: orgPage.url }))).toContain(`${SECRET} org page`);
    expect(sentTo("U_BEN", ben.email)).toContain(`${SECRET} comment`);
    expect(sentTo("U_ANA", ana.email)).toContain(`${SECRET} internal`);
  });
});
