import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { CACHE_SECONDS, EdgeCache, manifestKey, MAX_CACHED_FILE_BYTES, MemoryCache, TieredCache, type ContentCache } from "./cache";
import type { Cache, D1Database } from "./cloudflare.types";
import { assertConfig, TEAM } from "./config";
import { contentURL, LINKS_TAG, mintViewToken, STORAGE_TAG } from "./content";
import { createSession, mintKey, recordSignIn } from "./identity";
import { runJobs } from "./jobs";
import { D1Store } from "./store/d1";
import { APP, buildEnv, CONTENT, FakeContext, FakeD1 } from "./testing/fakes";
import { asServed } from "./testing/pages";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const NOW = () => new Date().toISOString();

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

async function send(request: Request): Promise<Response> {
  const response = await worker.fetch(request, env, ctx);
  await ctx.settle();
  return response;
}

type Person = { id: string; cookie: string; key: string };

async function person(email: string, organizationID: string | null = TEAM.id): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(
    env.STORE,
    { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null },
    NOW()
  );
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
  const { result } = (await response.json()) as { result: { isError?: boolean; structuredContent?: any; content: { text: string }[] } };
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

const PAGE = [
  { path: "index.html", content: "<!doctype html><p>numbers</p>" },
  { path: "app.js", content: "render()" }
];

/** No sign-in here records a membership, so the organization's first admin is appointed as an operator would. */
async function appoint(admin: Person, organizationID: string): Promise<void> {
  await env.STORE.batch([
    {
      sql: "INSERT INTO organizations (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING",
      params: [organizationID, organizationID, NOW()]
    },
    {
      sql: "INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES (?, ?, 'admin', ?) ON CONFLICT (organization_id, principal_id) DO UPDATE SET role = 'admin'",
      params: [organizationID, admin.id, NOW()]
    }
  ]);
}

const publish = (
  owner: Person,
  visibility: string,
  extra: Record<string, unknown> = {}
): Promise<{ id: string; public_url: string | null }> =>
  tool(owner.key, "publish_artifact", { title: "Dashboard", visibility, files: PAGE, ...extra });

const post = (path: string, fields: Record<string, string>, cookie: string) =>
  send(new Request(`${APP}${path}`, { method: "POST", headers: { origin: APP, cookie }, body: new URLSearchParams(fields) }));

/** The iframe the viewer page, or a share link's page, hands a browser. */
async function frameOf(url: string, cookie?: string): Promise<string> {
  const page = await send(new Request(url.startsWith("http") ? url : `${APP}${url}`, { headers: cookie ? { cookie } : {} }));
  const frame = (await page.text()).match(/<iframe class="frame" src="([^"]+)"/)?.[1]?.replace(/&amp;/g, "&");
  if (!frame) throw new Error(`no frame: HTTP ${page.status}`);
  return frame;
}

const load = (frame: string, method = "GET") => send(new Request(frame, { method }));

/** The content URL an embed address hands the site that frames it. */
async function embedFrame(address: string): Promise<string> {
  const response = await send(new Request(address.startsWith("http") ? address : `${APP}${address}`));
  expect(response.status).toBe(302);
  return response.headers.get("location") ?? "";
}

const frameAncestors = (response: Response) => response.headers.get("content-security-policy")?.match(/frame-ancestors ([^;]+)/)?.[1];

/** Opens a link that asks before it spends a use, as a browser does, and the frame its page then hands that browser. */
async function spend(url: string): Promise<string> {
  const opened = await send(new Request(url, { method: "POST", headers: { origin: APP }, body: new URLSearchParams() }));
  expect(opened.status).toBe(303);
  const cookies = opened.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
  return frameOf(url, cookies);
}

/** Loads every file of the page twice, so the second load is served from the cache, and checks both; a commenter's page ends in the comments script. */
async function warm(frame: string): Promise<void> {
  const base = frame.slice(0, frame.lastIndexOf("/") + 1);
  for (let round = 0; round < 2; round++) {
    for (const file of PAGE) {
      const response = await load(`${base}${file.path}`);
      expect(response.status).toBe(200);
      expect(await response.text()).toStartWith(file.path.endsWith(".html") ? asServed(file.content, "") : file.content);
    }
  }
}

/** Counts what goes to the database and to file storage, through the Worker's own stores. */
function counting(): { db: number; blob: number } {
  const counts = { db: 0, blob: 0 };
  const watch = <T extends object>(target: T, methods: string[], counter: "db" | "blob"): T =>
    new Proxy(target, {
      get(object, property) {
        const value = Reflect.get(object, property);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (methods.includes(String(property))) counts[counter]++;
          return value.apply(object, args);
        };
      }
    });
  env = { ...env, STORE: watch(env.STORE, ["query", "first", "run", "batch"], "db"), FILES: watch(env.FILES, ["get"], "blob") };
  return counts;
}

async function blobKey(id: string, path: string): Promise<string> {
  const row = await env.STORE.first<{ blob_prefix: string }>("SELECT blob_prefix FROM versions WHERE artifact_id = ? AND version = 1", [
    id
  ]);
  return `${row?.blob_prefix}/${path}`;
}

describe("a page served from the cache", () => {
  test("each file is one query, and its bytes come from storage once", async () => {
    const counts = counting();
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const { id } = await publish(ana, "org");
    const frame = await frameOf(`/a/${id}`, ben.cookie);
    const base = frame.slice(0, frame.lastIndexOf("/") + 1);
    const reads = async () => {
      const before = { ...counts };
      for (const file of PAGE) expect((await load(`${base}${file.path}`)).status).toBe(200);
      return { db: counts.db - before.db, blob: counts.blob - before.blob };
    };
    expect(await reads()).toEqual({ db: 2, blob: 2 });
    expect(await reads()).toEqual({ db: 2, blob: 0 });
  });

  test("a HEAD answers the headers alone, warm or not, and never reads a cache", async () => {
    const counts = counting();
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "public");
    const frame = await frameOf(`/a/${id}`);
    for (let round = 0; round < 2; round++) {
      const head = await load(frame, "HEAD");
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe(String(PAGE[0].content.length + STORAGE_TAG.length + LINKS_TAG.length));
      expect(await head.text()).toBe("");
      await load(frame);
    }
    expect(await assertConfig(env).cache.file(await blobKey(id, "index.html"))).not.toBeNull();
    expect(counts.blob).toBe(3);
  });

  test("the page a commenter loads keeps the script that anchors comments, warm or not", async () => {
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "org");
    const frame = await frameOf(`/a/${id}`, ana.cookie);
    const expected = asServed(PAGE[0].content, `${LINKS_TAG}<script defer src="/__annotate.js" data-app="${APP}"></script>`);
    for (let round = 0; round < 2; round++) {
      const entry = await load(frame);
      expect(entry.headers.get("content-length")).toBe(String(new TextEncoder().encode(expected).length));
      expect(await entry.text()).toBe(expected);
    }
    const app = await load(frame.replace(/index\.html$/, "app.js"));
    expect(await app.text()).toBe(PAGE[1].content);
  });

  test("a file larger than the cache keeps streams from storage each time", async () => {
    const counts = counting();
    const ana = await person("ana@string.example");
    const big = "x".repeat(MAX_CACHED_FILE_BYTES + 1);
    const { id } = await tool(ana.key, "publish_artifact", {
      title: "Big",
      visibility: "public",
      files: [{ path: "index.html", content: big }]
    });
    const frame = await frameOf(`/a/${id}`);
    for (let round = 0; round < 2; round++) {
      const before = counts.blob;
      expect((await (await load(frame)).text()).length).toBe(big.length + STORAGE_TAG.length + LINKS_TAG.length);
      expect(counts.blob - before).toBe(1);
    }
  });

  test("CACHE_DRIVER=none reads every file from storage every time", async () => {
    env = buildEnv({ CACHE_DRIVER: "none" });
    const counts = counting();
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "public");
    const frame = await frameOf(`/a/${id}`);
    await warm(frame);
    expect(counts.blob).toBe(4);
  });

  test("another isolate in the same data center gets the files from the Cache API", async () => {
    const stored = new Map<string, Response>();
    const edge: Cache = {
      match: async (request) => stored.get(request.url)?.clone(),
      put: async (request, response) => void stored.set(request.url, response)
    };
    const counts = counting();
    const isolate = (): ContentCache => new TieredCache(new MemoryCache(1024 * 1024), new EdgeCache(async () => edge, CONTENT));
    env = { ...env, CACHE: isolate() };
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "public");
    const frame = await frameOf(`/a/${id}`);
    await load(frame);
    expect(counts.blob).toBe(1);
    const key = await blobKey(id, "index.html");
    expect([...stored.keys()]).toEqual([`${CONTENT}/__cache/${key}`]);
    expect(stored.get(`${CONTENT}/__cache/${key}`)?.headers.get("cache-control")).toBe("public, max-age=86400");

    env = { ...env, CACHE: isolate() };
    expect(await (await load(frame)).text()).toBe(asServed(PAGE[0].content));
    expect(counts.blob).toBe(1);
  });
});

describe("a warm cache never delays a revoke", () => {
  test("narrowing visibility refuses the next request, signed in or not", async () => {
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const { id } = await publish(ana, "public");
    const anonymous = await frameOf(`/a/${id}`);
    const member = await frameOf(`/a/${id}`, ben.cookie);
    await warm(anonymous);
    await warm(member);

    await tool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "org" });
    expect((await load(anonymous)).status).toBe(404);
    expect((await load(member)).status).toBe(200);
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "private" });
    expect((await load(member)).status).toBe(404);
    expect((await load(member.replace(/index\.html$/, "app.js"))).status).toBe(404);
  });

  test("revoking its share link refuses the next request", async () => {
    const ana = await person("ana@string.example");
    const { id, public_url } = await publish(ana, "public");
    const frame = await frameOf(public_url ?? "");
    await warm(frame);
    const [link] = (await tool(ana.key, "list_share_links", { artifact_id: id })).links;
    await tool(ana.key, "revoke_share_link", { link_id: link.id });
    expect((await load(frame)).status).toBe(404);
  });

  test("taking it down refuses the next request with 451", async () => {
    const ana = await person("ana@string.example");
    const admin = await person("root@string.example");
    const { id } = await publish(ana, "public");
    const frame = await frameOf(`/a/${id}`);
    await warm(frame);
    expect((await post(`/admin/artifacts/${id}/takedown`, { reason: "Phishing" }, admin.cookie)).status).toBe(303);
    expect((await load(frame)).status).toBe(451);
  });

  test("deleting refuses the next request, and purging keeps refusing it", async () => {
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "public");
    const frame = await frameOf(`/a/${id}`);
    await warm(frame);
    expect(await assertConfig(env).cache.file(await blobKey(id, "index.html"))).not.toBeNull();

    await tool(ana.key, "delete_artifact", { artifact_id: id });
    expect((await load(frame)).status).toBe(410);
    await tool(ana.key, "purge_artifact", { artifact_id: id });
    await runJobs(assertConfig(env), new Date());
    expect((await load(frame)).status).toBe(410);
  });

  test("revoking a grant on it, on its project or on its organization refuses the next request", async () => {
    const ana = await person("ana@string.example");
    const cara = await person("cara@example.com", null);
    const share = (resource_type: string, resource_id: string) =>
      tool(ana.key, "share_resource", { resource_type, resource_id, principal: { principal_id: cara.id }, role: "viewer" });
    const unshare = (resource_type: string, resource_id: string) =>
      tool(ana.key, "unshare_resource", { resource_type, resource_id, principal: { principal_id: cara.id } });

    const own = await publish(ana, "private");
    await share("artifact", own.id);
    const direct = await frameOf(`/a/${own.id}`, cara.cookie);
    await warm(direct);
    await unshare("artifact", own.id);
    expect((await load(direct)).status).toBe(404);

    const clients = await tool(ana.key, "create_project", { name: "Clients" });
    const nested = await tool(ana.key, "create_project", { name: "Acme", parent_id: clients.id });
    const filed = await publish(ana, "private", { project_id: nested.id });
    await share("project", clients.id);
    const viaProject = await frameOf(`/a/${filed.id}`, cara.cookie);
    await warm(viaProject);
    const internal = await tool(ana.key, "create_project", { name: "Internal" });
    await tool(ana.key, "move_artifact", { artifact_id: filed.id, project_id: internal.id });
    expect((await load(viaProject)).status).toBe(404);

    const team = await publish(ana, "org");
    await appoint(ana, TEAM.id);
    await share("org", TEAM.id);
    const viaOrganization = await frameOf(`/a/${team.id}`, cara.cookie);
    await warm(viaOrganization);
    await unshare("org", TEAM.id);
    expect((await load(viaOrganization)).status).toBe(404);
  });

  test("disabling the person a token was minted for refuses their next request", async () => {
    const ana = await person("ana@string.example");
    const ben = await person("ben@string.example");
    const admin = await person("root@string.example");
    const { id } = await publish(ana, "org");
    const frame = await frameOf(`/a/${id}`, ben.cookie);
    await warm(frame);
    expect((await post(`/admin/principals/${ben.id}/disable`, {}, admin.cookie)).status).toBe(303);
    expect((await load(frame)).status).toBe(404);
  });

  test("a single-use link turns away every other browser once spent, and revoking it stops the frame the spender kept", async () => {
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "public");
    const link = await tool(ana.key, "create_share_link", { artifact_id: id, label: "Recipient A", max_uses: 1 });
    const frame = await spend(link.url);
    await warm(frame);

    expect((await send(new Request(link.url))).status).toBe(410);
    expect((await load(frame)).status).toBe(200);
    await tool(ana.key, "revoke_share_link", { link_id: link.id });
    expect((await load(frame)).status).toBe(404);
    expect((await load(frame.replace(/index\.html$/, "app.js"))).status).toBe(404);
  });

  test("a link's expiry stops the frame it opened", async () => {
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "public");
    const link = await tool(ana.key, "create_share_link", { artifact_id: id, label: "Recipient B", max_uses: 1 });
    const frame = await spend(link.url);
    await warm(frame);

    await env.STORE.run("UPDATE share_links SET expires_at = ? WHERE id = ?", [new Date(Date.now() - 1000).toISOString(), link.id]);
    expect((await load(frame)).status).toBe(404);
  });

  test("an embed's sites are read on every request, and turning embedding off refuses the next one", async () => {
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "public");
    const embedOn = (sites: string[]) => tool(ana.key, "update_artifact_settings", { artifact_id: id, embed_sites: sites });
    await embedOn(["https://docs.example.com"]);
    const frame = await embedFrame(`/embed/${id}`);
    await warm(frame);
    expect(frameAncestors(await load(frame))).toBe(`${APP} https://docs.example.com`);

    await embedOn(["https://wiki.example.com"]);
    expect(frameAncestors(await load(frame))).toBe(`${APP} https://wiki.example.com`);
    await embedOn([]);
    expect((await load(frame)).status).toBe(404);
    expect((await load(frame.replace(/index\.html$/, "app.js"))).status).toBe(404);
  });

  test("an embed of a page that opens only through its link stops once that link is revoked", async () => {
    const ana = await person("ana@string.example");
    const { id } = await publish(ana, "public");
    await tool(ana.key, "update_artifact_settings", { artifact_id: id, embed_sites: ["https://docs.example.com"] });
    const [link] = (await tool(ana.key, "list_share_links", { artifact_id: id })).links;
    const { reissued } = await tool(ana.key, "revoke_share_link", { link_id: link.id, reissue: true });
    const frame = await embedFrame(`${reissued.url}/embed`);
    await warm(frame);
    await tool(ana.key, "revoke_share_link", { link_id: reissued.id });
    expect((await load(frame)).status).toBe(404);
  });

  for (const before of ["0007_projects.sql", "0009_principals_grants.sql"]) {
    test(`before ${before}, a warm page opens and narrowing it refuses the next request`, async () => {
      env = buildEnv({}, before);
      const ana = await person("ana@string.example");
      const ben = await person("ben@string.example");
      const { id } = await publish(ana, "org");
      const frame = await frameOf(`/a/${id}`, ben.cookie);
      await warm(frame);
      await tool(ana.key, "update_artifact_settings", { artifact_id: id, visibility: "private" });
      expect((await load(frame)).status).toBe(404);
    });
  }
});

describe("a warm cache never serves what the review gate holds", () => {
  /** Another key of `holder`'s, which asks a person to review what it makes public. */
  async function reviewedKey(holder: Person): Promise<string> {
    const limits = { tools: null, max_visibility: null, projects: null, review: ["public" as const] };
    const key = { principalID: holder.id, name: "reviewed", scope: "write" as const, canActAs: false, createdBy: holder.id, expiresAt: null, limits };
    return (await mintKey(env.STORE, key, NOW())).secret;
  }

  /** A content URL for `version`, as a viewer page would mint one for someone signed out. */
  async function signedOutURL(id: string, version: number): Promise<string> {
    const config = assertConfig(env);
    return contentURL(config, await mintViewToken(config, { artifactID: id, version, viewerID: null }));
  }

  test("a version waiting for review is served nowhere until it is approved", async () => {
    const ana = await person("ana@string.example");
    const careful = await reviewedKey(ana);
    const { id } = await publish(ana, "public");
    await warm(await frameOf(`/a/${id}`));

    const held = await tool(careful, "publish_artifact", { artifact_id: id, html: "<p>held</p>" });
    expect([held.pending_review.change, held.pending_review.version]).toEqual(["publish", 2]);
    expect((await load(await signedOutURL(id, 2))).status).toBe(404);
    expect(await (await load(await frameOf(`/a/${id}`))).text()).toStartWith(asServed(PAGE[0].content, ""));

    await tool(ana.key, "approve_review_request", { review_id: held.pending_review.id });
    expect(await (await load(await frameOf(`/a/${id}`))).text()).toStartWith(asServed("<p>held</p>", ""));
  });

  test("a page waiting to go public stays closed to anyone signed out, however warm", async () => {
    const ana = await person("ana@string.example");
    const careful = await reviewedKey(ana);
    const { id } = await publish(ana, "org");
    await warm(await frameOf(`/a/${id}`, ana.cookie));
    const signedOut = await signedOutURL(id, 1);
    expect((await load(signedOut)).status).toBe(404);

    const held = await tool(careful, "update_artifact_settings", { artifact_id: id, visibility: "public" });
    expect([held.pending_review.change, held.visibility]).toEqual(["visibility", "org"]);
    expect((await load(signedOut)).status).toBe(404);
    await tool(ana.key, "approve_review_request", { review_id: held.pending_review.id });
    expect((await load(signedOut)).status).toBe(200);
  });
});

describe("D1 sessions", () => {
  test("each request reads through a session of its own that starts at the primary", async () => {
    const d1 = new FakeD1();
    env = buildEnv({ STORE: undefined, DB: d1 });
    env.STORE = new D1Store(d1);
    const ana = await person("ana@string.example");
    delete (env as { STORE?: unknown }).STORE;
    const { id } = await publish(ana, "public");
    const frame = await frameOf(`/a/${id}`);
    const before = d1.sessions.length;
    await load(frame);
    await load(frame);
    expect(d1.sessions.slice(before).map((session) => [session.constraint, session.prepared.length])).toEqual([
      ["first-primary", 1],
      ["first-primary", 1]
    ]);
  });

  test("a D1 binding without sessions is read directly", async () => {
    const d1 = new FakeD1();
    const plain: D1Database = { prepare: (sql) => d1.prepare(sql), batch: (statements) => d1.batch(statements) };
    env = buildEnv({ STORE: undefined, DB: plain });
    env.STORE = new D1Store(d1);
    const ana = await person("ana@string.example");
    delete (env as { STORE?: unknown }).STORE;
    const { id } = await publish(ana, "public");
    await warm(await frameOf(`/a/${id}`));
  });
});

describe("the cache tiers", () => {
  const bytes = (size: number, fill = 1) => new Uint8Array(size).fill(fill);

  test("memory lets go of what was used longest ago, and holds no entry over an eighth of it", async () => {
    const memory = new MemoryCache(800);
    for (let index = 0; index < 8; index++) await memory.keepFile(`k${index}`, bytes(100, index));
    expect(await memory.file("k0")).not.toBeNull();
    await memory.keepFile("k8", bytes(100));
    expect(await memory.file("k1")).toBeNull();
    expect(await memory.file("k0")).not.toBeNull();
    await memory.keepFile("huge", bytes(101));
    expect(await memory.file("huge")).toBeNull();
  });

  test("memory lets an entry go a day after it was kept, so a purged file's copy does not outlive it by more", async () => {
    let now = 0;
    const memory = new MemoryCache(1024, () => now);
    await memory.keepManifest(manifestKey("art_a", 1), { files: [], blobPrefix: "artifacts/art_a/up_1" });
    await memory.keepFile("artifacts/art_a/up_1/index.html", bytes(3));
    now += CACHE_SECONDS * 1000 - 1;
    expect(await memory.file("artifacts/art_a/up_1/index.html")).not.toBeNull();
    now += 1;
    expect(await memory.file("artifacts/art_a/up_1/index.html")).toBeNull();
    expect(await memory.manifest(manifestKey("art_a", 1))).toBeNull();
  });

  test("a file the shared tier has is kept in memory too, and a manifest stays in memory", async () => {
    const memory = new MemoryCache(1024);
    const shared = new MemoryCache(1024);
    const tiers = new TieredCache(memory, shared);
    await shared.keepFile("k", bytes(4, 7));
    expect(await tiers.file("k")).toEqual(bytes(4, 7));
    expect(await memory.file("k")).toEqual(bytes(4, 7));
    await tiers.keepManifest("art_a@1", { files: [], blobPrefix: "artifacts/art_a/up_1" });
    expect(await shared.manifest("art_a@1")).toBeNull();
    expect(await memory.manifest("art_a@1")).not.toBeNull();
  });

  test("a Cache API that fails costs only the read it would have saved", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const broken: Cache = {
        match: async () => {
          throw new Error("cache unavailable");
        },
        put: async () => {
          throw new Error("cache unavailable");
        }
      };
      const edge = new EdgeCache(async () => broken, CONTENT);
      await edge.keepFile("k", bytes(1));
      expect(await edge.file("k")).toBeNull();
      expect(logged).toHaveBeenCalledTimes(2);
    } finally {
      logged.mockRestore();
    }
  });
});
