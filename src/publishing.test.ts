import { beforeEach, describe, expect, test } from "bun:test";

import { loadSpec } from "../sdks/spec";
import { mintAgentKey, mintKey, recordSignIn } from "./identity";
import type { KeyLimits } from "./restrictions";
import type { Store } from "./store/store";
import { APP, buildEnv, FakeContext, notAllowed, readOnlyRefused } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

const NO_LIMITS: KeyLimits = { tools: null, max_visibility: null, projects: null };
const NO_SUCH_PROJECT = "No such project, or you cannot see it";
const STAFF_ONLY = "Only the instance's admins and services publish or edit artifacts";
const GENERAL = "prj_default_team";

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Person = { id: string; email: string; key: string };
type Agent = { id: string; key: string };
type Fields = { role: string | null; can_publish: boolean; review_required: boolean };

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

async function person(email: string, organizationID: string | null): Promise<Person> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], organizationID, NOW());
  return { id: user.id, email, key: await keyOf(user.id) };
}

/** Another key of `holderID`'s, restricted by `limits` as the key forms make one. */
async function keyOf(holderID: string, scope: "read" | "write" = "write", limits?: Partial<KeyLimits>): Promise<string> {
  const key = { principalID: holderID, name: "laptop", scope, canActAs: false, createdBy: holderID, expiresAt: null, ...(limits ? { limits: { ...NO_LIMITS, ...limits } } : {}) };
  return (await mintKey(env.STORE, key, NOW())).secret;
}

async function agentOf(sponsor: Person, name: string): Promise<Agent> {
  const agent = await tool(sponsor.key, "create_agent", { name, agent_type: "claude" });
  const minted = await mintAgentKey(env.STORE, { principalID: agent.id, name: "laptop", scope: "write", canActAs: false, createdBy: sponsor.id, expiresAt: null }, NOW());
  if (!minted) throw new Error("no key minted");
  return { id: agent.id, key: minted.secret };
}

async function callTool(secret: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
}

async function tool(secret: string, name: string, args: Record<string, unknown>): Promise<any> {
  const result = await callTool(secret, name, args);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

/**
 * `store`, calling `count` with what each statement binds and whether it reads. Every other method is forwarded
 * untouched: jsonValue takes a third argument only Postgres reads.
 */
function counting(store: Store, count: (params: unknown[] | undefined, reads: boolean) => void): Store {
  return new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property === "batch") return (statements: { params: unknown[] }[]) => (statements.forEach((one) => count(one.params, false)), value.call(target, statements));
      if (property === "query" || property === "first" || property === "run") {
        return (sql: string, params?: unknown[]) => (count(params, property !== "run"), value.call(target, sql, params));
      }
      return value.bind(target);
    }
  });
}

const rest = (secret: string, path: string) => send(new Request(`${APP}${path}`, { headers: { authorization: `Bearer ${secret}` } }));

const fieldsOf = (project: Fields): Fields => ({ role: project.role, can_publish: project.can_publish, review_required: project.review_required });

const share = (secret: string, projectID: string, principal: Record<string, string>, role: string) =>
  tool(secret, "share_resource", { resource_type: "project", resource_id: projectID, principal, role });

/** Every project list_projects shows the key, a level at a time from the top, by id. */
async function everyListed(secret: string): Promise<Map<string, any>> {
  const found = new Map<string, any>();
  const levels: (string | undefined)[] = [undefined];
  while (levels.length > 0) {
    const parent = levels.shift();
    const { projects } = await tool(secret, "list_projects", parent ? { parent_id: parent } : {});
    for (const project of projects) {
      found.set(project.id, project);
      levels.push(project.id);
    }
  }
  return found;
}

/**
 * ana and bo are staff, admins by the rule; dee is a member of the team. ana made Team with
 * Reports inside it, and Gated, which asks a person to review every publish, with Inner inside it; dee made Drafts.
 */
type World = { ana: Person; bo: Person; dee: Person; team: string; reports: string; gated: string; inner: string; drafts: string };

async function world(): Promise<World> {
  const [ana, bo, dee] = [await person("ana@string.example", null), await person("bo@string.example", null), await person("dee@example.com", "team")];
  await tool(ana.key, "publish_artifact", { title: "In General", html: "<p>x</p>" });
  const team = (await tool(ana.key, "create_project", { name: "Team" })).id;
  const reports = (await tool(ana.key, "create_project", { name: "Reports", parent_id: team })).id;
  const gated = (await tool(ana.key, "create_project", { name: "Gated" })).id;
  const inner = (await tool(ana.key, "create_project", { name: "Inner", parent_id: gated })).id;
  await tool(ana.key, "update_project", { project_id: gated, review: ["publish"] });
  const drafts = (await tool(dee.key, "create_project", { name: "Drafts" })).id;
  return { ana, bo, dee, team, reports, gated, inner, drafts };
}

/** An agent of `sponsor`'s that ana gave `role` on `projectID`. */
async function granted(w: World, sponsor: Person, projectID: string, role: string): Promise<string> {
  const agent = await agentOf(sponsor, `Agent on ${projectID}`);
  await share(w.ana.key, projectID, { principal_id: agent.id }, role);
  return agent.key;
}

type Case = {
  name: string;
  /** The key that publishes, and the project it publishes into. */
  setup: (w: World) => Promise<{ secret: string; project: string }>;
  /** What list_projects and read_project say there, or null when neither shows the project. */
  expected: Fields | null;
  /** What a refused publish says, from its start. */
  refused?: string;
};

const CASES: Case[] = [
  {
    name: "a role inherited from the project above",
    setup: async (w) => ({ secret: await granted(w, w.ana, w.team, "editor"), project: w.reports }),
    expected: { role: "editor", can_publish: true, review_required: false }
  },
  {
    name: "a direct grant of editor",
    setup: async (w) => ({ secret: await granted(w, w.ana, w.reports, "editor"), project: w.reports }),
    expected: { role: "editor", can_publish: true, review_required: false }
  },
  {
    name: "a direct grant of viewer",
    setup: async (w) => ({ secret: await granted(w, w.ana, w.reports, "viewer"), project: w.reports }),
    expected: { role: "viewer", can_publish: false, review_required: false },
    refused: "Publishing into this project needs the editor role, and you have viewer"
  },
  {
    name: "owning the project",
    setup: async (w) => ({ secret: w.ana.key, project: w.team }),
    expected: { role: "admin", can_publish: true, review_required: false }
  },
  {
    name: "the organization's role in General",
    setup: async (w) => ({ secret: w.bo.key, project: GENERAL }),
    expected: { role: "editor", can_publish: true, review_required: false }
  },
  {
    name: "the organization's role in a colleague's project",
    setup: async (w) => ({ secret: w.bo.key, project: w.team }),
    expected: { role: "viewer", can_publish: false, review_required: false },
    refused: "Publishing into this project needs the editor role, and you have viewer"
  },
  {
    name: "an agent capped at what its sponsor holds",
    setup: async (w) => ({ secret: await granted(w, w.bo, w.team, "editor"), project: w.team }),
    expected: { role: "viewer", can_publish: false, review_required: false },
    refused: "Publishing into this project needs the editor role, and you have viewer"
  },
  {
    name: "a key limited to one project, inside it",
    setup: async (w) => ({ secret: await keyOf(w.ana.id, "write", { projects: [w.reports] }), project: w.reports }),
    expected: { role: "admin", can_publish: true, review_required: false }
  },
  {
    name: "a key limited to one project, outside it",
    setup: async (w) => ({ secret: await keyOf(w.ana.id, "write", { projects: [w.reports] }), project: GENERAL }),
    expected: null,
    refused: NO_SUCH_PROJECT
  },
  {
    name: "a read-only key",
    setup: async (w) => ({ secret: await keyOf(w.ana.id, "read"), project: w.team }),
    expected: { role: "admin", can_publish: false, review_required: false },
    refused: readOnlyRefused("publish_artifact")
  },
  {
    name: "a key whose tools leave out publish_artifact",
    setup: async (w) => ({ secret: await keyOf(w.ana.id, "write", { tools: ["list_projects", "read_project"] }), project: w.team }),
    expected: { role: "admin", can_publish: false, review_required: false },
    refused: notAllowed("publish_artifact")
  },
  {
    name: "MEMBERS_PUBLISH off",
    setup: async (w) => ({ secret: w.dee.key, project: w.drafts }),
    expected: { role: "admin", can_publish: false, review_required: false },
    refused: STAFF_ONLY
  },
  {
    name: "MEMBERS_PUBLISH on",
    setup: async (w) => {
      env.MEMBERS_PUBLISH = "true";
      return { secret: w.dee.key, project: w.drafts };
    },
    expected: { role: "admin", can_publish: true, review_required: false }
  },
  {
    name: "a project shared with someone outside the team",
    setup: async (w) => {
      env.MEMBERS_PUBLISH = "true";
      const eve = await person("eve@example.net", null);
      await share(w.ana.key, w.team, { email: eve.email }, "editor");
      return { secret: eve.key, project: w.team };
    },
    expected: { role: "editor", can_publish: false, review_required: false },
    refused: '"Team" is the team\'s, which you are not in'
  },
  {
    name: "a project that asks to review every publish",
    setup: async (w) => ({ secret: await granted(w, w.ana, w.gated, "editor"), project: w.gated }),
    expected: { role: "editor", can_publish: true, review_required: true }
  },
  {
    name: "a project inside one that asks to review every publish",
    setup: async (w) => ({ secret: await granted(w, w.ana, w.gated, "editor"), project: w.inner }),
    expected: { role: "editor", can_publish: true, review_required: true }
  },
  {
    name: "a project that asks for review, to someone who may not publish there",
    setup: async (w) => ({ secret: await granted(w, w.ana, w.gated, "viewer"), project: w.gated }),
    expected: { role: "viewer", can_publish: false, review_required: false },
    refused: "Publishing into this project needs the editor role, and you have viewer"
  },
  {
    name: "a key that asks to review every publish",
    setup: async (w) => ({ secret: await keyOf(w.ana.id, "write", { review: ["publish"] }), project: w.team }),
    expected: { role: "admin", can_publish: true, review_required: true }
  },
  {
    name: "a key that asks to review only public pages",
    setup: async (w) => ({ secret: await keyOf(w.ana.id, "write", { review: ["public"] }), project: w.team }),
    expected: { role: "admin", can_publish: true, review_required: false }
  }
];

describe("each project's role, can_publish and review_required", () => {
  for (const row of CASES) {
    test(`match what publishing there does: ${row.name}`, async () => {
      const w = await world();
      const { secret, project } = await row.setup(w);

      const listed = (await everyListed(secret)).get(project);
      const read = await callTool(secret, "read_project", { project_id: project });
      if (row.expected === null) {
        expect(listed).toBeUndefined();
        expect(read.content[0].text).toBe(NO_SUCH_PROJECT);
      } else {
        expect(fieldsOf(listed)).toEqual(row.expected);
        expect(fieldsOf(read.structuredContent)).toEqual(row.expected);
      }

      const published = await callTool(secret, "publish_artifact", { title: row.name, html: "<p>page</p>", project_id: project });
      const outcome = published.isError ? published.content[0].text : published.structuredContent.pending_review?.change === "publish" ? "held" : "published";
      const fields = row.expected ?? { role: null, can_publish: false, review_required: false };
      if (fields.can_publish) expect(outcome).toBe(fields.review_required ? "held" : "published");
      else expect(outcome).toStartWith(row.refused ?? "a refusal the case names");
    });
  }
});

describe("list_projects and read_project", () => {
  test("agree over MCP and REST, and REST answers as openapi.yaml describes", async () => {
    const spec = await loadSpec();
    const w = await world();
    const agent = await granted(w, w.ana, w.team, "editor");
    for (const [path, mcp] of [
      ["/api/v1/projects", await tool(agent, "list_projects", {})],
      [`/api/v1/projects?parent_id=${w.team}`, await tool(agent, "list_projects", { parent_id: w.team })],
      [`/api/v1/projects/${w.reports}`, await tool(agent, "read_project", { project_id: w.reports })]
    ] as const) {
      const response = await rest(agent, path);
      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json).toEqual(mcp);
      const found = spec.match("GET", new URL(path, APP).pathname);
      expect(found && spec.validate(found.operation.response, json)).toEqual([]);
    }
    expect((await tool(agent, "list_projects", {})).projects.map(fieldsOf)).toEqual([{ role: "editor", can_publish: true, review_required: false }]);
  });

  test("read the roles and reviews of a whole page of projects without a query or a bound value more per project", async () => {
    const ana = await person("ana@string.example", null);
    const root = (await tool(ana.key, "create_project", { name: "Root" })).id;
    await tool(ana.key, "update_project", { project_id: root, review: ["publish"] });
    const middle = (await tool(ana.key, "create_project", { name: "Middle", parent_id: root })).id;
    const reviewer = await keyOf(ana.id, "write", { review: ["org"] });

    // Only reads are counted: the key's last-used write is deferred, so it can land in a later request's count.
    const store = env.STORE;
    const listing = async () => {
      const tally = { reads: 0, bound: 0 };
      const count = (params: unknown[] = [], reads: boolean) => {
        if (reads) tally.reads++;
        tally.bound = Math.max(tally.bound, params.length);
      };
      env.STORE = counting(store, count);
      try {
        const { projects } = await tool(reviewer, "list_projects", { parent_id: middle, limit: 100 });
        return { ...tally, projects: projects.map(fieldsOf) as Fields[] };
      } finally {
        env.STORE = store;
      }
    };
    const LEAF = { role: "admin", can_publish: true, review_required: true };

    // Written directly: making 100 through create_project would pass the key's per-minute limit.
    const leaf = (index: number) =>
      store.run("INSERT INTO projects (id, organization_id, parent_id, name, created_by, created_at, updated_by, updated_at) VALUES (?, 'team', ?, ?, ?, ?, ?, ?)", [
        `prj_leaf${index}`,
        middle,
        `Leaf ${index}`,
        ana.id,
        NOW(),
        ana.id,
        NOW()
      ]);
    await leaf(0);
    await listing();
    const one = await listing();
    for (let index = 1; index < 100; index++) await leaf(index);
    const hundred = await listing();
    expect(one.projects).toEqual([LEAF]);
    expect(hundred.projects).toEqual(Array(100).fill(LEAF));
    expect({ reads: hundred.reads, bound: hundred.bound }).toEqual({ reads: one.reads, bound: one.bound });
    expect(hundred.bound).toBeLessThanOrEqual(100);
  });
});

describe("before migration 0023", () => {
  test("no project asks for review, and the listing still says who may publish", async () => {
    env = buildEnv({}, "0023_review_requests.sql");
    const ana = await person("ana@string.example", null);
    const bo = await person("bo@string.example", null);
    const team = (await tool(ana.key, "create_project", { name: "Team" })).id;
    const listed = (await tool(ana.key, "list_projects", {})).projects.map((project: Fields & { name: string }) => ({ name: project.name, ...fieldsOf(project) }));
    expect(listed).toEqual([
      { name: "General", role: "editor", can_publish: true, review_required: false },
      { name: "Team", role: "admin", can_publish: true, review_required: false }
    ]);
    expect(fieldsOf(await tool(bo.key, "read_project", { project_id: team }))).toEqual({ role: "viewer", can_publish: false, review_required: false });
    expect((await callTool(ana.key, "publish_artifact", { title: "Plan", html: "<p>x</p>", project_id: team })).structuredContent.pending_review).toBeUndefined();
  });
});

describe("before migration 0009", () => {
  test("every member is an editor of every project of their organization, as before roles", async () => {
    env = buildEnv({}, "0009_principals_grants.sql");
    const ana = await person("ana@string.example", null);
    const bo = await person("bo@string.example", null);
    const team = (await tool(ana.key, "create_project", { name: "Team" })).id;
    expect(fieldsOf(await tool(ana.key, "read_project", { project_id: team }))).toEqual({ role: "admin", can_publish: true, review_required: false });
    expect(fieldsOf(await tool(bo.key, "read_project", { project_id: team }))).toEqual({ role: "editor", can_publish: true, review_required: false });
    expect((await callTool(bo.key, "publish_artifact", { title: "Plan", html: "<p>x</p>", project_id: team })).isError).toBeUndefined();
  });
});
