import { beforeEach, describe, expect, test } from "bun:test";

import { SESSION_COOKIE } from "./auth";
import { createSession, mintKey, recordSignIn } from "./identity";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";

// Ben owns the pages. Ana is staff, so an admin in the browser, and can open every one of them.
let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
type Person = { cookie: string; key: string };
let ana: Person;
let ben: Person;

const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

async function person(email: string): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], null, NOW());
  const cookie = `${SESSION_COOKIE}=${await createSession(env.STORE, user.id, new Date(), 1)}`;
  const { secret } = await mintKey(env.STORE, { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW());
  return { cookie, key: secret };
}

async function mcp(key: string, name: string, args: Record<string, unknown>) {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  return ((await response.json()) as { result: { isError?: boolean; structuredContent?: any; content: { text: string }[] } }).result;
}

async function publish(visibility: string): Promise<string> {
  return (await mcp(ben.key, "publish_artifact", { title: `Ben's ${visibility} page`, html: "x", visibility })).structuredContent.id;
}

const DELETES: Record<string, (who: Person, id: string) => Promise<{ deleted: boolean; refusal: string }>> = {
  "the browser": async (who, id) => {
    const response = await send(new Request(`${APP}/a/${id}/delete`, { method: "POST", headers: { cookie: who.cookie, origin: APP }, body: new URLSearchParams() }));
    return { deleted: response.status === 303, refusal: response.status === 403 ? (await response.text()).replaceAll("&#39;", "'") : "" };
  },
  REST: async (who, id) => {
    const response = await send(new Request(`${APP}/api/v1/artifacts/${id}`, { method: "DELETE", headers: { authorization: `Bearer ${who.key}` } }));
    return { deleted: response.status === 200, refusal: response.status === 403 ? ((await response.json()) as { error: { message: string } }).error.message : "" };
  },
  "MCP delete_artifact": async (who, id) => {
    const result = await mcp(who.key, "delete_artifact", { artifact_id: id });
    return { deleted: result.structuredContent?.deleted === true, refusal: result.isError ? result.content[0].text : "" };
  }
};

const opens = async (who: Person, id: string) => (await send(new Request(`${APP}/a/${id}`, { headers: { cookie: who.cookie } }))).status === 200;

beforeEach(async () => {
  env = buildEnv();
  ctx = new FakeContext();
  ana = await person("ana@string.example");
  ben = await person("ben@string.example");
});

describe("deleting an artifact", () => {
  for (const [surface, remove] of Object.entries(DELETES)) {
    for (const visibility of ["org", "public"]) {
      test(`through ${surface}, an admin who can open someone else's ${visibility} page is refused`, async () => {
        const id = await publish(visibility);
        expect((await send(new Request(`${APP}/admin`, { headers: { cookie: ana.cookie } }))).status).toBe(200);
        expect(await opens(ana, id)).toBe(true);
        const outcome = await remove(ana, id);
        expect(outcome.deleted).toBe(false);
        expect(outcome.refusal).toContain("Deleting this artifact needs the admin role, and you have viewer");
        expect(await opens(ben, id)).toBe(true);
      });
    }

    test(`through ${surface}, the owner can delete`, async () => {
      const id = await publish("org");
      expect(await remove(ben, id)).toEqual({ deleted: true, refusal: "" });
      expect(await opens(ben, id)).toBe(false);
    });
  }

  test("the viewer page shows the delete control to the owner only", async () => {
    for (const visibility of ["org", "public"]) {
      const id = await publish(visibility);
      const control = `action="/a/${id}/delete"`;
      expect(await (await send(new Request(`${APP}/a/${id}`, { headers: { cookie: ben.cookie } }))).text()).toContain(control);
      expect(await (await send(new Request(`${APP}/a/${id}`, { headers: { cookie: ana.cookie } }))).text()).not.toContain(control);
    }
    const publicID = await publish("public");
    expect(await (await send(new Request(`${APP}/a/${publicID}`))).text()).not.toContain(`action="/a/${publicID}/delete"`);
  });
});
