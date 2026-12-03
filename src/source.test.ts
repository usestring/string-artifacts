import { TEAM } from "./config";
import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { createSession, mintKey, recordSignIn } from "./identity";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

type Person = { id: string; cookie: string; key: string };

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

async function person(email: string): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], TEAM.id, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, cookie, key: secret };
}

async function tool(secret: string, name: string, args: Record<string, unknown>): Promise<any> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  const result = ((await response.json()) as { result: { isError?: boolean; structuredContent?: any; content: { text: string }[] } }).result;
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

const page = (path: string, cookie?: string) => send(new Request(`${APP}${path}`, { headers: cookie ? { cookie } : {} }));
const answer = async (path: string, cookie?: string) => {
  const response = await page(path, cookie);
  return { status: response.status, type: response.headers.get("content-type"), location: response.headers.get("location"), body: await response.text() };
};
/** The viewer bar's last control: each sits on its own line, and the bar ends with `</div></section>`. */
const lastControl = async (path: string, cookie?: string) => {
  const actions = ((await (await page(path, cookie)).text()).match(/<div class="actions">([\s\S]*?)<\/div><\/section>/)?.[1] ?? "").trim();
  return actions.slice(actions.lastIndexOf("\n") + 1);
};
const copyLink = (id: string, version: number) =>
  `<a class="button icon" href="/a/${id}/source?v=${version}" target="_blank" rel="noopener" aria-label="Copy contents" data-tip="Copy contents" data-copy-source>`;
/** The index.html a single-file publish wraps its file in. */
const shows = (file: string) => ({ path: "index.html", content: `<!doctype html><title>${file}</title><a href="${file}" download>Download ${file}</a>` });

describe("Copy contents", () => {
  test("comes last in the bar and reads the version in view as plain text, never as a page", async () => {
    const ana = await person("ana@string.example");
    const first = "<!doctype html><h1>One</h1><script>alert(1)</script>";
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: first, visibility: "org" })).id;
    await tool(ana.key, "publish_artifact", { artifact_id: id, html: "<h1>Two</h1>" });

    expect(await lastControl(`/a/${id}`, ana.cookie)).toStartWith(copyLink(id, 2));
    expect(await lastControl(`/a/${id}?v=1`, ana.cookie)).toStartWith(copyLink(id, 1));
    for (const [version, text] of [[1, first], [2, "<h1>Two</h1>"]] as const) {
      const response = await page(`/a/${id}/source?v=${version}`, ana.cookie);
      expect([response.status, response.headers.get("content-type"), response.headers.get("x-content-type-options"), await response.text()]).toEqual([
        200,
        "text/plain; charset=utf-8",
        "nosniff",
        text
      ]);
    }
    expect(await (await page(`/a/${id}/source`, ana.cookie)).text()).toBe("<h1>Two</h1>");
  });

  test("refuses whoever the viewer page refuses, the same way", async () => {
    const ana = await person("ana@string.example");
    const vic = await person("vic@string.example");
    const id = (await tool(ana.key, "publish_artifact", { title: "Private plan", html: "<h1>Plan</h1>" })).id;

    const refused = await answer(`/a/${id}?v=1`, vic.cookie);
    expect([refused.status, refused.body]).toEqual([404, expect.stringContaining("No such artifact, or you cannot see it")]);
    expect(await answer(`/a/${id}/source?v=1`, vic.cookie)).toEqual(refused);
    // Signed out, both ask for a sign-in that comes back to the address asked for.
    for (const path of [`/a/${id}?v=1`, `/a/${id}/source?v=1`]) {
      expect(await answer(path)).toMatchObject({ status: 302, location: `/auth/login?return=${encodeURIComponent(path)}` });
    }
    for (const version of ["x", "9"]) expect(await answer(`/a/${id}/source?v=${version}`, ana.cookie)).toEqual(await answer(`/a/${id}?v=${version}`, ana.cookie));
    await tool(ana.key, "delete_artifact", { artifact_id: id });
    const deleted = await answer(`/a/${id}`, ana.cookie);
    expect(deleted.status).toBe(410);
    expect(await answer(`/a/${id}/source`, ana.cookie)).toEqual(deleted);
  });

  test("copies a text file published on its own as itself, and an image or a PDF has no button and no route", async () => {
    const ana = await person("ana@string.example");
    const publish = async (files: Record<string, string>[]) => tool(ana.key, "publish_artifact", { title: "One file", files, visibility: "public" });
    const notes = "# Notes\n\n- one <b>bold</b> claim\n";
    const markdown = await publish([{ path: "notes.md", content: notes }, shows("notes.md")]);
    expect(await answer(`/a/${markdown.id}/source?v=1`)).toMatchObject({ status: 200, type: "text/plain; charset=utf-8", body: notes });
    // Signed out on a public page the button alone loads viewer.js; a share link's page has no button.
    const html = await (await page(`/a/${markdown.id}`)).text();
    expect([html.includes(copyLink(markdown.id, 1)), html.includes('<script defer src="/ui/viewer.js"></script>')]).toEqual([true, true]);
    expect(await (await send(new Request(markdown.public_url))).text()).not.toContain("data-copy-source");

    // A knowledge entry is the same shape: its entry.md beside the page made from it.
    const entry = (await tool(ana.key, "write_entry", { title: "Runbook", format: "markdown", content: "# Deploy\n\nUse the deploy workflow.\n" })).id;
    expect((await answer(`/a/${entry}/source?v=1`, ana.cookie)).body).toBe("# Deploy\n\nUse the deploy workflow.\n");

    // A page with files of its own is copied as its index.html.
    const app = await publish([{ path: "index.html", content: "<script src=app.js></script>" }, { path: "app.js", content: "document.title = 'App';" }]);
    expect((await answer(`/a/${app.id}/source?v=1`)).body).toBe("<script src=app.js></script>");

    for (const file of [{ path: "chart.png", content: "iVBORw0KGgo=", encoding: "base64" }, { path: "report.pdf", content: btoa("%PDF-1.7\n%%EOF\n"), encoding: "base64" }]) {
      const { id } = await publish([file, shows(file.path)]);
      const viewer = await (await page(`/a/${id}`, ana.cookie)).text();
      expect({ file: file.path, button: viewer.includes("data-copy-source"), route: viewer.includes(`/a/${id}/source`) }).toEqual({ file: file.path, button: false, route: false });
      expect((await (await page(`/a/${id}`)).text()).includes("/ui/viewer.js")).toBe(false);
      for (const cookie of [ana.cookie, undefined]) {
        expect(await answer(`/a/${id}/source?v=1`, cookie)).toMatchObject({ status: 404, type: "text/html; charset=utf-8", body: expect.stringContaining("This version has no text to copy") });
      }
    }
  });
});
