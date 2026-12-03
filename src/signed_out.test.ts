import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { createService, createSession, mintKey, recordSignIn } from "./identity";
import { FakeClerk, sessionCookieFrom, type Account } from "./testing/fake_clerk";
import { APP, buildEnv, CLERK, FakeContext } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
let clerk: FakeClerk;
let privateID: string;
let publicID: string;

const CARA: Account = { sub: "user_cara", email: "cara@example.com", emailVerified: true, name: "Cara" };
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

async function publishForCara(delegated: string, title: string, visibility: string): Promise<string> {
  const response = await send(
    new Request(`${APP}/api/v1/artifacts`, {
      method: "POST",
      headers: { authorization: `Bearer ${delegated}`, "content-type": "application/json", "x-act-as": CARA.email },
      body: JSON.stringify({ title, html: `<p>${title}</p>`, visibility })
    })
  );
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

beforeEach(async () => {
  env = buildEnv();
  ctx = new FakeContext();
  clerk = await FakeClerk.create();
  const helpdesk = await createService(env.STORE, "helpdesk", NOW());
  const { secret } = await mintKey(env.STORE, { principalID: helpdesk.id, name: "delegated", scope: "write", canActAs: true, createdBy: helpdesk.id, expiresAt: null }, NOW());
  privateID = await publishForCara(secret, "Cara's draft", "private");
  publicID = await publishForCara(secret, "Cara's public page", "public");
});

/** Follows a redirect to /auth/login the way a browser would: on to Clerk, approved there, and back. */
async function signInFrom(location: string, account: Account): Promise<Response> {
  const login = await send(new Request(new URL(location, APP)));
  expect(login.status).toBe(302);
  const authorize = new URL(login.headers.get("location") ?? "");
  expect(authorize.origin).toBe(CLERK);
  const params = new URLSearchParams({ code: clerk.approve(authorize, account), state: authorize.searchParams.get("state") ?? "", iss: CLERK });
  const loginCookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  return clerk.run(() => send(new Request(`${APP}/auth/callback?${params}`, { headers: { cookie: loginCookie } })));
}

describe("a signed-out visitor", () => {
  test("goes straight to sign-in from any app page, carrying the path and query", async () => {
    for (const path of ["/", "/?tab=org&q=report", `/a/${privateID}`, `/a/${privateID}?v=1`, "/keys", "/admin", "/no-such-page"]) {
      const response = await send(new Request(`${APP}${path}`));
      expect({ path, status: response.status }).toEqual({ path, status: 302 });
      expect(response.headers.get("location")).toBe(`/auth/login?return=${encodeURIComponent(path)}`);
      expect(await response.text()).toBe("");
    }
  });

  test("whose form post finds no session goes to sign-in, then back to the page the form was on", async () => {
    const forms: [string, string][] = [
      [`/a/${privateID}/settings`, `/a/${privateID}`],
      [`/a/${privateID}/delete`, `/a/${privateID}`],
      [`/a/${privateID}/restore`, "/?tab=trash"],
      [`/a/${privateID}/purge`, "/?tab=trash"],
      ["/keys", "/keys"],
      ["/admin/services", "/admin"]
    ];
    for (const [path, page] of forms) {
      const response = await send(new Request(`${APP}${path}`, { method: "POST", headers: { origin: APP }, body: new URLSearchParams() }));
      expect({ path, status: response.status }).toEqual({ path, status: 303 });
      expect(response.headers.get("location")).toBe(`/auth/login?return=${encodeURIComponent(page)}`);
    }
  });

  test("still sees a public artifact, with no redirect", async () => {
    const response = await send(new Request(`${APP}/a/${publicID}`));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<iframe class="frame"');
  });

  test("lands on the private page they clicked once signed in", async () => {
    const clicked = await send(new Request(`${APP}/a/${privateID}`));
    const back = await signInFrom(clicked.headers.get("location") ?? "", CARA);
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toBe(`/a/${privateID}`);
    const page = await send(new Request(`${APP}/a/${privateID}`, { headers: { cookie: sessionCookieFrom(back) ?? "" } }));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<iframe class="frame"');
  });

  test("lands on the gallery after signing in from /", async () => {
    const back = await signInFrom((await send(new Request(`${APP}/`))).headers.get("location") ?? "", CARA);
    expect(back.headers.get("location")).toBe("/");
    const gallery = await send(new Request(`${APP}/`, { headers: { cookie: sessionCookieFrom(back) ?? "" } }));
    expect(gallery.status).toBe(200);
    expect(await gallery.text()).toContain("Cara&#39;s draft");
  });
});

describe("a refused sign-in", () => {
  /** A page with the reason and a link to try again, and nothing that sends the browser anywhere itself. */
  async function expectRefusalPage(response: Response, reason: string, returnPath: string) {
    expect(response.status).toBe(403);
    expect(response.headers.get("location")).toBeNull();
    expect(sessionCookieFrom(response)).toBeNull();
    const html = await response.text();
    expect(html).toContain(reason);
    expect(html).toContain(`<a class="button primary" href="/auth/login?return=${encodeURIComponent(returnPath)}">Try again</a>`);
    expect(html).not.toMatch(/http-equiv|location\.(href|assign|replace)|<script(?! src="\/ui\/theme\.js">)/i);
  }

  test("for an unverified email, offers to try again toward the page that was clicked", async () => {
    const clicked = await send(new Request(`${APP}/a/${privateID}`));
    const refused = await signInFrom(clicked.headers.get("location") ?? "", { ...CARA, emailVerified: false });
    await expectRefusalPage(refused, "Verify your email address", `/a/${privateID}`);
  });

  test("for a disabled account", async () => {
    await recordSignIn(env.STORE, CARA.email, "Cara", "team", NOW());
    await env.STORE.run("UPDATE principals SET disabled_at = ? WHERE email = ?", [NOW(), CARA.email]);
    await expectRefusalPage(await signInFrom("/auth/login?return=%2F", CARA), "disabled by an admin", "/");
  });

  test("for a state that is missing or not this browser's, and for an error from Clerk, without calling Clerk", async () => {
    await expectRefusalPage(await send(new Request(`${APP}/auth/callback?code=x&state=y`)), "expired or was opened in another browser", "/");
    const login = await send(new Request(`${APP}/auth/login?return=${encodeURIComponent(`/a/${privateID}`)}`));
    const loginCookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    const mismatched = await send(new Request(`${APP}/auth/callback?code=x&state=forged`, { headers: { cookie: loginCookie } }));
    await expectRefusalPage(mismatched, "expired or was opened in another browser", `/a/${privateID}`);
    const state = new URL(login.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const denied = await send(new Request(`${APP}/auth/callback?error=access_denied&state=${state}`, { headers: { cookie: loginCookie } }));
    await expectRefusalPage(denied, "Sign-in did not finish", `/a/${privateID}`);
    expect(clerk.calls).toEqual([]);
  });
});

describe("a sign-in carried into another browser", () => {
  /** Starts sign-in toward `path` in one browser and returns where Clerk sends the other browser, which has none of its cookie. */
  async function callbackInOtherBrowser(path: string, account: Account = CARA): Promise<URL> {
    const login = await send(new Request(`${APP}/auth/login?return=${encodeURIComponent(path)}`));
    const authorize = new URL(login.headers.get("location") ?? "");
    const params = new URLSearchParams({ code: clerk.approve(authorize, account), state: authorize.searchParams.get("state") ?? "", iss: CLERK });
    return new URL(`${APP}/auth/callback?${params}`);
  }

  test("signs in afresh in the new browser and lands on the page the first one was heading to", async () => {
    const path = `/a/${privateID}?v=1`;
    const restart = await send(new Request(await callbackInOtherBrowser(path)));
    expect(restart.status).toBe(302);
    expect(new URL(restart.headers.get("location") ?? "").origin).toBe(CLERK);
    expect(sessionCookieFrom(restart)).toBeNull();
    const authorize = new URL(restart.headers.get("location") ?? "");
    const params = new URLSearchParams({ code: clerk.approve(authorize, CARA), state: authorize.searchParams.get("state") ?? "", iss: CLERK });
    const loginCookie = (restart.headers.get("set-cookie") ?? "").split(";")[0];
    const landed = await clerk.run(() => send(new Request(`${APP}/auth/callback?${params}`, { headers: { cookie: loginCookie } })));
    expect(landed.headers.get("location")).toBe(path);
    expect(await send(new Request(`${APP}${path}`, { headers: { cookie: sessionCookieFrom(landed) ?? "" } }))).toHaveProperty("status", 200);
  });

  test("goes straight to the page in a browser already signed in, redeeming nothing", async () => {
    const cookie = sessionCookieFrom(await signInFrom("/auth/login?return=%2F", CARA)) ?? "";
    const calls = clerk.calls.length;
    const response = await send(new Request(await callbackInOtherBrowser(`/a/${privateID}`), { headers: { cookie } }));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`/a/${privateID}`);
    expect(clerk.calls.length).toBe(calls);
  });

  test("a restart that loses its cookie too gets the refusal page, still heading to the page", async () => {
    const restart = await send(new Request(await callbackInOtherBrowser(`/a/${privateID}`)));
    const again = new URL(restart.headers.get("location") ?? "");
    const params = new URLSearchParams({ code: clerk.approve(again, CARA), state: again.searchParams.get("state") ?? "", iss: CLERK });
    const refused = await send(new Request(`${APP}/auth/callback?${params}`));
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain(`href="/auth/login?return=${encodeURIComponent(`/a/${privateID}`)}"`);
  });

  test("keeps the return path out of the state the provider sees", async () => {
    const login = await send(new Request(`${APP}/auth/login?return=${encodeURIComponent("/s/share-token-secret")}`));
    expect(login.headers.get("location")).not.toContain("share-token-secret");
  });
});

describe("signing out", () => {
  test("ends the session and lands on a signed-out page that stays put, whose link starts sign-in", async () => {
    const cookie = sessionCookieFrom(await signInFrom("/auth/login?return=%2F", CARA)) ?? "";
    const out = await send(new Request(`${APP}/auth/logout`, { method: "POST", headers: { cookie, origin: APP } }));
    expect(out.status).toBe(302);
    expect(out.headers.get("location")).toBe("/signed-out");
    expect(out.headers.get("set-cookie")).toStartWith(`${SESSION_COOKIE}=; `);
    expect((await send(new Request(`${APP}/`, { headers: { cookie } }))).headers.get("location")).toBe("/auth/login?return=%2F");

    const page = await send(new Request(`${APP}/signed-out`));
    expect(page.status).toBe(200);
    expect(page.headers.get("location")).toBeNull();
    const html = await page.text();
    expect(html).toContain("You're signed out of String Artifacts");
    expect(html).not.toMatch(/http-equiv|location\.(href|assign|replace)|<script(?! src="\/ui\/theme\.js">)/i);
    // The header's own Sign in button is hidden, so the page offers one way back in.
    expect(html.match(/href="\/auth\/login/g)).toHaveLength(1);
    const href = html.match(/<a class="button primary" href="([^"]+)">Sign in<\/a>/)?.[1] ?? "";
    expect(href).toBe("/auth/login?return=%2F");
    const login = await send(new Request(`${APP}${href}`));
    expect(new URL(login.headers.get("location") ?? "").origin).toBe(CLERK);
  });

  test("a signed-in visit to the signed-out page goes to the gallery", async () => {
    const cookie = sessionCookieFrom(await signInFrom("/auth/login?return=%2F", CARA)) ?? "";
    const response = await send(new Request(`${APP}/signed-out`, { headers: { cookie } }));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");
  });
});

describe("a signed-in viewer", () => {
  test("without access gets the not-found page, never a redirect back to sign-in", async () => {
    const eve = await recordSignIn(env.STORE, "eve@example.net", "Eve", null, NOW());
    const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, eve.id, new Date(), 1)}`;
    for (const path of [`/a/${privateID}`, "/admin"]) {
      const response = await send(new Request(`${APP}${path}`, { headers: { cookie } }));
      expect({ path, status: response.status }).toEqual({ path, status: 404 });
      expect(response.headers.get("location")).toBeNull();
    }
    expect((await send(new Request(`${APP}/agents`, { headers: { cookie } }))).headers.get("location")).toBeNull();
  });
});

test("/mcp and /api still answer a missing key with 401 JSON", async () => {
  const mcp = await send(new Request(`${APP}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }));
  const api = await send(new Request(`${APP}/api/v1/me`));
  for (const response of [mcp, api]) {
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toStartWith("application/json");
    expect(response.headers.get("location")).toBeNull();
    expect(((await response.json()) as { error: { message: string } }).error.message).toContain("API key");
  }
});
