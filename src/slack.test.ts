import { beforeEach, describe, expect, test } from "bun:test";

import { assertConfig, TEAM } from "./config";
import { mintKey, recordSignIn } from "./identity";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import { fakeRenderer, FakeSlack, slackEventRequest } from "./testing/fake_services";
import { renderThumbnails } from "./thumbnails";
import worker from "./worker";

const SECRET = "slack-signing-secret";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
let slack: FakeSlack;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

function setUp(overrides: Parameters<typeof buildEnv>[0] = {}): void {
  slack = new FakeSlack(
    "T_STRING",
    [
      { id: "U_ANA", email: "ana@string.example" },
      { id: "U_MAYA", email: "maya@string.example" },
      { id: "U_GUEST", email: "guest@string.example", guest: true },
      { id: "U_BEN", email: "ben@example.com" }
    ],
    {
      C_INTERNAL: { is_channel: true, members: ["U_ANA", "U_MAYA"] },
      C_CONNECT: { is_channel: true, is_shared: true, is_ext_shared: true },
      D_DM: { is_im: true, user: "U_MAYA" },
      D_GUEST: { is_im: true, user: "U_GUEST" },
      G_TEAM: { is_mpim: true, members: ["U_ANA", "U_MAYA"] },
      G_MIXED: { is_mpim: true, members: ["U_ANA", "U_MAYA", "U_GUEST"] }
    }
  );
  env = buildEnv({ SLACK_API: slack, SLACK_SIGNING_SECRET: SECRET, RENDERER: fakeRenderer().open, ...overrides });
  ctx = new FakeContext();
}

beforeEach(() => setUp());

const fromSlack = (payload: unknown, options: { secret?: string; timestamp?: number; method?: string } = {}) =>
  send(slackEventRequest(`${APP}/integrations/slack/events`, options.secret ?? SECRET, payload, options));

/** A link_shared event: `links` pasted by `user` in `channel` of `team`. */
async function pasted(links: string[], user: string, channel = "C_INTERNAL", team = "T_STRING", extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  slack.calls.length = 0;
  const response = await fromSlack({ type: "event_callback", team_id: team, event: { type: "link_shared", channel, user, message_ts: "1700000000.000200", links: links.map((url) => ({ url, domain: "artifacts.test" })), ...extra } });
  expect(response.status).toBe(200);
  await ctx.settle();
  const [unfurl] = slack.made("chat.unfurl");
  return unfurl ?? {};
}

async function keyOf(email: string): Promise<string> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], email.endsWith("@string.example") ? TEAM.id : null, NOW());
  return (await mintKey(env.STORE, { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW())).secret;
}

async function publish(email: string, visibility: "private" | "org" | "public", title: string, description = "") {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], email.endsWith("@string.example") ? TEAM.id : null, NOW());
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  const response = await send(
    new Request(`${APP}/api/v1/artifacts`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ title, description, html: "<h1>Hi</h1>", visibility })
    })
  );
  expect(response.status).toBe(201);
  return (await response.json()) as { id: string; url: string };
}

const PRIVATE = { blocks: [{ type: "section", text: { type: "mrkdwn", text: "*Private artifact*" } }, { type: "context", elements: [{ type: "mrkdwn", text: "String Artifacts" }] }] };

describe("the events endpoint", () => {
  test("answers Slack's URL check, and refuses a request Slack did not sign or signed over five minutes ago", async () => {
    const check = await fromSlack({ type: "url_verification", challenge: "abc123" });
    expect(check.status).toBe(200);
    expect(await check.text()).toBe("abc123");
    expect((await fromSlack({ type: "url_verification", challenge: "x" }, { secret: "wrong" })).status).toBe(401);
    expect((await fromSlack({ type: "url_verification", challenge: "x" }, { timestamp: Math.floor(Date.now() / 1000) - 301 })).status).toBe(401);
    expect((await fromSlack({}, { method: "GET" })).status).toBe(405);
    setUp({ SLACK_SIGNING_SECRET: undefined });
    expect((await fromSlack({ type: "url_verification", challenge: "x" })).status).toBe(404);
  });
});

describe("unfurls", () => {
  test("show a public page's title, description, owner and picture, and a private page, a missing one and a revoked link only as private", async () => {
    await recordSignIn(env.STORE, "maya@string.example", "maya", TEAM.id, NOW());
    const open = await publish("ana@string.example", "public", "Launch <plan> & more", "For everyone");
    const hidden = await publish("ana@string.example", "private", "Board notes");
    const revoked = await publish("ana@string.example", "public", "Old offer");
    const [link] = (await (await send(new Request(`${APP}/api/v1/artifacts/${revoked.id}/links`, { headers: { authorization: `Bearer ${await keyOf("ana@string.example")}` } }))).json()).links;
    await send(new Request(`${APP}/api/v1/artifacts/${revoked.id}/links/${link.id}/revoke`, { method: "POST", headers: { authorization: `Bearer ${await keyOf("ana@string.example")}`, "content-type": "application/json" }, body: "{}" }));
    await renderThumbnails(assertConfig(env), new Date(), Date.now() + 10_000);
    const unfurl = await pasted([open.url, hidden.url, `${APP}/a/art_nope`, link.url, "https://example.com/a/art_x"], "U_MAYA");
    expect(unfurl).toMatchObject({ channel: "C_INTERNAL", ts: "1700000000.000200" });
    expect(unfurl.unfurls).toEqual({
      [open.url]: {
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: `*<${open.url}|Launch &lt;plan&gt; &amp; more>*\nFor everyone` } },
          { type: "image", image_url: `${APP}/a/${open.id}/thumbnail?v=1`, alt_text: "Preview of Launch <plan> & more" },
          { type: "context", elements: [{ type: "mrkdwn", text: "ana · String Artifacts" }] }
        ]
      },
      [hidden.url]: PRIVATE,
      [`${APP}/a/art_nope`]: PRIVATE,
      [link.url]: PRIVATE
    });
    expect(JSON.stringify(slack.calls)).not.toContain("Board notes");
    expect(JSON.stringify(slack.calls)).not.toContain("Old offer");
  });

  test("show an org page only in the team's workspace, in a conversation shared with no one else, pasted by someone who opens it", async () => {
    await recordSignIn(env.STORE, "maya@string.example", "maya", TEAM.id, NOW());
    await recordSignIn(env.STORE, "guest@string.example", "guest", TEAM.id, NOW());
    await recordSignIn(env.STORE, "ben@example.com", "ben", null, NOW());
    const plan = await publish("ana@string.example", "org", "Q3 plan");
    await renderThumbnails(assertConfig(env), new Date(), Date.now() + 10_000);
    const shown = await pasted([plan.url], "U_MAYA");
    const card = (shown.unfurls as Record<string, { blocks: { type: string; image_url?: string; text?: { text: string } }[] }>)[plan.url];
    expect(card.blocks[0].text?.text).toBe(`*<${plan.url}|Q3 plan>*`);
    expect(card.blocks[1].image_url).toMatch(new RegExp(`^${APP}/thumbnails/${plan.id}\\.1\\.${TEAM.id}\\.\\d+\\.[\\w-]+$`));
    expect((await send(new Request(card.blocks[1].image_url!))).status).toBe(200);
    // Each unfurl signs its picture link afresh, with an expiry to the second, so the cards match once that is set aside.
    const unsigned = (unfurls: unknown) => JSON.parse(JSON.stringify(unfurls).replace(/(\/thumbnails\/[\w-]+\.\d+\.[\w-]+)\.\d+\.[\w-]+/g, "$1"));
    expect(unsigned((await pasted([plan.url], "U_ANA", "D_DM")).unfurls)).toEqual(unsigned({ [plan.url]: card }));
    expect(unsigned((await pasted([plan.url], "U_ANA", "G_TEAM")).unfurls)).toEqual(unsigned({ [plan.url]: card }));
    // A DM or group DM with a guest in it shows what anyone sees, and so does one the app is not in.
    expect((await pasted([plan.url], "U_ANA", "D_GUEST")).unfurls).toEqual({ [plan.url]: PRIVATE });
    expect((await pasted([plan.url], "U_ANA", "G_MIXED")).unfurls).toEqual({ [plan.url]: PRIVATE });
    expect((await pasted([plan.url], "U_ANA", "D_UNSEEN")).unfurls).toEqual({ [plan.url]: PRIVATE });

    expect((await pasted([plan.url], "U_MAYA", "C_CONNECT")).unfurls).toEqual({ [plan.url]: PRIVATE });
    expect((await pasted([plan.url], "U_GUEST")).unfurls).toEqual({ [plan.url]: PRIVATE });
    expect((await pasted([plan.url], "U_BEN")).unfurls).toEqual({ [plan.url]: PRIVATE });
    expect((await pasted([plan.url], "U_NOBODY")).unfurls).toEqual({ [plan.url]: PRIVATE });
    expect((await pasted([plan.url], "U_MAYA", "C_INTERNAL", "T_OTHER")).unfurls).toEqual({ [plan.url]: PRIVATE });

  });

  test("check every channel member across pages, refusing guests, oversized channels and failed lookups", async () => {
    await recordSignIn(env.STORE, "maya@string.example", "maya", TEAM.id, NOW());
    const plan = await publish("ana@string.example", "org", "Q3 plan");
    slack.conversations.C_PAGED = { members: [...Array(100).fill("U_ANA"), "U_MAYA"] };
    expect(JSON.stringify((await pasted([plan.url], "U_ANA", "C_PAGED")).unfurls)).toContain("Q3 plan");
    expect(slack.made("conversations.members").some((args) => args.cursor === "100")).toBe(true);
    slack.conversations.C_WITH_GUEST = { members: [...Array(100).fill("U_ANA"), "U_GUEST"] };
    expect((await pasted([plan.url], "U_ANA", "C_WITH_GUEST")).unfurls).toEqual({ [plan.url]: PRIVATE });
    slack.conversations.C_LARGE = { members: Array(201).fill("U_MAYA") };
    expect((await pasted([plan.url], "U_ANA", "C_LARGE")).unfurls).toEqual({ [plan.url]: PRIVATE });
    slack.overrides.set("conversations.members", { ok: false, error: "ratelimited" });
    expect((await pasted([plan.url], "U_ANA")).unfurls).toEqual({ [plan.url]: PRIVATE });
    slack.overrides.delete("conversations.members");
    slack.overrides.set("users.info", { ok: false, error: "ratelimited" });
    expect((await pasted([plan.url], "U_ANA")).unfurls).toEqual({ [plan.url]: PRIVATE });
  });

  test("count our own app as a member of a private channel it is in, and no other bot", async () => {
    await recordSignIn(env.STORE, "maya@string.example", "maya", TEAM.id, NOW());
    const plan = await publish("ana@string.example", "org", "Q3 plan");
    slack.members.push({ id: slack.appUser, email: "app@example.invalid", bot: true }, { id: "U_OTHER_BOT", email: "bot@example.invalid", bot: true });
    slack.conversations.C_PRIVATE = { is_channel: true, is_private: true, members: ["U_ANA", "U_MAYA", slack.appUser] };
    expect(JSON.stringify((await pasted([plan.url], "U_ANA", "C_PRIVATE")).unfurls)).toContain("Q3 plan");
    slack.conversations.C_PRIVATE_BOT = { is_channel: true, is_private: true, members: ["U_ANA", "U_MAYA", slack.appUser, "U_OTHER_BOT"] };
    expect((await pasted([plan.url], "U_ANA", "C_PRIVATE_BOT")).unfurls).toEqual({ [plan.url]: PRIVATE });
  });

  test("show what anyone sees when Slack does not say which app it is", async () => {
    await recordSignIn(env.STORE, "maya@string.example", "maya", TEAM.id, NOW());
    const plan = await publish("ana@string.example", "org", "Q3 plan");
    slack.members.push({ id: slack.appUser, email: "app@example.invalid", bot: true });
    slack.conversations.C_PRIVATE = { is_channel: true, is_private: true, members: ["U_ANA", "U_MAYA", slack.appUser] };
    slack.overrides.set("auth.test", { ok: false, error: "ratelimited" });
    expect((await pasted([plan.url], "U_ANA", "C_PRIVATE")).unfurls).toEqual({ [plan.url]: PRIVATE });
    slack.overrides.set("auth.test", { ok: true, team_id: "T_STRING" });
    expect((await pasted([plan.url], "U_ANA", "C_PRIVATE")).unfurls).toEqual({ [plan.url]: PRIVATE });
    slack.overrides.delete("auth.test");
    expect(JSON.stringify((await pasted([plan.url], "U_ANA", "C_PRIVATE")).unfurls)).toContain("Q3 plan");
  });

  test("answer a link pasted while a message is written, as Slack's composer asks, showing an org page only once it is sent", async () => {
    const open = await publish("ana@string.example", "public", "Launch");
    const plan = await publish("ana@string.example", "org", "Q3 plan");
    const unfurl = await pasted([open.url, plan.url], "U_ANA", "COMPOSER", "T_STRING", { unfurl_id: "Uf123", source: "composer", message_ts: undefined });
    expect(unfurl).toMatchObject({ unfurl_id: "Uf123", source: "composer" });
    expect(unfurl).not.toHaveProperty("channel");
    expect((unfurl.unfurls as Record<string, unknown>)[plan.url]).toEqual(PRIVATE);
    expect(JSON.stringify((unfurl.unfurls as Record<string, unknown>)[open.url])).toContain("Launch");
  });

  test("ask Slack which workspace the app is in again after it fails to say, and only when a page needs it", async () => {
    await recordSignIn(env.STORE, "maya@string.example", "maya", TEAM.id, NOW());
    const open = await publish("ana@string.example", "public", "Launch");
    const plan = await publish("ana@string.example", "org", "Q3 plan");
    await pasted([open.url], "U_MAYA");
    expect(slack.calls.map((call) => call.method)).toEqual(["chat.unfurl"]);
    slack.overrides.set("auth.test", { ok: false, error: "ratelimited" });
    expect((await pasted([plan.url], "U_MAYA")).unfurls).toEqual({ [plan.url]: PRIVATE });
    slack.overrides.delete("auth.test");
    expect(JSON.stringify((await pasted([plan.url], "U_MAYA")).unfurls)).toContain("Q3 plan");
  });
});
