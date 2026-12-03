// Seeds an organization on a running instance, and later checks that another instance, or the same one after a
// restore, holds it as it was: every artifact, version and file by its sha256, the folder one is filed in, and a
// grant. scripts/backup_smoke.sh runs it around each backup and restore and around an export and import.
//
//   SMOKE_KEY=sk_art_… bun scripts/transfer_check.ts seed --app http://app.artifacts.localhost:8787 --out snapshot.json
//   SMOKE_KEY=sk_art_… bun scripts/transfer_check.ts verify --app http://app.artifacts.localhost:8787 --snapshot snapshot.json
//
// The key is of an organization admin who may publish. verify needs one who owns what seed made: the same person,
// matched by email on another instance.
import { parseArgs } from "node:util";

const { positionals, values } = parseArgs({ allowPositionals: true, options: { app: { type: "string" }, out: { type: "string" }, snapshot: { type: "string" } } });
const [command] = positionals;
const app = values.app?.replace(/\/+$/, "");
const key = process.env.SMOKE_KEY;
function usage(): never {
  console.error("usage: SMOKE_KEY=… bun scripts/transfer_check.ts seed --app <app origin> --out <file> | verify --app <app origin> --snapshot <file>");
  process.exit(2);
}
if (!app || !key || (command !== "seed" && command !== "verify")) usage();

type Snapshot = {
  artifacts: { id: string; title: string; visibility: string; project: string | null; versions: { version: number; restored_from: number | null; files: Record<string, string> }[] }[];
  grants: { artifact_id: string; email: string; role: string }[];
};

function check(condition: unknown, step: string, detail = ""): asserts condition {
  if (!condition) {
    console.error(`FAIL ${step}${detail ? `: ${detail}` : ""}`);
    process.exit(1);
  }
}

async function tool(name: string, args: Record<string, unknown>): Promise<any> {
  const response = await fetch(`${app}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
  });
  const text = await response.text();
  let body: { result?: { isError?: boolean; structuredContent?: any; content: { text: string }[] }; error?: { message: string } };
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`${name}: ${response.status} ${text.slice(0, 300)}`);
  }
  if (!body.result || body.result.isError) throw new Error(`${name}: ${body.result?.content[0]?.text ?? body.error?.message ?? response.status}`);
  return body.result.structuredContent;
}

async function digest(file: { encoding: string; content: string | null }): Promise<string> {
  const content = file.content;
  check(content !== null, "read_artifact returns the file inline");
  const bytes = file.encoding === "base64" ? Uint8Array.from(atob(content), (char) => char.charCodeAt(0)) : new TextEncoder().encode(content);
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Every artifact the key can see, as the snapshot records it. */
async function read(ids: string[]): Promise<Snapshot["artifacts"]> {
  const artifacts: Snapshot["artifacts"] = [];
  for (const id of ids) {
    const current = await tool("read_artifact", { artifact_id: id });
    const versions = ((await tool("list_versions", { artifact_id: id })).versions as { version: number; restored_from: number | null }[]).reverse();
    const read: Snapshot["artifacts"][number]["versions"] = [];
    for (const version of versions) {
      const files: Record<string, string> = {};
      const first = await tool("read_artifact", { artifact_id: id, version: version.version });
      const paths = (first.files as { path: string }[]).map((file) => file.path).sort();
      for (const path of paths) files[path] = await digest((await tool("read_artifact", { artifact_id: id, version: version.version, path })).file);
      read.push({ version: version.version, restored_from: version.restored_from, files });
    }
    artifacts.push({ id, title: current.title, visibility: current.visibility, project: current.project?.path ?? null, versions: read });
  }
  return artifacts;
}

if (command === "seed") {
  const draft = (await tool("publish_artifact", { title: "Draft", html: "<p>one</p>" })).id;
  await tool("publish_artifact", { artifact_id: draft, html: "<p>two</p>", message: "second" });
  await tool("restore_version", { artifact_id: draft, version: 1 });
  const site = (
    await tool("publish_artifact", {
      title: "Site",
      visibility: "org",
      files: [
        { path: "index.html", content: "<script src='js/app.js'></script><img src='logo.png'>" },
        { path: "js/app.js", content: "console.log('app')" },
        { path: "logo.png", content: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", encoding: "base64" }
      ]
    })
  ).id;
  const open = (await tool("publish_artifact", { title: "Open", html: "<h1>open</h1>", visibility: "public" })).id;
  const plans = (await tool("create_project", { name: "Plans" })).id;
  const launch = (await tool("create_project", { name: "Launch", parent_id: plans })).id;
  const filed = (await tool("publish_artifact", { title: "Launch plan", html: "<p>launch</p>", project_id: launch })).id;
  await tool("share_resource", { resource_type: "artifact", resource_id: draft, principal: { email: "viewer@example.com" }, role: "viewer" });
  const snapshot: Snapshot = { artifacts: await read([draft, site, open, filed]), grants: [{ artifact_id: draft, email: "viewer@example.com", role: "viewer" }] };
  await Bun.write(values.out ?? usage(), JSON.stringify(snapshot, null, 2));
  console.log(`ok   seeded ${snapshot.artifacts.length} artifacts, ${snapshot.artifacts.reduce((sum, artifact) => sum + artifact.versions.length, 0)} versions`);
} else {
  const snapshot = (await Bun.file(values.snapshot ?? usage()).json()) as Snapshot;
  const listed = new Set(((await tool("list_artifacts", { scope: "all", limit: 100 })).artifacts as { id: string }[]).map((artifact) => artifact.id));
  for (const artifact of snapshot.artifacts) check(listed.has(artifact.id), `${artifact.title} is listed with its id`, artifact.id);
  const found = await read(snapshot.artifacts.map((artifact) => artifact.id));
  for (const [index, artifact] of snapshot.artifacts.entries()) {
    check(JSON.stringify(found[index]) === JSON.stringify(artifact), `${artifact.title}: every version and file as it was`, JSON.stringify(found[index]));
  }
  for (const grant of snapshot.grants) {
    const grants = (await tool("list_grants", { resource_type: "artifact", resource_id: grant.artifact_id })).grants as { role: string; principal: { email: string } }[];
    check(grants.some((held) => held.principal.email === grant.email && held.role === grant.role), `${grant.email} is still ${grant.role} on ${grant.artifact_id}`);
  }
  console.log(`ok   ${snapshot.artifacts.length} artifacts read back with every version and file, and their grants`);
}
