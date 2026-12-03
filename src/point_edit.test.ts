import { TEAM } from "./config";
import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { LINKS_TAG } from "./content";
import { sha256Hex } from "./crypto_helpers";
import { createSession, mintKey, recordSignIn } from "./identity";
import { textRuns } from "./html_source";
import { planPointEdit, type PointEdit } from "./point_edit";
import { APP, buildEnv, CONTENT, FakeContext } from "./testing/fakes";
import { asServed } from "./testing/pages";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; cookie: string; key: string };

const PAGE = `<!doctype html><html><head><title>Plan</title></head><body>
<h1 title="Plan for Acme">Plan</h1>
<p>We work with Acme on this.</p>
<ul><li>Yes</li><li>Yes</li></ul>
<!-- Acme -->
<script>document.body.dataset.who = "Acme";</script>
</body></html>`;
/** Two copies of "Yes" with the same texts either side, which only their place tells apart. */
const TWICE = "<p>A</p><p>Yes</p><p>B</p><p>A</p><p>Yes</p><p>B</p>";

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

/** What the edit script reports for the nth text equal to `text`, on a page that shows its source as it is. */
function reported(html: string, text: string, nth = 1): Pick<PointEdit, "preceding" | "following" | "occurrence" | "count"> {
  const texts = textRuns(html)
    .filter((run) => /\S/.test(run.text))
    .map((run) => run.text);
  const around = (index: number) => [(texts[index - 1] ?? "").slice(-200), (texts[index + 1] ?? "").slice(0, 200)];
  const copies = texts.flatMap((candidate, index) => (candidate === text ? [index] : []));
  const mine = copies[nth - 1];
  const [preceding, following] = around(mine);
  const same = copies.filter((index) => around(index)[0] === preceding && around(index)[1] === following);
  return { preceding, following, occurrence: same.indexOf(mine) + 1, count: same.length };
}

const plan = (html: string, text: string, replaceWith: string, nth = 1, overrides: Partial<PointEdit> = {}) =>
  planPointEdit(html, { text, replaceWith, ...reported(html, text, nth), ...overrides });
const edited = (html: string, text: string, replaceWith: string, nth = 1) => plan(html, text, replaceWith, nth).content;
const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
};

describe("planPointEdit", () => {
  test("changes only the characters that changed, and names the change in words", () => {
    const html = "<p>We work with Acme on this.</p>";
    const removed = plan(html, "We work with Acme on this.", "We work with on this.");
    expect(removed.content).toBe("<p>We work with on this.</p>");
    expect([removed.text, removed.message, removed.before, removed.after]).toEqual(["We work with on this.", "Removed “Acme”", "Acme ", ""]);
    expect(plan(html, "We work with Acme on this.", "We work with a partner on this.").message).toBe("Changed “Acme” to “a partner”");
    expect(plan(html, "We work with Acme on this.", "We work closely with Acme on this.").message).toBe("Added “closely”");
    expect(plan("<p>the cats sat</p>", "the cats sat", "the cars sat").message).toBe("Changed “cats” to “cars”");
    expect(plan(html, "We work with Acme on this.", "We work  with Acme on this.").message).toBe("Changed spacing");
  });

  test("keeps character references and line breaks it did not touch, and escapes what was typed", () => {
    expect(edited("<p>Tom &amp; Jerry&nbsp;Show</p>", "Tom & Jerry\u00a0Show", "Tom & Jerry\u00a0Show live")).toBe("<p>Tom &amp; Jerry&nbsp;Show live</p>");
    expect(edited("<p>A&#8212;B &#x2014; C</p>", "A—B — C", "A—B — D")).toBe("<p>A&#8212;B &#x2014; D</p>");
    expect(edited("<p>one\r\ntwo</p>", "one\ntwo", "one\nthree")).toBe("<p>one\r\nthree</p>");
    expect(edited("<pre>\nlet x = 1;</pre>", "let x = 1;", "let x = 2;")).toBe("<pre>\nlet x = 2;</pre>");
    expect(edited("<p>Hello</p>", "Hello", "Hello <b>bold</b> & more")).toBe("<p>Hello &lt;b&gt;bold&lt;/b&gt; &amp; more</p>");
    expect(edited("<p>I 😀 it</p>", "I 😀 it", "I 😁 it")).toBe("<p>I 😁 it</p>");
    // An editable span writes a typed space as a no-break space; only what was typed turns back into spaces.
    expect(plan("<p>Hello world</p>", "Hello world", "Hello\u00a0")).toMatchObject({ content: "<p>Hello </p>", text: "Hello " });
    expect(edited("<p>10&nbsp;km away</p>", "10\u00a0km away", "10\u00a0km far\u00a0away")).toBe("<p>10&nbsp;km far away</p>");
    expect(refusal(() => plan("<p>a b</p>", "a b", "a\u00a0b"))).toBe("Nothing changed");
  });

  test("never lets a change join what the source left unescaped into a tag or a reference", () => {
    expect(edited("<p>x < y</p>", "x < y", "x <y")).toBe("<p>x &lt;y</p>");
    expect(edited("<p>a < b</p>", "a < b", "a <img src=x onerror=alert(1)> b")).toBe("<p>a &lt;img src=x onerror=alert(1)&gt; b</p>");
    expect(edited("<p>Tips & notes</p>", "Tips & notes", "Tips &notes")).toBe("<p>Tips &amp;notes</p>");
    expect(edited("<p>&#169 2026</p>", "© 2026", "©2026")).toBe("<p>&#169;2026</p>");
    // The parser drops a newline straight after <pre>, so a text that comes to start with one gets one more.
    expect(edited("<pre>A\nB</pre>", "A\nB", "\nB")).toBe("<pre>\n\nB</pre>");
    expect(edited("<p>Gone</p><p>Kept</p>", "Gone", "")).toBe("<p></p><p>Kept</p>");
  });

  test("reads only text the page shows: never a tag, attribute, comment, script, style, template, textarea or title", () => {
    const html = `<title>Acme</title><style>/* Acme */</style><a title="a > Acme">Acme</a><!-- Acme --><script>"Acme"</script><template><b>Acme</b></template><textarea>Acme</textarea><p>Acme</p>`;
    expect(textRuns(html).map((run) => run.text)).toEqual(["Acme", "Acme"]);
    expect(edited(html, "Acme", "Beta", 2)).toBe(html.replace("<p>Acme</p>", "<p>Beta</p>"));
    expect(edited(html, "Acme", "Beta", 1)).toBe(html.replace(">Acme</a>", ">Beta</a>"));
  });

  test("reads an ampersand the way the parser does: legacy names without their semicolon, any other as text", () => {
    expect(textRuns("<p>R&D, Q&A and AT&T</p>")[0]).toMatchObject({ text: "R&D, Q&A and AT&T", exact: true });
    expect(textRuns("<p>&copy 2026 &notit</p>")[0]).toMatchObject({ text: "© 2026 ¬it", exact: true });
    expect(textRuns("<p>&copy 2026</p>")[0]).toMatchObject({ text: "© 2026", exact: true });
    expect(edited("<p>R&D team</p>", "R&D team", "R&D group")).toBe("<p>R&amp;D group</p>");
  });

  test("distinguishes script-written neighbours from missing target text", () => {
    const html = '<p>Our Acme pilot starts in March.</p><div id="c"></div><script>c.textContent = "Chart"</script><p>Three teams join.</p>';
    for (const [text, overrides] of [
      ["Three teams join.", { preceding: "Chart" }],
      ["Our Acme pilot starts in March.", { following: "Chart" }]
    ] as const) {
      expect(refusal(() => plan(html, text, "Updated", 1, overrides))).toBe(
        "The text beside this text doesn't match the page's source; a script may change it"
      );
    }
    expect(edited(html, "Three teams join.", "Two teams join.")).toBe(html.replace("Three teams join.", "Two teams join."));
    expect(refusal(() => planPointEdit(html, { text: "Chart", replaceWith: "Graph", preceding: "", following: "", occurrence: 1, count: 1 }))).toBe(
      "That text isn't in the page's source; a script may write it"
    );
  });

  test("decodes legacy references in neighbours and preserves their original bytes", () => {
    for (const reference of ["Caf&eacute; Lumi&egrave;re", "Caf&eacute Lumi&egrave;re"]) {
      const html = `<p>${reference}</p><p>Acme joins in March.</p><p>&AElig; &yuml;</p>`;
      expect(plan(html, "Acme joins in March.", "A partner joins in March.", 1, { preceding: "Café Lumière", following: "Æ ÿ" }).content).toBe(
        html.replace("Acme joins in March.", "A partner joins in March.")
      );
    }
    expect(edited("<p>&eacute;t&eacute;</p>", "été", "étés")).toBe("<p>&eacute;t&eacute;s</p>");
  });

  test("refuses a text it cannot find once: missing, with other neighbours, counted differently, or behind a reference it does not read", () => {
    expect(refusal(() => planPointEdit(PAGE, { text: "Acme", replaceWith: "Beta", preceding: "", following: "", occurrence: 1, count: 1 }))).toBe(
      "That text isn't in the page's source; a script may write it"
    );
    expect(refusal(() => plan(PAGE, "Yes", "No", 1, { preceding: "Something else" }))).toBe("The text beside this text doesn't match the page's source; a script may change it");
    expect(edited(PAGE, "Yes", "No", 2)).toBe(PAGE.replace("<li>Yes</li></ul>", "<li>No</li></ul>"));
    expect(reported(TWICE, "Yes", 2)).toEqual({ preceding: "A", following: "B", occurrence: 2, count: 2 });
    expect(edited(TWICE, "Yes", "No", 2)).toBe("<p>A</p><p>Yes</p><p>B</p><p>A</p><p>No</p><p>B</p>");
    expect(refusal(() => plan(TWICE, "Yes", "No", 1, { count: 1 }))).toBe("That text is on the page once but in its source twice");
    expect(refusal(() => plan(TWICE, "Yes", "No", 1, { count: 3 }))).toBe("That text is on the page 3 times but in its source twice");
    for (const html of ["<p>&unknown;</p>", "<p>&#150; dash</p>"]) expect(textRuns(html)[0].exact).toBe(false);
  });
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
  const result = ((await response.json()) as { result: ToolResult }).result;
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

const page = (path: string, cookie?: string) => send(new Request(`${APP}${path}`, { headers: cookie ? { cookie } : {} }));
const save = (id: string, cookie: string | undefined, body: Record<string, unknown>, headers: Record<string, string> = { origin: APP }) =>
  send(new Request(`${APP}/a/${id}/edit`, { method: "POST", headers: { ...headers, "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) }));
/** The body edit.js sends for changing the nth `text` of a page whose source is `html`. */
const change = (html: string, text: string, replaceWith: string, nth = 1) => ({ text, replace_with: replaceWith, ...reported(html, text, nth) });
const removeAcme = change(PAGE, "We work with Acme on this.", "We work with on this.");
const read = async (secret: string, id: string, version?: number): Promise<string> => (await tool(secret, "read_artifact", { artifact_id: id, ...(version ? { version } : {}) })).file.content;

async function events(action: string): Promise<{ actor_id: string; detail: Record<string, unknown> }[]> {
  const rows = await env.STORE.query<{ actor_id: string; detail: string }>("SELECT actor_id, detail FROM events WHERE action = ? ORDER BY id", [action]);
  return rows.map((row) => ({ actor_id: row.actor_id, detail: JSON.parse(row.detail) as Record<string, unknown> }));
}

describe("point edits", () => {
  let ana: Person;
  let id: string;

  beforeEach(async () => {
    ana = await person("ana@string.example");
    id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: PAGE, visibility: "org" })).id;
  });

  test("an editor removes a word: the next version holds just that change, with a message naming it and a point-edit event", async () => {
    expect(removeAcme).toMatchObject({ preceding: "Plan", following: "Yes", occurrence: 1, count: 1 });
    const response = await save(id, ana.cookie, { ...removeAcme, expected_version: 1 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ version: 2, message: "Removed “Acme”", text: "We work with on this.", line: expect.stringMatching(/^v2 by ana · /) });
    expect(await read(ana.key, id)).toBe(PAGE.replace("We work with Acme on this.", "We work with on this."));
    const [latest] = (await tool(ana.key, "list_versions", { artifact_id: id })).versions;
    expect(latest).toMatchObject({ version: 2, message: "Removed “Acme”", surface: "browser" });
    const diff = await tool(ana.key, "diff_versions", { artifact_id: id, from: 1, to: 2 });
    expect(diff.diff).toContain("-<p>We work with Acme on this.</p>\n+<p>We work with on this.</p>");
    expect(await events("artifact.point_edit")).toEqual([
      { actor_id: ana.id, detail: { version: 2, path: "index.html", kind: "edit", before: "Acme ", after: "", surface: "browser" } }
    ]);
    expect((await events("artifact.publish")).map((event) => event.detail.version)).toEqual([2]);
    // An organization's admin reads its log over the API, as a member it named admin; staff read it in the browser.
    await env.STORE.run("INSERT INTO organizations (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING", [TEAM.id, "Staff", NOW()]);
    await env.STORE.run("INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES (?, ?, 'admin', ?)", [TEAM.id, ana.id, NOW()]);
    const log = await tool(ana.key, "list_audit_events", { action: "artifact.point_edit" });
    expect(log.events).toMatchObject([{ action: "artifact.point_edit", result: "ok", artifact: { id }, detail: { version: 2, before: "Acme ", after: "" } }]);
    const audit = await (await page("/admin/audit?action=artifact.point_edit", ana.cookie)).text();
    expect(audit).toContain("artifact.point_edit");
    expect(audit).toContain("&quot;before&quot;:&quot;Acme &quot;,&quot;after&quot;:&quot;&quot;");
  });

  test("the edit view is the editor's alone: viewers and commenters get the ordinary page and are refused, and a signed-out call gets a 401", async () => {
    const vic = await person("vic@string.example");
    const cy = await person("cy@string.example");
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: cy.email }, role: "commenter" });
    for (const reader of [vic, cy]) {
      for (const path of [`/a/${id}`, `/a/${id}?edit`]) {
        const html = await (await page(path, reader.cookie)).text();
        expect({ path, edit: html.includes(`href="/a/${id}?edit"`), bar: html.includes("data-endpoint="), script: html.includes("/ui/edit.js") }).toEqual({ path, edit: false, bar: false, script: false });
        expect(html).not.toMatch(/\/t\/[^"]*\.e\.[^"/]+\//);
      }
    }
    const refused = await save(id, vic.cookie, { ...removeAcme, expected_version: 1 });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: { message: "Editing this artifact needs the editor role, and you have viewer" } });
    expect((await (await save(id, cy.cookie, { ...removeAcme, expected_version: 1 })).json()).error.message).toBe(
      "Editing this artifact needs the editor role, and you have commenter"
    );
    expect((await events("artifact.edit.denied")).map((event) => event.actor_id)).toEqual([vic.id, cy.id]);
    const signedOut = await save(id, undefined, { ...removeAcme, expected_version: 1 });
    expect([signedOut.status, await signedOut.json()]).toEqual([401, { error: { message: "Sign in to edit" } }]);
    expect((await save(id, ana.cookie, { ...removeAcme, expected_version: 1 }, {})).status).toBe(403);
    expect((await tool(ana.key, "list_versions", { artifact_id: id })).versions.length).toBe(1);
  });

  test("a stranger to a private page finds nothing to edit", async () => {
    const hidden = (await tool(ana.key, "publish_artifact", { title: "Hidden", html: PAGE })).id;
    const zed = await person("zed@string.example");
    const response = await save(hidden, zed.cookie, { ...removeAcme, expected_version: 1 });
    expect([response.status, (await response.json()).error.message]).toEqual([404, "No such artifact, or you cannot see it"]);
  });

  test("an editor by grant opens edit mode: the frame's token carries the edit flag, and only then the content host adds the edit script", async () => {
    const eve = await person("eve@string.example");
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: eve.email }, role: "editor" });
    const viewing = await (await page(`/a/${id}`, eve.cookie)).text();
    expect(viewing).toContain(`<a class="button icon" href="/a/${id}?edit" aria-label="Edit text" data-tip="Edit text">`);
    expect(viewing).toContain('<script defer src="/ui/viewer.js"></script>');
    const editing = await (await page(`/a/${id}?edit`, eve.cookie)).text();
    expect(editing).toContain(`data-edit data-endpoint="/a/${id}/edit" data-version="1"`);
    expect(editing.match(/<script[^>]*>/g)).toEqual(['<script src="/ui/theme.js">', '<script defer src="/ui/edit.js">']);
    expect(editing).not.toContain('class="comments"');
    const frame = editing.match(/<iframe class="frame" src="([^"]+)"/)?.[1] ?? "";
    expect(frame).toMatch(new RegExp(`^${CONTENT}/t/${id}\\.1\\.${eve.id}\\.\\d+\\.e\\.[^/]+/index\\.html$`));
    const served = await (await send(new Request(frame))).text();
    expect(served).toBe(asServed(PAGE, `${LINKS_TAG}<script defer src="/__edit.js" data-app="${APP}"></script>`));
    const full = viewing.match(/href="([^"]+)" target="_blank" rel="noopener noreferrer" aria-label="Open full page"/)?.[1] ?? "";
    expect(await (await send(new Request(full.replaceAll("&amp;", "&")))).text()).toBe(asServed(PAGE));
    expect((await save(id, eve.cookie, { ...removeAcme, expected_version: 1 })).status).toBe(200);
    expect((await page(`/a/${id}?v=1`, eve.cookie)).headers.get("content-security-policy")).toContain("connect-src 'self';");
    expect(await (await page(`/a/${id}?v=1`, eve.cookie)).text()).not.toContain(`href="/a/${id}?edit"`);
  });

  test("someone who may not publish gets no Edit control, whatever their role", async () => {
    const pat = await person("pat@example.com", null);
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: pat.email }, role: "editor" });
    expect(await (await page(`/a/${id}`, pat.cookie)).text()).not.toContain(`href="/a/${id}?edit"`);
    const refused = await save(id, pat.cookie, { ...removeAcme, expected_version: 1 });
    expect([refused.status, (await refused.json()).error.message]).toEqual([403, "Only the instance's admins and services publish or edit artifacts"]);
  });

  test("a stale version is a conflict, and a text it cannot place is refused; neither publishes anything", async () => {
    const second = PAGE.replace("Plan</h1>", "Plan v2</h1>");
    await tool(ana.key, "publish_artifact", { artifact_id: id, html: second });
    const stale = await save(id, ana.cookie, { ...removeAcme, expected_version: 1 });
    expect([stale.status, (await stale.json()).error.message]).toEqual([409, "This page changed since you opened it; reload to edit the latest version"]);
    const yes = change(second, "Yes", "No");
    const cases: [Record<string, unknown>, number, string][] = [
      [{ text: "Acme", replace_with: "Beta", preceding: "", following: "", occurrence: 1, count: 1 }, 400, "That text isn't in the page's source; a script may write it"],
      [{ ...yes, count: 2 }, 400, "That text is on the page twice but in its source once"],
      [{ ...yes, occurrence: 3, count: 2 }, 400, "occurrence must be a whole number from 1 to 2"],
      [{ ...yes, replace_with: "Yes" }, 400, "Nothing changed"],
      [{ ...yes, replace_with: "N\u0000o" }, 400, "Only text can be saved here"],
      [{ ...yes, preceding: "y".repeat(201) }, 400, "preceding and following must be the texts either side, up to 200 characters each"],
      [{ text: "  ", replace_with: "x", preceding: "", following: "", occurrence: 1, count: 1 }, 400, "text must be the text as the page showed it"],
      [{ text: "x".repeat(3001), replace_with: "y", preceding: "", following: "", occurrence: 1, count: 1 }, 413, "A point edit changes a text of up to 3000 characters"]
    ];
    for (const [body, status, message] of cases) {
      const response = await save(id, ana.cookie, { ...body, expected_version: 2 });
      expect({ body, status: response.status, message: (await response.json()).error.message }).toEqual({ body, status, message });
    }
    expect((await tool(ana.key, "list_versions", { artifact_id: id })).versions.length).toBe(2);
    const typed = await save(id, ana.cookie, { ...change(second, "Plan v2", "Plan <b>v3</b> & more"), expected_version: 2 });
    expect(typed.status).toBe(200);
    expect(await read(ana.key, id)).toContain("<h1 title=\"Plan for Acme\">Plan &lt;b&gt;v3&lt;/b&gt; &amp; more</h1>");
  });

  test("two identical texts are told apart by the texts beside them", async () => {
    expect(change(PAGE, "Yes", "No", 2)).toMatchObject({ preceding: "Yes", following: "", occurrence: 1, count: 1 });
    expect((await save(id, ana.cookie, { ...change(PAGE, "Yes", "No", 2), expected_version: 1 })).status).toBe(200);
    expect(await read(ana.key, id)).toContain("<ul><li>Yes</li><li>No</li></ul>");
  });

  test("undo restores the version the edit started from and redo the edit's own, each as a new version, never over a change made since", async () => {
    const original = await read(ana.key, id);
    await save(id, ana.cookie, { ...removeAcme, expected_version: 1 });
    const removed = await read(ana.key, id);
    const undo = await save(id, ana.cookie, { step: "undo", edit: 2, expected_version: 2 });
    expect(await undo.json()).toEqual({ version: 3, message: "Undo v2: Removed “Acme”", line: expect.stringMatching(/^v3 by ana · /) });
    expect(await read(ana.key, id)).toBe(original);
    const redo = await save(id, ana.cookie, { step: "redo", edit: 2, expected_version: 3 });
    expect(await redo.json()).toEqual({ version: 4, message: "Redo v2: Removed “Acme”", line: expect.stringMatching(/^v4 by ana · /) });
    expect(await read(ana.key, id)).toBe(removed);
    expect((await tool(ana.key, "list_versions", { artifact_id: id })).versions.map((version: { restored_from: number | null }) => version.restored_from)).toEqual([2, 1, null, null]);
    expect((await events("artifact.point_edit")).map((event) => event.detail)).toEqual([
      { version: 2, path: "index.html", kind: "edit", before: "Acme ", after: "", surface: "browser" },
      { version: 3, path: "index.html", kind: "undo", edit: 2, before: "", after: "Acme ", surface: "browser" },
      { version: 4, path: "index.html", kind: "redo", edit: 2, before: "Acme ", after: "", surface: "browser" }
    ]);
    expect((await events("artifact.restore")).map((event) => event.detail.restored_from)).toEqual([1, 2]);

    // Redoing again finds the edit already in effect, and a publish since stops an undo.
    const again = await save(id, ana.cookie, { step: "redo", edit: 2, expected_version: 4 });
    expect([again.status, (await again.json()).error.message]).toEqual([409, "This page changed after v2; restore a version from Versions instead"]);
    await tool(ana.key, "publish_artifact", { artifact_id: id, html: removed.replace("Plan</h1>", "Plan v5</h1>") });
    const overwrite = await save(id, ana.cookie, { step: "undo", edit: 2, expected_version: 5 });
    expect([overwrite.status, (await overwrite.json()).error.message]).toEqual([409, "This page changed after v2; restore a version from Versions instead"]);
    expect((await save(id, ana.cookie, { step: "undo", edit: 2, expected_version: 4 })).status).toBe(409);
    const notOne = await save(id, ana.cookie, { step: "undo", edit: 5, expected_version: 5 });
    expect([notOne.status, (await notOne.json()).error.message]).toEqual([400, "Version 5 is not a point edit"]);
    const vic = await person("vic@string.example");
    const viewerUndo = await save(id, vic.cookie, { step: "undo", edit: 2, expected_version: 5 });
    expect([viewerUndo.status, (await viewerUndo.json()).error.message]).toEqual([403, "Restoring a version of this artifact needs the editor role, and you have viewer"]);
    expect((await tool(ana.key, "list_versions", { artifact_id: id })).versions.length).toBe(5);
  });

  test("edit mode's version line moves with each save, undo and redo: each answers with the line the page shows for its version", async () => {
    // What the line beside the title says on the page, as text.
    const lineOn = async (path: string) => ((await (await page(path, ana.cookie)).text()).match(/<span class="muted small" data-version-line>(.*?)<\/span><\/div>/s)?.[1] ?? "").replace(/<[^>]+>/g, "");
    expect(await lineOn(`/a/${id}?edit`)).toMatch(/^v1 by ana · Published through MCP · just now · \d+ B$/);
    const steps: [Record<string, unknown>, number][] = [
      [removeAcme, 2],
      [{ step: "undo", edit: 2 }, 3],
      [{ step: "redo", edit: 2 }, 4]
    ];
    for (const [body, version] of steps) {
      const answer = await (await save(id, ana.cookie, { ...body, expected_version: version - 1 })).json();
      expect({ version: answer.version, line: answer.line }).toEqual({ version, line: await lineOn(`/a/${id}`) });
      expect(answer.line).toMatch(new RegExp(`^v${version} by ana · Published in the browser · just now · \\d+ B$`));
    }
  });

  test("the page steps to the previous and next version, links what each changed, and restores an older one", async () => {
    await tool(ana.key, "publish_artifact", { artifact_id: id, html: PAGE.replace("Plan</h1>", "Plan v2</h1>") });
    await tool(ana.key, "publish_artifact", { artifact_id: id, html: PAGE.replace("Plan</h1>", "Plan v3</h1>") });
    const steps = async (path: string, cookie: string) => (await (await page(path, cookie)).text()).match(/<div class="steps">(.*?)<\/div>/s)?.[1] ?? "";
    expect(await steps(`/a/${id}?v=2`, ana.cookie)).toBe(
      `<a class="button" href="/a/${id}?v=1" title="Previous version">‹ v1</a><a class="button" href="/a/${id}" title="Next version">v3 ›</a>` +
        `<a class="button" href="/a/${id}?diff=1..2" title="What v2 changed">Changes</a>` +
        `<form method="post" action="/a/${id}/versions/2/restore"><input type="hidden" name="expected_version" value="3"><button type="submit">Restore v2</button></form>`
    );
    expect(await steps(`/a/${id}`, ana.cookie)).toBe(
      `<a class="button" href="/a/${id}?v=2" title="Previous version">‹ v2</a><a class="button" href="/a/${id}?diff=2..3" title="What v3 changed">Changes</a>`
    );
    const vic = await person("vic@string.example");
    expect(await steps(`/a/${id}?v=1`, vic.cookie)).toBe(`<a class="button" href="/a/${id}?v=2" title="Next version">v2 ›</a>`);
    const restored = await send(new Request(`${APP}/a/${id}/versions/2/restore`, { method: "POST", headers: { origin: APP, cookie: ana.cookie }, body: new URLSearchParams({ expected_version: "3" }) }));
    expect(restored.status).toBe(303);
    expect(await read(ana.key, id)).toBe(PAGE.replace("Plan</h1>", "Plan v2</h1>"));
  });
});

describe("point edits on an older schema", () => {
  test("before migration 0011 the edit, its event and its undo still work, without the audit columns", async () => {
    env = buildEnv({}, "0011_organizations_audit.sql");
    const ana = await person("ana@string.example");
    const id = (await tool(ana.key, "publish_artifact", { title: "Plan", html: PAGE, visibility: "org" })).id;
    expect((await save(id, ana.cookie, { ...removeAcme, expected_version: 1 })).status).toBe(200);
    expect((await save(id, ana.cookie, { step: "undo", edit: 2, expected_version: 2 })).status).toBe(200);
    expect((await events("artifact.point_edit")).map((event) => event.detail.kind)).toEqual(["edit", "undo"]);
    expect(await env.STORE.hasColumn("events", "result")).toBe(false);
  });
});

/** A page of parts to delete: blocks, an image and a table with a caption, each the only one of its text. */
const PARTS = `<!doctype html><html><head><title>Order</title></head><body>
<h1>Order</h1>
<p>Draft: check the numbers.</p>
<img src="logo.png" alt="Logo">
<table>
  <caption>Totals</caption>
  <tr><th>Item</th><th>Qty</th></tr>
  <tr><td>Pens</td><td>2</td></tr>
  <tr><td>Ink</td><td>1</td></tr>
</table>
<p>Questions go to the office.</p>
</body></html>`;

/** The body edit.js sends to delete a part whose shown text is `text`, beside `preceding` and `following`. */
async function part(target: string, tag: string, text: string, preceding: string, following: string, extra: Record<string, unknown> = {}) {
  return { delete: target, tag, digest: await sha256Hex(text), preceding, following, occurrence: 1, count: 1, ...extra };
}

describe("deletes", () => {
  let ana: Person;
  let id: string;
  let draft: Record<string, unknown>;

  beforeEach(async () => {
    ana = await person("ana@string.example");
    id = (await tool(ana.key, "publish_artifact", { title: "Order", html: PARTS, visibility: "org" })).id;
    draft = await part("element", "p", "Draft: check the numbers.", "Order", "Totals");
  });

  test("an editor deletes a paragraph: the next version holds just that removal, named in its message and audited", async () => {
    const before = (await (await page(`/a/${id}`, ana.cookie)).text()).match(/<iframe class="frame" src="([^"]+)"/)?.[1] ?? "";
    expect(await (await send(new Request(before))).text()).toContain("Draft: check the numbers.");
    const response = await save(id, ana.cookie, { ...draft, expected_version: 1 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ version: 2, message: "Deleted paragraph “Draft: check the numbers.”", line: expect.stringMatching(/^v2 by ana · /) });
    expect(await read(ana.key, id)).toBe(PARTS.replace("<p>Draft: check the numbers.</p>\n", ""));
    // The next load of the page frames the new version, whatever the content host cached for the one before.
    const frameOf = async () => (await (await page(`/a/${id}`, ana.cookie)).text()).match(/<iframe class="frame" src="([^"]+)"/)?.[1] ?? "";
    expect(await frameOf()).toContain(`.2.${ana.id}.`);
    expect(await (await send(new Request(await frameOf()))).text()).not.toContain("Draft: check the numbers.");
    const diff = await tool(ana.key, "diff_versions", { artifact_id: id, from: 1, to: 2 });
    expect(diff.diff).toContain("-<p>Draft: check the numbers.</p>");
    expect(diff.diff).not.toMatch(/\n\+[^+]/);
    expect(await events("artifact.point_edit")).toEqual([
      { actor_id: ana.id, detail: { version: 2, path: "index.html", kind: "delete", target: "element", tag: "p", before: "Draft: check the numbers.", after: "", surface: "browser" } }
    ]);
    await env.STORE.run("INSERT INTO organizations (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING", [TEAM.id, "Staff", NOW()]);
    await env.STORE.run("INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES (?, ?, 'admin', ?)", [TEAM.id, ana.id, NOW()]);
    const log = await tool(ana.key, "list_audit_events", { action: "artifact.point_edit" });
    expect(log.events).toMatchObject([{ action: "artifact.point_edit", result: "ok", artifact: { id }, detail: { kind: "delete", target: "element", tag: "p" } }]);
    const audit = await (await page("/admin/audit?action=artifact.point_edit", ana.cookie)).text();
    expect(audit).toContain("&quot;kind&quot;:&quot;delete&quot;,&quot;target&quot;:&quot;element&quot;,&quot;tag&quot;:&quot;p&quot;");
  });

  test("deletes an image, a row, a column and a whole table, each its own version, and undoes and redoes a delete", async () => {
    const steps: [Record<string, unknown>, string][] = [
      [await part("element", "img", "", "Draft: check the numbers.", "Totals"), "Deleted image “Logo”"],
      [await part("row", "tr", "Pens2", "Qty", "Ink"), "Deleted row 2 of table “Totals”"],
      [await part("column", "td", "1", "Ink", "Questions go to the office.", { column: 2, rows: 2 }), "Deleted column 2 of table “Totals”"],
      [await part("element", "table", "Totals Item Ink", "Draft: check the numbers.", "Questions go to the office."), "Deleted table “Totals”"]
    ];
    for (const [index, [body, message]] of steps.entries()) {
      const answer = await (await save(id, ana.cookie, { ...body, expected_version: index + 1 })).json();
      expect({ version: answer.version, message: answer.message }).toEqual({ version: index + 2, message });
    }
    const without = await read(ana.key, id);
    expect(without).toBe(PARTS.replace(/<img[^>]*>\n/, "").replace(/<table>[\s\S]*<\/table>\n/, ""));
    const undo = await save(id, ana.cookie, { step: "undo", edit: 5, expected_version: 5 });
    expect(await undo.json()).toEqual({ version: 6, message: "Undo v5: Deleted table “Totals”", line: expect.stringMatching(/^v6 by ana · /) });
    expect(await read(ana.key, id)).toContain("<caption>Totals</caption>\n  <tr><th>Item</th></tr>\n  <tr><td>Ink</td></tr>\n</table>");
    expect((await save(id, ana.cookie, { step: "redo", edit: 5, expected_version: 6 })).status).toBe(200);
    expect(await read(ana.key, id)).toBe(without);
    expect((await events("artifact.point_edit")).slice(-2).map((event) => event.detail)).toEqual([
      { version: 6, path: "index.html", kind: "undo", edit: 5, target: "element", tag: "table", before: "", after: "Totals · Item · Ink", surface: "browser" },
      { version: 7, path: "index.html", kind: "redo", edit: 5, target: "element", tag: "table", before: "Totals · Item · Ink", after: "", surface: "browser" }
    ]);
    // A publish since stops an undo of the delete, as it stops one of a text edit.
    await tool(ana.key, "publish_artifact", { artifact_id: id, html: without.replace("Order</h1>", "Order v8</h1>") });
    const overwrite = await save(id, ana.cookie, { step: "undo", edit: 5, expected_version: 8 });
    expect([overwrite.status, (await overwrite.json()).error.message]).toEqual([409, "This page changed after v5; restore a version from Versions instead"]);
  });

  test("only an editor deletes: viewers and commenters get no Select control and are refused, a signed-out call gets a 401", async () => {
    const vic = await person("vic@string.example");
    const cy = await person("cy@string.example");
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: cy.email }, role: "commenter" });
    for (const reader of [vic, cy]) {
      expect(await (await page(`/a/${id}?edit`, reader.cookie)).text()).not.toContain("<button type=\"button\" data-edit-select");
      const refused = await save(id, reader.cookie, { ...draft, expected_version: 1 });
      expect(refused.status).toBe(403);
    }
    expect((await events("artifact.edit.denied")).map((event) => event.actor_id)).toEqual([vic.id, cy.id]);
    const signedOut = await save(id, undefined, { ...draft, expected_version: 1 });
    expect([signedOut.status, await signedOut.json()]).toEqual([401, { error: { message: "Sign in to edit" } }]);
    const pat = await person("pat@example.com", null);
    await tool(ana.key, "share_resource", { resource_type: "artifact", resource_id: id, principal: { email: pat.email }, role: "editor" });
    expect(await (await page(`/a/${id}?edit`, pat.cookie)).text()).not.toContain("<button type=\"button\" data-edit-select");
    expect((await (await save(id, pat.cookie, { ...draft, expected_version: 1 })).json()).error.message).toBe("Only the instance's admins and services publish or edit artifacts");
    const editing = await (await page(`/a/${id}?edit`, ana.cookie)).text();
    expect(editing).toContain('<button type="button" data-edit-select aria-pressed="false" disabled>Select</button>');
    expect(editing).toContain('data-edit-delete title="Delete (Delete or Backspace)">Delete</button>');
    expect(editing.match(/<script[^>]*>/g)).toEqual(['<script src="/ui/theme.js">', '<script defer src="/ui/edit.js">']);
    expect((await tool(ana.key, "list_versions", { artifact_id: id })).versions.length).toBe(1);
  });

  test("a stale version is a conflict and each malformed or unplaceable delete is refused with why; none publishes", async () => {
    await tool(ana.key, "publish_artifact", { artifact_id: id, html: PARTS.replace("Order</h1>", "Order v2</h1>") });
    const stale = await save(id, ana.cookie, { ...draft, expected_version: 1 });
    expect([stale.status, (await stale.json()).error.message]).toEqual([409, "This page changed since you opened it; reload to edit the latest version"]);
    const later = await part("element", "p", "Draft: check the numbers.", "Order v2", "Totals");
    const cases: [Record<string, unknown>, number, string][] = [
      [{ ...later, delete: "cell" }, 400, "delete must be one of element, row, column"],
      [{ ...later, tag: "P" }, 400, "tag must be the part's tag name, in lower case"],
      [{ ...later, tag: "td" }, 400, "A row is deleted through its <tr>, a column through one of its cells, and a cell only with one of them"],
      [{ ...later, delete: "row" }, 400, "A row is deleted through its <tr>, a column through one of its cells, and a cell only with one of them"],
      [{ ...later, digest: "abc" }, 400, "digest must be the SHA-256, in hex, of the part's text"],
      [{ ...later, preceding: "y".repeat(201) }, 400, "preceding and following must be the texts either side, up to 200 characters each"],
      [{ ...later, occurrence: 2 }, 400, "occurrence must be a whole number from 1 to 1"],
      [{ ...later, tag: "body" }, 400, "A <body> can't be deleted here; ask an agent to remove it"],
      [await part("element", "p", "Written by a script", "", ""), 400, "That part isn't in the page's source; a script may write it"],
      [{ ...later, preceding: "Order" }, 400, "The text beside this part doesn't match the page's source; a script may change it"],
      [{ ...later, count: 2 }, 400, "That part is on the page twice but in its source once"],
      [await part("column", "td", "1", "Ink", "Questions go to the office.", { column: 2 }), 400, "rows is required"],
      [await part("column", "td", "1", "Ink", "Questions go to the office.", { column: 1, rows: 3 }), 400, "That cell is in column 1 on the page but 2 in its source"]
    ];
    for (const [body, status, message] of cases) {
      const response = await save(id, ana.cookie, { ...body, expected_version: 2 });
      expect({ body, status: response.status, message: (await response.json()).error.message }).toEqual({ body, status, message });
    }
    expect((await tool(ana.key, "list_versions", { artifact_id: id })).versions.length).toBe(2);
  });
});

describe("deletes on an older schema", () => {
  test("before migration 0011 a delete, its event and its undo still work", async () => {
    env = buildEnv({}, "0011_organizations_audit.sql");
    const ana = await person("ana@string.example");
    const id = (await tool(ana.key, "publish_artifact", { title: "Order", html: PARTS, visibility: "org" })).id;
    expect((await save(id, ana.cookie, { ...(await part("element", "img", "", "Draft: check the numbers.", "Totals")), expected_version: 1 })).status).toBe(200);
    expect((await save(id, ana.cookie, { step: "undo", edit: 2, expected_version: 2 })).status).toBe(200);
    expect((await events("artifact.point_edit")).map((event) => event.detail.kind)).toEqual(["delete", "undo"]);
    expect(await read(ana.key, id)).toBe(PARTS);
  });
});
