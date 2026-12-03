import { beforeEach, describe, expect, test } from "bun:test";

import { loadSpec } from "../sdks/spec";

import { SESSION_COOKIE } from "./auth";
import { assertConfig, type Env, TEAM } from "./config";
import { LINKS_TAG, STORAGE_TAG } from "./content";
import { sha256Hex } from "./crypto_helpers";
import { createSession, mintKey, recordSignIn } from "./identity";
import { runJobs } from "./jobs";
import { APP, blobKeys, buildEnv, CONTENT, FakeContext } from "./testing/fakes";
import { asServed } from "./testing/pages";
import { networkOf, PURGE_UNCLAIMED } from "./unclaimed";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

type Person = { id: string; email: string; cookie: string; key: string };
type Published = { id: string; title: string; preview_url: string; claim_url: string; expires_at: string; bytes: number };

const ON = { KEYLESS_PUBLISH: "true" };
const AWS_KEY = ["AK", "IA", "IOSFODNN7EXAMPLE"].join("");
const NO_KEY = `Send an API key as "Authorization: Bearer sk_art_…"; create one at ${APP}/agents`;
const GONE_TITLE = "This link no longer works";

function useEnv(overrides: Partial<Env> = {}, migrationsBefore?: string) {
  env = buildEnv({ ...ON, ...overrides }, migrationsBefore);
}

beforeEach(() => {
  useEnv();
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null = TEAM.id): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "laptop", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { id: user.id, email, cookie, key: secret };
}

const publishWithoutKey = (body: unknown, address = "203.0.113.7", headers: Record<string, string> = {}) =>
  send(
    new Request(`${APP}/api/v1/unclaimed`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": address, ...headers },
      body: JSON.stringify(body)
    })
  );

async function published(body: Record<string, unknown> = {}, address?: string): Promise<Published & { preview: string; claim: string }> {
  const response = await publishWithoutKey({ title: "Q4 forecast", html: "<h1>Q4</h1>", ...body }, address);
  expect(response.status).toBe(201);
  const page = (await response.json()) as Published;
  return { ...page, preview: new URL(page.preview_url).pathname.split("/")[2], claim: new URL(page.claim_url).pathname.split("/")[2] };
}

async function refused(body: Record<string, unknown>, address?: string): Promise<{ status: number; message: string }> {
  const response = await publishWithoutKey({ title: "Q4 forecast", html: "<h1>Q4</h1>", ...body }, address);
  return { status: response.status, message: ((await response.json()) as { error: { message: string } }).error.message };
}

const page = (path: string, cookie?: string) => send(new Request(`${APP}${path}`, { headers: cookie ? { cookie } : {} }));
const post = (path: string, fields: Record<string, string>, cookie?: string) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { origin: APP, ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(fields) }));

async function frameOf(path: string, cookie?: string): Promise<string> {
  const match = (await (await page(path, cookie)).text()).match(/<iframe class="frame" src="([^"]+)"/);
  if (!match) throw new Error(`${path} has no frame`);
  return match[1].replace(/&amp;/g, "&");
}

const events = (action: string) => env.STORE.query<{ actor_id: string; artifact_id: string | null; detail: string }>("SELECT actor_id, artifact_id, detail FROM events WHERE action = ? ORDER BY id", [action]);
const stateOf = async (id: string) => (await env.STORE.first<{ state: string }>("SELECT state FROM unclaimed_pages WHERE id = ?", [id]))?.state;
const expire = (id: string) => env.STORE.run("UPDATE unclaimed_pages SET expires_at = ? WHERE id = ?", [new Date(Date.now() - 1000).toISOString(), id]);
const purge = () => runJobs(assertConfig(env), new Date(), [PURGE_UNCLAIMED]);

describe("the switch", () => {
  test("off, a publish with no key answers as every route does a call with no key, and stores nothing", async () => {
    useEnv({ KEYLESS_PUBLISH: undefined });
    const keyless = await publishWithoutKey({ title: "Q4", html: "<h1>Q4</h1>" });
    const artifacts = await send(new Request(`${APP}/api/v1/artifacts`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
    expect(keyless.status).toBe(401);
    expect(await keyless.json()).toEqual({ error: { message: NO_KEY } });
    expect(keyless.headers.get("www-authenticate")).toBe(artifacts.headers.get("www-authenticate"));
    expect(await env.STORE.first<{ n: number }>("SELECT COUNT(*) AS n FROM unclaimed_pages")).toEqual({ n: 0 });
    expect(await blobKeys(env.FILES)).toEqual([]);
  });

  test("on before migration 0032, it has no effect: the publish is a 401, the links 404 and the job skips", async () => {
    useEnv({}, "0032_unclaimed.sql");
    const keyless = await publishWithoutKey({ title: "Q4", html: "<h1>Q4</h1>" });
    expect([keyless.status, await keyless.json()]).toEqual([401, { error: { message: NO_KEY } }]);
    expect(await env.STORE.hasTable("unclaimed_pages")).toBe(false);
    expect(await blobKeys(env.FILES)).toEqual([]);
    const token = "a".repeat(43);
    for (const path of [`/preview/${token}`, `/claim/${token}`]) expect((await page(path)).status).toBe(404);
    expect((await send(new Request(`${CONTENT}/u/art_x.9999999999.sig/index.html`))).status).toBe(404);
    expect((await purge())["purge-unclaimed"]).toEqual({ skipped: "migration 0032_unclaimed.sql is not applied" });
  });

  test("refuses a key, which publishes the ordinary way, and anything but a POST", async () => {
    const ana = await person("ana@string.example");
    const keyed = await publishWithoutKey({ title: "Q4", html: "<h1>Q4</h1>" }, undefined, { authorization: `Bearer ${ana.key}` });
    expect([keyed.status, await keyed.json()]).toEqual([400, { error: { message: "/api/v1/unclaimed takes no key; with one, publish with POST /api/v1/artifacts" } }]);
    const read = await send(new Request(`${APP}/api/v1/unclaimed`));
    expect([read.status, read.headers.get("allow"), await read.json()]).toEqual([405, "POST", { error: { message: "Use POST" } }]);
  });
});

describe("publishing with no key", () => {
  test("answers with the page's links and expiry, keeps only their digests, and lists, counts or opens it nowhere else", async () => {
    const ana = await person("ana@string.example");
    const made = await published({ description: "Next quarter", provenance: { agent: "claude-code" } });
    expect(made.id).toMatch(/^art_[\w-]{22}$/);
    expect(made.preview_url).toBe(`${APP}/preview/${made.preview}`);
    expect(made.claim_url).toBe(`${APP}/claim/${made.claim}`);
    expect(made.preview).toMatch(/^[\w-]{43}$/);
    expect(made.claim).not.toBe(made.preview);
    expect(Date.parse(made.expires_at) - Date.now()).toBeGreaterThan(24 * 3600_000 - 60_000);
    expect(Date.parse(made.expires_at) - Date.now()).toBeLessThanOrEqual(24 * 3600_000);
    expect([made.title, made.bytes]).toEqual(["Q4 forecast", 11]);
    const { preview, claim, ...answered } = made;
    expect((await loadSpec()).validate({ $ref: "#/components/schemas/UnclaimedPage" }, answered)).toEqual([]);

    const row = await env.STORE.first<Record<string, unknown>>("SELECT * FROM unclaimed_pages WHERE id = ?", [made.id]);
    expect([row?.preview_hash, row?.claim_hash, row?.state]).toEqual([await sha256Hex(made.preview), await sha256Hex(made.claim), "unclaimed"]);
    expect(JSON.stringify(row)).not.toContain(made.preview);
    expect(JSON.stringify(row)).not.toContain(made.claim);
    expect(await blobKeys(env.FILES)).toEqual([`${row?.blob_prefix}/index.html`]);
    expect(String(row?.blob_prefix)).toStartWith(`artifacts/${made.id}/up_`);

    expect(await env.STORE.first<{ n: number }>("SELECT COUNT(*) AS n FROM artifacts")).toEqual({ n: 0 });
    const listed = await send(new Request(`${APP}/api/v1/artifacts?scope=all`, { headers: { authorization: `Bearer ${ana.key}` } }));
    expect(((await listed.json()) as { artifacts: unknown[] }).artifacts).toEqual([]);
    const found = await send(new Request(`${APP}/api/v1/search?q=forecast`, { headers: { authorization: `Bearer ${ana.key}` } }));
    expect(((await found.json()) as { artifacts: unknown[] }).artifacts).toEqual([]);
    expect((await page(`/a/${made.id}`, ana.cookie)).status).toBe(404);
    expect(await page("/", ana.cookie).then((response) => response.text())).not.toContain("Q4 forecast");

    const [event] = await events("unclaimed.publish");
    expect(event.artifact_id).toBe(made.id);
    expect(JSON.parse(event.detail)).toMatchObject({ title: "Q4 forecast", bytes: 11, files: 1, expires_at: made.expires_at, address: row?.ip_hash });
  });

  test("refuses a page with no title, no index.html or a bad path, as any publish does", async () => {
    expect(await refused({ title: undefined })).toEqual({ status: 400, message: "title is required" });
    expect(await refused({ html: undefined, files: [{ path: "app.js", content: "1" }] })).toEqual({ status: 400, message: "Every artifact needs an index.html; it is the page people open" });
    expect((await refused({ html: undefined, files: [{ path: "/etc/passwd", content: "x" }] })).status).toBe(400);
    expect(await env.STORE.first<{ n: number }>("SELECT COUNT(*) AS n FROM unclaimed_pages")).toEqual({ n: 0 });
  });

  test("refuses a credential in any file, naming it masked, stores nothing and records the refusal", async () => {
    const leak = await refused({ html: undefined, files: [{ path: "index.html", content: "<h1>Q4</h1>" }, { path: "deploy.txt", content: `key ${AWS_KEY}` }] });
    expect(leak.status).toBe(400);
    expect(leak.message).toBe("This looks like it holds secrets, so it cannot be published with no key: deploy.txt line 1: aws_access_key_id (AKIA…). Remove them and rotate any that are real");
    expect(await blobKeys(env.FILES)).toEqual([]);
    const [event] = await events("unclaimed.refused");
    expect(JSON.parse(event.detail)).toMatchObject({ result: "denied", status: 400, deny_reason: leak.message });
    expect(event.detail).not.toContain(AWS_KEY);
  });

  test("refuses a page over KEYLESS_MAX_MEGABYTES before storing a byte", async () => {
    useEnv({ KEYLESS_MAX_MEGABYTES: "1" });
    expect(await refused({ html: "x".repeat(1024 * 1024 + 1) })).toEqual({ status: 413, message: "A page published with no key holds at most 50 files and 1 MB; publish with a key for more" });
    expect(await blobKeys(env.FILES)).toEqual([]);
    expect((await events("unclaimed.refused")).map((event) => JSON.parse(event.detail).status)).toEqual([413]);
    expect((await publishWithoutKey({ title: "Small", html: "x".repeat(1024 * 1024) })).status).toBe(201);

    useEnv();
    const files = Array.from({ length: 51 }, (_, at) => ({ path: at === 0 ? "index.html" : `part-${at}.js`, content: "1" }));
    const many = await refused({ html: undefined, files }, "198.51.100.4");
    expect(many).toEqual({ status: 413, message: "A page published with no key holds at most 50 files and 5 MB; publish with a key for more" });
    expect((await events("unclaimed.refused")).map((event) => JSON.parse(event.detail).deny_reason)).toEqual([many.message]);

    const declared = await publishWithoutKey({ title: "Q4", html: "x" }, "198.51.100.5", { "content-length": String(8 * 1024 * 1024) });
    expect(declared.status).toBe(413);
    expect(await blobKeys(env.FILES)).toEqual([]);
  });

  test("takes only JSON, so no site's form can publish from its visitors' browsers", async () => {
    const form = await send(
      new Request(`${APP}/api/v1/unclaimed`, { method: "POST", headers: { "content-type": "text/plain", "cf-connecting-ip": "203.0.113.7" }, body: JSON.stringify({ title: "Q4", html: "<h1>Q4</h1>" }) })
    );
    expect([form.status, await form.json()]).toEqual([400, { error: { message: "Send the page as JSON, with content-type: application/json" } }]);
    expect(await env.STORE.first<{ n: number }>("SELECT COUNT(*) AS n FROM unclaimed_pages")).toEqual({ n: 0 });
  });

  test("counts an IPv6 host by its /64, so stepping through addresses gets past no limit", async () => {
    expect(networkOf("2001:db8:0:1:aa::1")).toBe("2001:db8:0:1::/64");
    expect(networkOf("2001:DB8::7")).toBe("2001:db8:0:0::/64");
    expect(networkOf("2001:0db8:0000:0001:0000:0000:0000:0009")).toBe("2001:db8:0:1::/64");
    expect([networkOf("203.0.113.7"), networkOf("::ffff:203.0.113.7")]).toEqual(["203.0.113.7", "::ffff:203.0.113.7"]);
    useEnv({ KEYLESS_PUBLISHES_PER_MINUTE: "1" });
    await published({}, "2001:db8:0:1::1");
    expect((await refused({}, "2001:db8:0:1:ffff::2")).status).toBe(429);
    await published({}, "2001:db8:0:2::1");
  });

  test("limits each address a minute, records the refusal once a minute, and lets another address through", async () => {
    useEnv({ KEYLESS_PUBLISHES_PER_MINUTE: "1" });
    await published({}, "203.0.113.7");
    const over = { status: 429, message: "Too many publishes with no key from your network; wait a minute and try again" };
    expect(await refused({}, "203.0.113.7")).toEqual(over);
    expect(await refused({}, "203.0.113.7")).toEqual(over);
    const response = await publishWithoutKey({ title: "Q4", html: "<h1>Q4</h1>" }, "203.0.113.7");
    expect(response.headers.get("retry-after")).toBe("60");
    const recorded = await events("unclaimed.refused");
    expect(recorded).toHaveLength(1);
    expect(JSON.parse(recorded[0].detail)).toMatchObject({ result: "denied", deny_reason: over.message, status: 429 });
    await published({}, "198.51.100.4");
  });

  test("limits everyone together a minute", async () => {
    useEnv({ KEYLESS_GLOBAL_PER_MINUTE: "2" });
    await published({}, "203.0.113.1");
    await published({}, "203.0.113.2");
    expect(await refused({}, "203.0.113.3")).toEqual({
      status: 429,
      message: "Too many pages are being published with no key right now; wait a minute, or publish with a key"
    });
  });

  test("caps the pages waiting from one address and in all, counting only live ones, and racing publishes too", async () => {
    useEnv({ KEYLESS_LIVE_PER_ADDRESS: "1", KEYLESS_LIVE_MAX: "2" });
    const first = await published({}, "203.0.113.1");
    const mine = { status: 429, message: "Your network has as many unclaimed pages waiting as it may (1); claim one or wait for one to expire" };
    expect(await refused({}, "203.0.113.1")).toEqual(mine);
    await expire(first.id);
    await published({}, "203.0.113.1");
    await published({}, "203.0.113.2");
    expect(await refused({}, "203.0.113.3")).toEqual({
      status: 429,
      message: "This server has as many unclaimed pages waiting as it keeps (2); try again later, or publish with a key"
    });
    expect((await events("unclaimed.refused")).map((event) => JSON.parse(event.detail).deny_reason)).toHaveLength(2);

    useEnv({ KEYLESS_LIVE_PER_ADDRESS: "1" });
    const racing = await Promise.all([1, 2].map((n) => publishWithoutKey({ title: `Race ${n}`, html: "<p>race</p>" }, "203.0.113.9")));
    expect(racing.map((response) => response.status).sort()).toEqual([201, 429]);
    const kept = await env.STORE.query<{ blob_prefix: string }>("SELECT blob_prefix FROM unclaimed_pages");
    expect(await blobKeys(env.FILES)).toEqual(kept.map((row) => `${row.blob_prefix}/index.html`));
  });
});

describe("the preview link", () => {
  test("shows the page framed from the content origin, noindex and uncached, and nothing else of it", async () => {
    const made = await published({ html: undefined, files: [{ path: "index.html", content: "<h1>Q4</h1>" }, { path: "app.js", content: "1" }] });
    const preview = await page(`/preview/${made.preview}`);
    expect(preview.status).toBe(200);
    expect(preview.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const html = await preview.text();
    expect(html).toContain('<meta name="robots" content="noindex,nofollow">');
    expect(html).toContain("Q4 forecast");
    expect(html).toContain("Unclaimed");
    expect(html).toContain(`href="/preview/${made.preview}/report"`);
    expect(html).not.toContain("/claim/");

    const frame = await frameOf(`/preview/${made.preview}`);
    expect(frame).toStartWith(`${CONTENT}/u/`);
    const file = await send(new Request(frame));
    expect([file.status, await file.text(), file.headers.get("content-length")]).toEqual([200, asServed("<h1>Q4</h1>"), String("<h1>Q4</h1>".length + STORAGE_TAG.length + LINKS_TAG.length)]);
    expect(file.headers.get("content-security-policy")).toStartWith("sandbox allow-scripts");
    expect(file.headers.get("content-security-policy")).not.toContain("allow-same-origin");
    expect(file.headers.get("cache-control")).toBe("no-store");
    expect(file.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect((await send(new Request(frame.replace("index.html", "app.js")))).status).toBe(200);
    expect((await send(new Request(frame.replace("index.html", "missing.js")))).status).toBe(404);
    expect((await send(new Request(frame.replace("/u/", "/u/x")))).status).toBe(404);
    expect((await send(new Request(frame, { headers: { "sec-fetch-dest": "iframe" } }))).status).toBe(200);
    expect((await send(new Request(frame, { headers: { "sec-fetch-dest": "document" } }))).status).toBe(404);
    expect(html).not.toContain("Open full page");
    expect((await page(`/preview/${"b".repeat(43)}`)).status).toBe(404);
    expect((await page(`/claim/${made.preview}`)).status).toBe(404);
  });
});

describe("claiming", () => {
  test("asks a signed-out visitor to sign in, offers a signed-in one Claim, and makes it their private page", async () => {
    const made = await published({ description: "Next quarter", provenance: { agent: "claude-code", model: "claude-opus-5-5" } });
    const signedOut = await (await page(`/claim/${made.claim}`)).text();
    expect(signedOut).toContain(`href="/auth/login?return=${encodeURIComponent(`/claim/${made.claim}`)}">Sign in to claim</a>`);
    expect(signedOut).not.toContain('<button class="primary" type="submit">Claim</button>');
    const redirected = await post(`/claim/${made.claim}`, {});
    expect([redirected.status, redirected.headers.get("location")]).toEqual([303, `/auth/login?return=${encodeURIComponent(`/claim/${made.claim}`)}`]);

    const ana = await person("ana@string.example");
    const signedIn = await (await page(`/claim/${made.claim}`, ana.cookie)).text();
    expect(signedIn).toContain(`<form class="inline" method="post" action="/claim/${made.claim}"><button class="primary" type="submit">Claim</button></form>`);
    expect((await send(new Request(await frameOf(`/claim/${made.claim}`, ana.cookie)))).status).toBe(200);

    const claimed = await post(`/claim/${made.claim}`, {}, ana.cookie);
    expect([claimed.status, claimed.headers.get("location")]).toEqual([303, `/a/${made.id}`]);
    const read = await send(new Request(`${APP}/api/v1/artifacts/${made.id}`, { headers: { authorization: `Bearer ${ana.key}` } }));
    const artifact = (await read.json()) as any;
    expect([artifact.title, artifact.description, artifact.visibility, artifact.owner.email, artifact.version.version]).toEqual(["Q4 forecast", "Next quarter", "private", ana.email, 1]);
    expect([artifact.project.name, artifact.file.content.includes("<h1>Q4</h1>"), artifact.provenance.agent]).toEqual(["General", true, "claude-code"]);
    const mine = await send(new Request(`${APP}/api/v1/artifacts?scope=mine`, { headers: { authorization: `Bearer ${ana.key}` } }));
    expect(((await mine.json()) as { artifacts: { id: string }[] }).artifacts.map((each) => each.id)).toEqual([made.id]);

    expect(await stateOf(made.id)).toBe("claimed");
    const [claim] = await events("unclaimed.claim");
    expect([claim.actor_id, claim.artifact_id]).toEqual([ana.id, made.id]);
    expect(JSON.parse(claim.detail)).toMatchObject({ version: 1, expires_at: made.expires_at });
    expect((await events("artifact.create")).map((event) => event.artifact_id)).toEqual([made.id]);
  });

  test("ends both links, the frame and any second claim, and the purge job leaves the page alone", async () => {
    const made = await published();
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const frame = await frameOf(`/preview/${made.preview}`);
    await post(`/claim/${made.claim}`, {}, ana.cookie);

    for (const path of [`/preview/${made.preview}`, `/claim/${made.claim}`, `/preview/${made.preview}/report`]) {
      const gone = await page(path, ben.cookie);
      expect([path, gone.status]).toEqual([path, 410]);
      expect(await gone.text()).toContain(GONE_TITLE);
    }
    expect((await post(`/claim/${made.claim}`, {}, ben.cookie)).status).toBe(410);
    expect((await send(new Request(frame))).status).toBe(404);
    await expire(made.id);
    expect((await purge())["purge-unclaimed"]).toEqual({ due: 0, purged: 0, unfinished: 0, pruned: 0 });
    expect((await blobKeys(env.FILES)).length).toBe(1);
  });

  test("lets only one of two people claiming at once have it", async () => {
    const made = await published();
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const claims = await Promise.all([ana, ben].map((who) => post(`/claim/${made.claim}`, {}, who.cookie)));
    expect(claims.map((response) => response.status).sort()).toEqual([303, 410]);
    expect(await env.STORE.query("SELECT id FROM artifacts")).toEqual([{ id: made.id }]);
    expect(await events("unclaimed.claim")).toHaveLength(1);
  });

  test("refuses someone who may not publish, or over quota, and the page stays claimable", async () => {
    const made = await published();
    const customer = await person("buyer@example.com", null);
    expect(await (await page(`/claim/${made.claim}`, customer.cookie)).text()).toContain("Your account cannot publish, so it cannot claim pages.");
    const refusedCustomer = await post(`/claim/${made.claim}`, {}, customer.cookie);
    expect(refusedCustomer.status).toBe(403);
    expect(await refusedCustomer.text()).toContain("Only the instance&#39;s admins and services publish or edit artifacts");

    useEnv({ STORE: env.STORE, FILES: env.FILES, QUOTA_ARTIFACTS: "0" });
    const ana = await person("ana@string.example");
    const overQuota = await post(`/claim/${made.claim}`, {}, ana.cookie);
    expect(overQuota.status).toBe(413);
    expect(await overQuota.text()).toContain("has reached its quota of 0 artifacts");
    expect([await stateOf(made.id), (await page(`/preview/${made.preview}`)).status]).toEqual(["unclaimed", 200]);

    useEnv({ STORE: env.STORE, FILES: env.FILES });
    expect((await post(`/claim/${made.claim}`, {}, ana.cookie)).status).toBe(303);
  });

  test("refuses a claim into a folder that asks a person to review publishes, since a claim cannot wait", async () => {
    useEnv({ MEMBERS_PUBLISH: "true" });
    const owner = await person("owner@example.com", "team");
    const general = (await (await send(
      new Request(`${APP}/api/v1/artifacts`, { method: "POST", headers: { authorization: `Bearer ${owner.key}`, "content-type": "application/json" }, body: JSON.stringify({ title: "Seed", html: "<p>seed</p>" }) })
    )).json()) as { project: { id: string } };
    await env.STORE.run("UPDATE projects SET review = ? WHERE id = ?", [JSON.stringify(["publish"]), general.project.id]);
    const member = await person("member@example.com", "team");
    const made = await published();

    const held = await post(`/claim/${made.claim}`, {}, member.cookie);
    expect(held.status).toBe(403);
    expect(await held.text()).toContain("Its folder asks a person to review what is published there, and a claim cannot wait for review");
    expect(await stateOf(made.id)).toBe("unclaimed");
    await env.STORE.run("UPDATE projects SET review = NULL WHERE id = ?", [general.project.id]);
    expect((await post(`/claim/${made.claim}`, {}, member.cookie)).status).toBe(303);
  });
});

describe("the purge job", () => {
  test("removes the files of a page nobody claimed in time, records it, and its links answer 410", async () => {
    const made = await published();
    const waiting = await published({}, "198.51.100.4");
    await expire(made.id);
    expect((await purge())["purge-unclaimed"]).toEqual({ due: 1, purged: 1, unfinished: 0, pruned: 0 });
    const kept = await env.STORE.first<{ blob_prefix: string }>("SELECT blob_prefix FROM unclaimed_pages WHERE id = ?", [waiting.id]);
    expect(await blobKeys(env.FILES)).toEqual([`${kept?.blob_prefix}/index.html`]);
    const row = await env.STORE.first<{ purged_at: string | null; state: string; expires_at: string }>("SELECT purged_at, state, expires_at FROM unclaimed_pages WHERE id = ?", [made.id]);
    expect([row?.state, row?.purged_at?.startsWith("claiming:")]).toEqual(["unclaimed", false]);
    const [event] = await events("unclaimed.purge");
    expect([event.artifact_id, JSON.parse(event.detail)]).toEqual([made.id, { expires_at: row?.expires_at, removed: false, objects: 1 }]);
    for (const path of [`/preview/${made.preview}`, `/claim/${made.claim}`]) expect((await page(path)).status).toBe(410);
    expect((await purge())["purge-unclaimed"]).toEqual({ due: 0, purged: 0, unfinished: 0, pruned: 0 });
  });

  test("closes the open reports of a page it purges, and after 30 days deletes its row and theirs", async () => {
    const made = await published();
    await post(`/preview/${made.preview}/report`, { reason: "Spam" });
    await expire(made.id);
    await purge();
    expect(await env.STORE.first<{ outcome: string }>("SELECT outcome FROM unclaimed_reports WHERE page_id = ?", [made.id])).toEqual({ outcome: "expired" });
    const month = new Date(Date.now() + 31 * 24 * 3600_000);
    expect((await runJobs(assertConfig(env), month, [PURGE_UNCLAIMED]))["purge-unclaimed"]).toEqual({ due: 0, purged: 0, unfinished: 0, pruned: 1 });
    expect(await env.STORE.first<{ n: number }>("SELECT (SELECT COUNT(*) FROM unclaimed_pages) + (SELECT COUNT(*) FROM unclaimed_reports) AS n")).toEqual({ n: 0 });
    expect((await page(`/preview/${made.preview}`)).status).toBe(404);
  });

  test("puts a page whose files it could not remove behind every other due page", async () => {
    const stuck = await published();
    const next = await published({}, "198.51.100.4");
    await expire(stuck.id);
    const failing = { ...env.FILES, list: async () => { throw new Error("storage is down"); } } as typeof env.FILES;
    const config = { ...assertConfig(env), blobs: failing };
    expect((await runJobs(config, new Date(), [PURGE_UNCLAIMED]))["purge-unclaimed"]).toMatchObject({ due: 1, purged: 0, unfinished: 1 });
    await expire(next.id);
    await env.STORE.run("UPDATE unclaimed_pages SET expires_at = ? WHERE id = ?", [new Date(Date.now() - 60_000).toISOString(), next.id]);
    const order = await env.STORE.query<{ id: string }>("SELECT id FROM unclaimed_pages WHERE purged_at IS NULL ORDER BY expires_at");
    expect(order.map((row) => row.id)).toEqual([next.id, stuck.id]);
    expect(await env.STORE.first<{ purge_claim: string | null }>("SELECT purge_claim FROM unclaimed_pages WHERE id = ?", [stuck.id])).toEqual({ purge_claim: null });
  });

  test("an expired page can no longer be claimed, even before the job reaches it", async () => {
    const made = await published();
    const ana = await person("ana@string.example");
    await expire(made.id);
    expect((await post(`/claim/${made.claim}`, {}, ana.cookie)).status).toBe(410);
    expect(await env.STORE.first<{ n: number }>("SELECT COUNT(*) AS n FROM artifacts")).toEqual({ n: 0 });
  });
});

describe("reports", () => {
  test("anyone with the preview link reports a page, which /admin lists, and Remove ends it and has the job purge it", async () => {
    const made = await published();
    const form = await (await page(`/preview/${made.preview}/report`)).text();
    expect(form).toContain(`action="/preview/${made.preview}/report"`);
    expect(form).toContain("Q4 forecast");
    const sent = await post(`/preview/${made.preview}/report`, { reason: "Phishing for passwords", email: "Reader@Example.com" });
    expect([sent.status, sent.headers.get("location")]).toEqual([303, `/preview/${made.preview}/report?sent=1`]);
    expect(await (await page(`/preview/${made.preview}/report?sent=1`)).text()).toContain("Thanks, we have your report");
    const report = await env.STORE.first<{ id: string; reporter_email: string | null }>("SELECT id, reporter_email FROM unclaimed_reports WHERE page_id = ?", [made.id]);
    expect(report?.reporter_email).toBe("reader@example.com");
    const [event] = await events("unclaimed.report");
    expect([event.artifact_id, JSON.parse(event.detail).visitor, JSON.parse(event.detail).report_id]).toEqual([made.id, "anonymous", report?.id]);

    const admin = await person("admin@string.example");
    const listed = await (await page("/admin/pages", admin.cookie)).text();
    expect(listed).toContain("Unclaimed pages");
    expect(listed).toContain("1 of 1000 waiting to be claimed.");
    expect(listed).toContain("Phishing for passwords");
    const customer = await person("buyer@example.com", null);
    expect((await post(`/admin/unclaimed/${made.id}/remove`, {}, customer.cookie)).status).toBe(404);
    expect((await post(`/admin/unclaimed/${made.id}/remove`, {}, admin.cookie)).status).toBe(303);
    expect(await stateOf(made.id)).toBe("removed");
    expect((await events("unclaimed.remove")).map((each) => [each.actor_id, each.artifact_id])).toEqual([[admin.id, made.id]]);
    for (const path of [`/preview/${made.preview}`, `/claim/${made.claim}`]) expect((await page(path)).status).toBe(410);
    expect(await (await page("/admin/pages", admin.cookie)).text()).toContain("No open reports.");
    expect((await post(`/admin/unclaimed/${made.id}/remove`, {}, admin.cookie)).status).toBe(409);

    const purged = await published({}, "198.51.100.9");
    await post(`/preview/${purged.preview}/report`, { reason: "Spam" });
    await env.STORE.run("UPDATE unclaimed_pages SET purged_at = ? WHERE id = ?", [new Date().toISOString(), purged.id]);
    expect((await post(`/admin/unclaimed/${purged.id}/remove`, {}, admin.cookie)).status).toBe(409);
    expect(await env.STORE.first<{ outcome: string | null }>("SELECT outcome FROM unclaimed_reports WHERE page_id = ?", [purged.id])).toEqual({ outcome: null });

    expect((await purge())["purge-unclaimed"]).toEqual({ due: 1, purged: 1, unfinished: 0, pruned: 0 });
    expect((await blobKeys(env.FILES)).filter((key) => key.startsWith(`artifacts/${made.id}/`))).toEqual([]);
    expect(JSON.parse((await events("unclaimed.purge"))[0].detail).removed).toBe(true);
  });

  test("an admin dismisses a report, and claiming a page moves its open reports to the artifact's", async () => {
    const admin = await person("admin@string.example");
    const dismissed = await published();
    await post(`/preview/${dismissed.preview}/report`, { reason: "Looks odd" });
    const report = (await env.STORE.first<{ id: string }>("SELECT id FROM unclaimed_reports WHERE page_id = ?", [dismissed.id]))!;
    expect((await post(`/admin/unclaimed/reports/${report.id}/dismiss`, {}, admin.cookie)).status).toBe(303);
    expect(await env.STORE.first<{ outcome: string }>("SELECT outcome FROM unclaimed_reports WHERE id = ?", [report.id])).toEqual({ outcome: "dismissed" });
    expect(await (await page("/admin/pages", admin.cookie)).text()).not.toContain("Looks odd");

    const claimed = await published({}, "198.51.100.4");
    await post(`/preview/${claimed.preview}/report`, { reason: "Malware download" });
    await post(`/claim/${claimed.claim}`, {}, admin.cookie);
    expect(await env.STORE.query("SELECT artifact_id, reason FROM abuse_reports")).toEqual([{ artifact_id: claimed.id, reason: "Malware download" }]);
    expect(await env.STORE.first<{ outcome: string }>("SELECT outcome FROM unclaimed_reports WHERE page_id = ?", [claimed.id])).toEqual({ outcome: "claimed" });
  });

  test("a report needs a reason, and a dead preview link takes none", async () => {
    const made = await published();
    expect((await post(`/preview/${made.preview}/report`, { reason: " " })).status).toBe(400);
    await expire(made.id);
    expect((await post(`/preview/${made.preview}/report`, { reason: "Spam" })).status).toBe(410);
    expect(await env.STORE.first<{ n: number }>("SELECT COUNT(*) AS n FROM unclaimed_reports")).toEqual({ n: 0 });
  });
});
