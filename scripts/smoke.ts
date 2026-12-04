// Checks a running instance end to end with a write key: publish a public page over MCP, read it back, find
// it by what it says (skipped while the instance waits for migration 0017), open it signed out as a visitor
// would (the viewer page, then the file from the content host under its sandbox), open it through the view link
// an MCP Apps host frames, open its share link and give the link a password, confirm a signed-out visit to the
// gallery goes to sign-in, and to the provider with --provider, or with --email sign in with a password and open
// Settings, then delete the page and purge it.
//
//   bun scripts/smoke.ts --app https://artifacts.example.com --content https://content.example.com --key sk_art_…
//
// SMOKE_KEY may carry the key instead of --key, which keeps it out of the process list. --provider takes the
// start of the provider's authorization URL, such as https://github.com/login/oauth/authorize. --email takes the
// address of someone with password sign-in, whose password is in SMOKE_PASSWORD.
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { app: { type: "string" }, content: { type: "string" }, key: { type: "string" }, provider: { type: "string" }, email: { type: "string" } }
});
const app = values.app?.replace(/\/+$/, "");
const content = values.content?.replace(/\/+$/, "");
const key = values.key ?? process.env.SMOKE_KEY;
if (!app || !content || !key) {
  console.error(
    "usage: bun scripts/smoke.ts --app <app origin> --content <content origin> [--key <write key> | SMOKE_KEY=<write key>] [--provider <authorization URL> | --email <address> with SMOKE_PASSWORD]"
  );
  process.exit(2);
}

function check(condition: unknown, step: string, detail = ""): void {
  if (!condition) {
    console.error(`FAIL ${step}${detail ? `: ${detail}` : ""}`);
    process.exit(1);
  }
  console.log(`ok   ${step}`);
}

async function tool(name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; structuredContent?: any; content: { text: string }[]; _meta?: Record<string, string> }> {
  const response = await fetch(`${app}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
  });
  const body = (await response.json()) as { result?: any; error?: { message: string } };
  if (!body.result) throw new Error(`${name}: HTTP ${response.status} ${body.error?.message ?? ""}`);
  return body.result;
}

const health = await fetch(`${app}/health`);
check(health.status === 200 && (await health.text()) === "ok", "GET /health answers ok", `HTTP ${health.status}`);

const marker = `smoke ${crypto.randomUUID()}`;
const published = await tool("publish_artifact", { title: "Smoke test", visibility: "public", html: `<!doctype html><h1>${marker}</h1>` });
check(!published.isError && published.structuredContent?.id, "publish_artifact creates a public page", published.content[0]?.text);
const id: string = published.structuredContent.id;

const read = await tool("read_artifact", { artifact_id: id });
check(!read.isError && read.content[0].text.includes(marker), "read_artifact returns what was published");

const found = await tool("search_artifacts", { query: marker });
if (found.isError && found.content[0].text.startsWith("Search is not enabled yet")) console.log(`skip search_artifacts: ${found.content[0].text}`);
else check(!found.isError && found.structuredContent?.artifacts?.[0]?.id === id, "search_artifacts finds it by what it says", found.content[0]?.text);

const viewer = await fetch(`${app}/a/${id}`, { redirect: "manual" });
const page = await viewer.text();
const frame = page.match(/<iframe class="frame" src="([^"]+)"/)?.[1]?.replaceAll("&amp;", "&");
check(viewer.status === 200 && frame?.startsWith(`${content}/t/`), "the viewer page opens signed out and frames the content host", `HTTP ${viewer.status}`);

const file = await fetch(frame!);
const policy = file.headers.get("content-security-policy") ?? "";
check(file.status === 200 && (await file.text()).includes(marker), "the content host serves the page");
check(policy.startsWith("sandbox ") && !policy.includes("allow-same-origin"), "the content host sandboxes it without allow-same-origin", policy);

const viewURL = published._meta?.view_url ?? "";
check(viewURL.startsWith(`${content}/t/${id}.1.`), "publish_artifact's _meta carries a view link on the content host", viewURL);
const inline = await fetch(viewURL);
check(inline.status === 200 && (await inline.text()).includes(marker), "the content host serves the page through the key's view link", `HTTP ${inline.status}`);

// An instance without migration 0013 has no share links, and its public_url is the page's own address.
const publicURL: string = published.structuredContent.public_url ?? "";
check(publicURL === `${app}/a/${id}` || publicURL.startsWith(`${app}/s/`), "publish_artifact returns a public_url", publicURL);
if (publicURL.startsWith(`${app}/s/`)) {
  const linked = await fetch(publicURL, { redirect: "manual" });
  check(linked.status === 200 && (await linked.text()).includes(`src="${content}/t/`), "the share link opens signed out and frames the content host", `HTTP ${linked.status}`);
  const { structuredContent: links } = await tool("list_share_links", { artifact_id: id });
  const guarded = await tool("update_share_link", { link_id: links?.links?.[0]?.id, password: "smoke-password" });
  check(!guarded.isError && guarded.structuredContent?.password === true, "update_share_link sets a password", guarded.content[0]?.text);
  const asked = await fetch(publicURL, { redirect: "manual" });
  check(asked.status === 200 && (await asked.text()).includes('name="password"'), "the share link asks for its password");
  const passed = await fetch(publicURL, {
    method: "POST",
    redirect: "manual",
    headers: { origin: app, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: "smoke-password" })
  });
  check(passed.status === 303 && (passed.headers.get("set-cookie") ?? "").includes("Path=/s/"), "the right password opens it", `HTTP ${passed.status}`);
}

const gallery = await fetch(`${app}/`, { redirect: "manual" });
check(gallery.status === 302 && gallery.headers.get("location")?.startsWith("/auth/login"), "a signed-out visit to the gallery goes to sign-in", `HTTP ${gallery.status}`);

if (values.provider) {
  const login = await fetch(`${app}${gallery.headers.get("location")}`, { redirect: "manual" });
  const location = login.headers.get("location") ?? "";
  check(login.status === 302 && location.startsWith(`${values.provider}?`), "sign-in sends the visitor to the provider", location || `HTTP ${login.status}`);
}

if (values.email) {
  const form = await fetch(`${app}/auth/login`, { redirect: "manual" });
  check(form.status === 200 && (await form.text()).includes('name="password"'), "sign-in shows the password form", `HTTP ${form.status}`);
  const signIn = (password: string) =>
    fetch(`${app}/auth/login`, {
      method: "POST",
      redirect: "manual",
      headers: { origin: app, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: values.email!, password, return: "/settings" })
    });
  const session = (response: Response) => response.headers.getSetCookie().find((cookie) => /^__Host-artifacts_session=[^;]/.test(cookie))?.split(";")[0];
  const wrong = await signIn(`${process.env.SMOKE_PASSWORD ?? ""} but wrong`);
  check(wrong.status === 403 && !session(wrong), "a wrong password is refused", `HTTP ${wrong.status}`);
  const right = await signIn(process.env.SMOKE_PASSWORD ?? "");
  const cookie = session(right);
  check(right.status === 302 && right.headers.get("location") === "/settings" && cookie, "the right password signs in", `HTTP ${right.status}`);
  const settings = await fetch(`${app}/settings`, { headers: { cookie: cookie! }, redirect: "manual" });
  check(settings.status === 200 && (await settings.text()).includes('action="/settings/password"'), "the session opens Settings, which offers a password change", `HTTP ${settings.status}`);
}

const deleted = await tool("delete_artifact", { artifact_id: id });
check(!deleted.isError && deleted.structuredContent?.deleted === true, "delete_artifact moves it to the trash");
const gone = await fetch(frame!);
check(gone.status === 410, "the content host stops serving it", `HTTP ${gone.status}`);
// WHY: so the page leaves the owner's trash at the next purge run rather than after the trash window.
const purged = await tool("purge_artifact", { artifact_id: id });
check(!purged.isError && purged.structuredContent?.deleted === true, "purge_artifact deletes it for good");
