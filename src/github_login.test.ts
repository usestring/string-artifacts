import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { sha256Base64URL } from "./crypto_helpers";
import { getUserByEmail } from "./identity";
import { GITHUB_API, GITHUB_AUTHORIZE, GITHUB_TOKEN } from "./login/github";
import { sessionCookieFrom } from "./testing/fake_issuer";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";

type Email = { email: string; primary: boolean; verified: boolean };

/** GitHub's OAuth endpoints and the two API calls sign-in makes, through a stubbed fetch. */
class FakeGitHub {
  user: Record<string, unknown> = { id: 4242, login: "octocat", name: "Mona Octocat" };
  emails: Email[] = [{ email: "Mona@Example.com", primary: true, verified: true }];
  tokenError: string | null = null;
  readonly calls: string[] = [];
  readonly tokenForms: Record<string, string>[] = [];
  private readonly grants = new Map<string, { challenge: string; redirectURI: string }>();

  approve(authorize: URL): string {
    const code = `code_${this.grants.size + 1}`;
    this.grants.set(code, { challenge: authorize.searchParams.get("code_challenge") ?? "", redirectURI: authorize.searchParams.get("redirect_uri") ?? "" });
    return code;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    const realFetch = globalThis.fetch;
    globalThis.fetch = this.fetch as typeof fetch;
    try {
      return await work();
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  async signIn(send: (request: Request) => Promise<Response>): Promise<Response> {
    const login = await send(new Request(`${APP}/auth/login?return=/about`));
    const authorize = new URL(login.headers.get("location") ?? "");
    const params = new URLSearchParams({ code: this.approve(authorize), state: authorize.searchParams.get("state") ?? "" });
    return this.run(() => send(new Request(`${APP}/auth/callback?${params}`, { headers: { cookie: (login.headers.get("set-cookie") ?? "").split(";")[0] } })));
  }

  private readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    this.calls.push(request.url);
    if (request.url === GITHUB_TOKEN && request.method === "POST") {
      const form = Object.fromEntries(new URLSearchParams(await request.text()));
      this.tokenForms.push(form);
      const grant = this.grants.get(form.code);
      const valid =
        grant !== undefined &&
        form.client_id === "artifacts-client" &&
        form.client_secret === "client-secret" &&
        form.redirect_uri === grant.redirectURI &&
        (await sha256Base64URL(form.code_verifier ?? "")) === grant.challenge;
      // GitHub reports a bad code with 200 and an error field.
      if (this.tokenError || !valid) return Response.json({ error: this.tokenError ?? "bad_verification_code" });
      return Response.json({ access_token: "gho_token", token_type: "bearer", scope: "read:user,user:email" });
    }
    if (request.headers.get("authorization") !== "Bearer gho_token" || !request.headers.get("user-agent")) return new Response("{}", { status: 401 });
    if (request.url === `${GITHUB_API}/user`) return Response.json(this.user);
    if (request.url === `${GITHUB_API}/user/emails`) return Response.json(this.emails);
    throw new Error(`the fake GitHub has no ${request.method} ${request.url}`);
  };
}

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
let gitHub: FakeGitHub;

beforeEach(() => {
  env = buildEnv({ AUTH_PROVIDER: "github", AUTH_ISSUER: undefined, AUTH_ADMIN_RULE: "emails:mona@example.com" });
  ctx = new FakeContext();
  gitHub = new FakeGitHub();
});

const send = (request: Request) => worker.fetch(request, env, ctx);

describe("signing in with GitHub", () => {
  test("asks for the profile and email scopes with PKCE and state", async () => {
    const login = await send(new Request(`${APP}/auth/login`));
    const authorize = new URL(login.headers.get("location") ?? "");
    expect(`${authorize.origin}${authorize.pathname}`).toBe(GITHUB_AUTHORIZE);
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
      client_id: "artifacts-client",
      redirect_uri: `${APP}/auth/callback`,
      scope: "read:user user:email",
      code_challenge_method: "S256"
    });
    expect(authorize.searchParams.get("state")?.length).toBeGreaterThan(40);
  });

  test("signs in with the verified primary email, named from the profile, with the admin rule applied", async () => {
    const response = await gitHub.signIn(send);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/about");
    const cookie = sessionCookieFrom(response) ?? "";
    expect((await send(new Request(`${APP}/admin`, { headers: { cookie } }))).status).toBe(200);
    expect(await getUserByEmail(env.STORE, "mona@example.com")).toMatchObject({ name: "Mona Octocat", organization_id: "team" });
    expect(gitHub.tokenForms[0].code_verifier?.length).toBeGreaterThan(40);
    expect(gitHub.calls.sort()).toEqual([GITHUB_TOKEN, `${GITHUB_API}/user`, `${GITHUB_API}/user/emails`].sort());
  });

  test("falls back to the login for a profile with no name", async () => {
    gitHub.user = { id: 4242, login: "octocat", name: null };
    await gitHub.signIn(send);
    expect((await getUserByEmail(env.STORE, "mona@example.com"))?.name).toBe("octocat");
  });

  test("refuses an account whose primary email is unverified, never using another verified address", async () => {
    gitHub.emails = [
      { email: "mona@example.com", primary: true, verified: false },
      { email: "other@example.com", primary: false, verified: true }
    ];
    const response = await gitHub.signIn(send);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no verified primary email address");
    expect(sessionCookieFrom(response)).toBeNull();
    expect(await getUserByEmail(env.STORE, "other@example.com")).toBeNull();
  });

  test("refuses a code GitHub rejects, though it answers 200", async () => {
    gitHub.tokenError = "bad_verification_code";
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await gitHub.signIn(send);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("expired or was opened in another browser");
      expect(JSON.parse(String(log.mock.calls[0][0])).reason).toBe("GitHub refused the code: bad_verification_code");
    } finally {
      log.mockRestore();
    }
    expect(gitHub.calls).toEqual([GITHUB_TOKEN]);
  });

  test("anyone the rule does not name is a member", async () => {
    gitHub.emails = [{ email: "guest@example.com", primary: true, verified: true }];
    const cookie = sessionCookieFrom(await gitHub.signIn(send)) ?? "";
    expect((await send(new Request(`${APP}/admin`, { headers: { cookie } }))).status).toBe(404);
  });
});
