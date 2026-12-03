import { beforeAll, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { assertConfig } from "./config";
import { contentURL, mintViewToken } from "./content";
import { createService, createSession, getUserByEmail, mintKey, recordSignIn } from "./identity";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";

// One world for the whole matrix. Admins by the rule own S-*; a member of the team owns C-*, published for her by
// Helpdesk, since members do not publish themselves here.
let env = buildEnv();
const config = assertConfig(env);
const ctx = new FakeContext();
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();
/** Whether the Agents page offers a key that acts as the person, which only someone who may publish gets. */
const offersOwnKeys = async (cookie: string) => (await (await send(new Request(`${APP}/agents`, { headers: { cookie } }))).text()).includes('name="acts_as" value="me"');

type Person = { id: string; cookie: string; key?: string };

async function person(email: string, organizationID: string | null, withKey = false): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  if (!withKey) return { id: user.id, cookie };
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, cookie, key: secret };
}

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };

async function callTool(secret: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<ToolResult> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
}

const TITLES = ["S-private", "S-org", "S-public", "C-private", "C-org", "C-public"] as const;
type Title = (typeof TITLES)[number];
const ids = {} as Record<Title, string>;

let ana: Person, ben: Person, ada: Person, cara: Person, dee: Person, eve: Person;
let helpdeskKey: string, helpdeskDelegated: string;
const asCustomer = (email: string) => ({ "x-act-as": email });

beforeAll(async () => {
  ana = await person("ana@string.example", null, true);
  ben = await person("ben@string.example", null, true);
  // An admin of the team by membership rather than by the rule.
  ada = await person("ops@contractor.example", "team");
  await env.STORE.batch([
    { sql: "INSERT INTO organizations (id, name, created_at) VALUES ('team', 'Team', ?)", params: [NOW()] },
    { sql: "INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES ('team', ?, 'admin', ?)", params: [ada.id, NOW()] }
  ]);
  cara = await person("cara@example.com", "team");
  dee = await person("dee@example.com", "team");
  // Someone outside the team, as someone an admin removed from it is.
  eve = await person("eve@example.net", null);
  const helpdesk = await createService(env.STORE, "helpdesk", NOW());
  helpdeskKey = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "plain", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null }, NOW())).secret;
  helpdeskDelegated = (await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: ana.id, expiresAt: null }, NOW())).secret;

  for (const visibility of ["private", "org", "public"]) {
    const staff = await callTool(ana.key ?? "", "publish_artifact", { title: `S-${visibility}`, html: `S-${visibility}`, visibility });
    ids[`S-${visibility}` as Title] = staff.structuredContent.id;
    const customer = await callTool(helpdeskDelegated, "publish_artifact", { title: `C-${visibility}`, html: `C-${visibility}`, visibility }, asCustomer("cara@example.com"));
    ids[`C-${visibility}` as Title] = customer.structuredContent.id;
  }
});

/** What each viewer can open and what they see listed; only the team's pages are listed, and only to its members. */
const MATRIX: Record<string, { opens: Title[]; lists: Title[] }> = {
  "the staff owner": { opens: ["S-private", "S-org", "S-public", "C-org", "C-public"], lists: ["S-private", "S-org", "S-public", "C-org", "C-public"] },
  "other staff": { opens: ["S-org", "S-public", "C-org", "C-public"], lists: ["S-org", "S-public", "C-org", "C-public"] },
  "a team admin": { opens: ["S-org", "S-public", "C-org", "C-public"], lists: ["S-org", "S-public", "C-org", "C-public"] },
  "the customer owner": { opens: ["S-org", "S-public", "C-private", "C-org", "C-public"], lists: ["S-org", "S-public", "C-private", "C-org", "C-public"] },
  "another member": { opens: ["S-org", "S-public", "C-org", "C-public"], lists: ["S-org", "S-public", "C-org", "C-public"] },
  "someone outside the team": { opens: ["S-public", "C-public"], lists: [] },
  "a service key": { opens: ["S-org", "S-public", "C-org", "C-public"], lists: ["S-org", "S-public", "C-org", "C-public"] },
  "a signed-out visitor": { opens: ["S-public", "C-public"], lists: [] }
};

const browsers = (): Record<string, { cookie: string | null; viewerID: string | null }> => ({
  "the staff owner": { cookie: ana.cookie, viewerID: ana.id },
  "other staff": { cookie: ben.cookie, viewerID: ben.id },
  "a team admin": { cookie: ada.cookie, viewerID: ada.id },
  "the customer owner": { cookie: cara.cookie, viewerID: cara.id },
  "another member": { cookie: dee.cookie, viewerID: dee.id },
  "someone outside the team": { cookie: eve.cookie, viewerID: eve.id },
  "a signed-out visitor": { cookie: null, viewerID: null }
});

/** API callers: staff with their own keys, customers through Helpdesk acting for them, and a service key. */
const apiCallers = (): Record<string, { secret: string; headers: Record<string, string> }> => ({
  "the staff owner": { secret: ana.key ?? "", headers: {} },
  "other staff": { secret: ben.key ?? "", headers: {} },
  "the customer owner": { secret: helpdeskDelegated, headers: asCustomer("cara@example.com") },
  "another member": { secret: helpdeskDelegated, headers: asCustomer("dee@example.com") },
  "someone outside the team": { secret: helpdeskDelegated, headers: asCustomer("eve@example.net") },
  "a service key": { secret: helpdeskKey, headers: {} }
});

async function opensInBrowser(cookie: string | null, title: Title): Promise<boolean> {
  const page = await send(new Request(`${APP}/a/${ids[title]}`, { headers: cookie ? { cookie } : {} }));
  return (await page.text()).includes('<iframe class="frame"');
}

async function listedInBrowser(cookie: string): Promise<Title[]> {
  const titles = new Set<Title>();
  for (const tab of ["mine", "org"]) {
    const html = await (await send(new Request(`${APP}/?tab=${tab}`, { headers: { cookie } }))).text();
    for (const match of html.matchAll(/<h3><a href="\/a\/[\w-]+">([^<]+)<\/a><\/h3>/g)) titles.add(match[1] as Title);
  }
  return [...titles].sort();
}

async function servedByContentHost(viewerID: string | null, title: Title): Promise<boolean> {
  const token = await mintViewToken(config, { artifactID: ids[title], version: 1, viewerID });
  return (await send(new Request(contentURL(config, token)))).status === 200;
}

const sorted = (titles: Title[]) => [...titles].sort();

const BROWSER_VIEWERS = Object.keys(MATRIX).filter((viewer) => viewer !== "a service key");
const API_VIEWERS = Object.keys(MATRIX).filter((viewer) => viewer !== "a team admin" && viewer !== "a signed-out visitor");

describe("who can open and who sees what listed", () => {
  for (const viewer of BROWSER_VIEWERS) {
    const expected = MATRIX[viewer];
    test(`${viewer}: the viewer page, the content host and the gallery`, async () => {
      const browser = browsers()[viewer];
      for (const title of TITLES) {
        const opens = expected.opens.includes(title);
        expect({ title, page: await opensInBrowser(browser.cookie, title) }).toEqual({ title, page: opens });
        expect({ title, content: await servedByContentHost(browser.viewerID, title) }).toEqual({ title, content: opens });
      }
      if (browser.cookie) expect(await listedInBrowser(browser.cookie)).toEqual(sorted(expected.lists));
    });
  }

  for (const viewer of API_VIEWERS) {
    const expected = MATRIX[viewer];
    test(`${viewer}: MCP read and list, and the REST read`, async () => {
      const api = apiCallers()[viewer];
      for (const title of TITLES) {
        const opens = expected.opens.includes(title);
        const read = await callTool(api.secret, "read_artifact", { artifact_id: ids[title] }, api.headers);
        expect({ title, mcp: read.isError !== true }).toEqual({ title, mcp: opens });
        const rest = await send(new Request(`${APP}/api/v1/artifacts/${ids[title]}`, { headers: { authorization: `Bearer ${api.secret}`, ...api.headers } }));
        expect({ title, rest: rest.status }).toEqual({ title, rest: opens ? 200 : 404 });
      }
      for (const scope of ["all", "mine", "org", "public"]) {
        const listed = await callTool(api.secret, "list_artifacts", { scope, limit: 100 }, api.headers);
        const titles = listed.structuredContent.artifacts.map((artifact: { title: Title }) => artifact.title) as Title[];
        for (const title of titles) expect(expected.lists).toContain(title);
        if (scope === "all") expect(sorted(titles)).toEqual(sorted(expected.lists));
      }
    });
  }

  test("a team admin cannot open, list or delete a member's private page, nor delete their team page", async () => {
    expect(await opensInBrowser(ada.cookie, "C-private")).toBe(false);
    expect(await listedInBrowser(ada.cookie)).not.toContain("C-private");
    const hidden = await send(new Request(`${APP}/a/${ids["C-private"]}/delete`, { method: "POST", headers: { cookie: ada.cookie, origin: APP }, body: new URLSearchParams() }));
    expect(hidden.status).toBe(404);
    const shown = await send(new Request(`${APP}/a/${ids["C-org"]}/delete`, { method: "POST", headers: { cookie: ada.cookie, origin: APP }, body: new URLSearchParams() }));
    expect(shown.status).toBe(403);
    expect(await opensInBrowser(cara.cookie, "C-org")).toBe(true);
  });
});

describe("customers", () => {
  test("change the visibility of their own artifacts and delete them in the browser, and org records the team", async () => {
    const page = await (await send(new Request(`${APP}/a/${ids["C-private"]}`, { headers: { cookie: cara.cookie } }))).text();
    expect(page).toContain('<option value="org">My team</option>');
    const settings = (visibility: string) =>
      send(new Request(`${APP}/a/${ids["C-private"]}/settings`, { method: "POST", headers: { cookie: cara.cookie, origin: APP }, body: new URLSearchParams({ visibility }) }));
    expect((await settings("org")).status).toBe(303);
    expect(await opensInBrowser(dee.cookie, "C-private")).toBe(true);
    const event = await env.STORE.first<{ detail: string }>("SELECT detail FROM events WHERE artifact_id = ? AND action = 'artifact.settings' ORDER BY id DESC", [
      ids["C-private"]
    ]);
    expect(JSON.parse(event?.detail ?? "{}")).toEqual({ visibility: "org", organization_id: "team", surface: "browser" });
    expect((await settings("private")).status).toBe(303);
    expect(await opensInBrowser(dee.cookie, "C-private")).toBe(false);

    const scratch = await callTool(helpdeskDelegated, "publish_artifact", { title: "Scratch", html: "x" }, asCustomer("cara@example.com"));
    const deleted = await send(new Request(`${APP}/a/${scratch.structuredContent.id}/delete`, { method: "POST", headers: { cookie: cara.cookie, origin: APP }, body: new URLSearchParams() }));
    expect(deleted.status).toBe(303);
  });

  test("outside the team are not offered org, and are refused it", async () => {
    const loner = await person("solo@example.org", null);
    const created = await callTool(helpdeskDelegated, "publish_artifact", { title: "Solo", html: "x" }, { "x-act-as": "solo@example.org" });
    const page = await (await send(new Request(`${APP}/a/${created.structuredContent.id}`, { headers: { cookie: loner.cookie } }))).text();
    expect(page).not.toContain('<option value="org"');
    const org = await send(new Request(`${APP}/a/${created.structuredContent.id}/settings`, { method: "POST", headers: { cookie: loner.cookie, origin: APP }, body: new URLSearchParams({ visibility: "org" }) }));
    expect(org.status).toBe(400);
    expect(await org.text()).toContain("has no team");
  });

  test("cannot create keys that act as them, and cannot publish or edit through the browser, REST or MCP", async () => {
    expect(await offersOwnKeys(cara.cookie)).toBe(false);
    const keyForm = new URLSearchParams({ name: "mine", scope: "write", expires_days: "90" });
    expect((await send(new Request(`${APP}/keys`, { method: "POST", headers: { cookie: cara.cookie, origin: APP }, body: keyForm }))).status).toBe(403);
    const asThem = new URLSearchParams({ name: "mine", scope: "write", expires_days: "90", acts_as: "me" });
    expect((await send(new Request(`${APP}/agents/keys`, { method: "POST", headers: { cookie: cara.cookie, origin: APP }, body: asThem }))).status).toBe(403);
    expect(await env.STORE.first<{ n: number }>("SELECT COUNT(*) AS n FROM api_keys WHERE principal_id = ?", [cara.id])).toEqual({ n: 0 });

    // A browser session is never an API credential.
    const viaSession = await send(new Request(`${APP}/api/v1/artifacts`, { method: "POST", headers: { cookie: cara.cookie, "content-type": "application/json" }, body: JSON.stringify({ title: "x", html: "x" }) }));
    expect(viaSession.status).toBe(401);

    // A key that reached a customer anyway still cannot publish or edit.
    const { secret } = await mintKey(env.STORE, { principalID: cara.id, name: "stray", scope: "write", canActAs: false, createdBy: cara.id, expiresAt: null }, NOW());
    const viaMCP = await callTool(secret, "publish_artifact", { title: "Hosted on your domain", html: "x" });
    expect(viaMCP.isError).toBe(true);
    expect(viaMCP.content[0].text).toContain("Only the instance's admins and services publish");
    const viaREST = await send(new Request(`${APP}/api/v1/artifacts`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify({ title: "x", html: "x" }) }));
    expect(viaREST.status).toBe(403);
    const nextVersion = await callTool(secret, "publish_artifact", { artifact_id: ids["C-public"], html: "defaced" });
    expect(nextVersion.isError).toBe(true);
    const retitle = await callTool(secret, "update_artifact_settings", { artifact_id: ids["C-public"], title: "Defaced" });
    expect(retitle.isError).toBe(true);
    const visibility = await callTool(secret, "update_artifact_settings", { artifact_id: ids["C-public"], visibility: "public" });
    expect(visibility.isError).toBeUndefined();
  });
});

// The multi-organization mode's header, in a world of its own: staff in organization 18, customers in 42 and 77.
