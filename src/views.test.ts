import { TEAM } from "./config";
import { beforeEach, describe, expect, test } from "bun:test";

import { mintKey, recordSignIn } from "./identity";
import type { Store } from "./store/store";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import { BufferedViews, DirectViews, RETRY_MS, type ViewRow } from "./views";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let artifactID: string;

beforeEach(async () => {
  env = buildEnv();
  const ana = await recordSignIn(env.STORE, "ana@string.example", "ana", TEAM.id, new Date().toISOString());
  const { secret } = await mintKey(
    env.STORE,
    { principalID: ana.id, name: "test", scope: "write", canActAs: false, createdBy: ana.id, expiresAt: null },
    new Date().toISOString()
  );
  const response = await worker.fetch(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "publish_artifact", arguments: { title: "Views", html: "<p>x</p>" } }
      })
    }),
    env,
    new FakeContext()
  );
  artifactID = ((await response.json()) as { result: { structuredContent: { id: string } } }).result.structuredContent.id;
});

const view = (id: string): ViewRow => ({
  id,
  artifact_id: artifactID,
  version: 1,
  viewer_id: null,
  anon_hash: "h",
  at: new Date().toISOString(),
  referrer_host: null,
  ua_family: "Chrome"
});

const beaconFor = (viewID: string, durationMs: number, links: { href: string; text: string }[] = []) => ({
  viewID,
  artifactID,
  beacon: { durationMs, clicks: 1, links }
});

const rows = () =>
  env.STORE.query<{ id: string; duration_ms: number | null; clicks: number; link_clicks: string | null }>(
    "SELECT id, duration_ms, clicks, link_clicks FROM views ORDER BY id"
  );

/** The store, counting the statements and batches sent to it. */
function counted(store: Store): { store: Store; batches: number[] } {
  const batches: number[] = [];
  return {
    batches,
    store: new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (property !== "batch" || typeof value !== "function") return typeof value === "function" ? value.bind(target) : value;
        return (statements: unknown[]) => (batches.push(statements.length), value.call(target, statements));
      }
    })
  };
}

describe("the view queue", () => {
  test("a server writes the views and beacons that come within its window together: one batch of rows, one of counts", async () => {
    const { store, batches } = counted(env.STORE);
    const views = new BufferedViews(store, 20);
    await Promise.all([
      ...["vw_a", "vw_b", "vw_c", "vw_d", "vw_e"].map((id) => views.add({ view: view(id) })),
      views.add(beaconFor("vw_a", 1000)),
      views.add(beaconFor("vw_a", 500)),
      views.add(beaconFor("vw_b", 250)),
      views.add(beaconFor("vw_c", 100, [{ href: "https://example.com/", text: "Example" }]))
    ]);
    expect(batches).toEqual([1, 2]);
    expect((await rows()).map((row) => [row.id, row.duration_ms, row.clicks])).toEqual([
      ["vw_a", 1500, 2],
      ["vw_b", 250, 1],
      ["vw_c", 100, 1],
      ["vw_d", null, 0],
      ["vw_e", null, 0]
    ]);
    expect(JSON.parse((await rows())[2].link_clicks ?? "[]")).toEqual([{ href: "https://example.com/", text: "Example", count: 1 }]);
  });

  test("a view written twice, as a drain taken again would, is kept once", async () => {
    const views = new BufferedViews(env.STORE, 0);
    await views.add({ view: view("vw_a") });
    await views.add({ view: view("vw_a") });
    expect((await rows()).map((row) => row.id)).toEqual(["vw_a"]);
  });

  test("a beacon that comes before its view is tried again a second later, and one whose view never comes is let go", async () => {
    const views = new BufferedViews(env.STORE, 0);
    const started = Date.now();
    const early = views.add(beaconFor("vw_late", 700));
    const orphan = views.add(beaconFor("vw_never", 700));
    await Bun.sleep(RETRY_MS / 2);
    await env.STORE.run("INSERT INTO views (id, artifact_id, version, anon_hash, at) VALUES ('vw_late', ?, 1, 'h', ?)", [
      artifactID,
      new Date().toISOString()
    ]);
    await Promise.all([early, orphan]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(2 * RETRY_MS);
    expect((await rows()).map((row) => [row.id, row.duration_ms])).toEqual([["vw_late", 700]]);
  });

  test("CACHE_DRIVER=none writes each view as it comes", async () => {
    const { store, batches } = counted(env.STORE);
    const views = new DirectViews(store);
    await views.add({ view: view("vw_a") });
    await views.add(beaconFor("vw_a", 300));
    expect(batches).toEqual([1, 1]);
    expect((await rows()).map((row) => [row.id, row.duration_ms])).toEqual([["vw_a", 300]]);
  });
});
