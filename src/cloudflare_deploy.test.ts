import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { customDomains, readWranglerConfig } from "../scripts/cloudflare_deploy";

const PACKAGE = join(import.meta.dir, "..");
const SCRIPT = join(PACKAGE, "scripts/cloudflare_deploy.ts");
const APP = "https://artifacts.example.com";
const CONTENT = "https://artifacts-content.example.com";

let scratch: string | undefined;
afterEach(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

/** Runs the deploy over a wrangler.jsonc holding `vars`, with a wrangler that records its arguments and exits `status`. */
function deploy(vars: Record<string, string>, status = 0) {
  scratch = mkdtempSync(join(tmpdir(), "deploy-"));
  writeFileSync(join(scratch, "wrangler.jsonc"), `// vars only\n${JSON.stringify({ name: "string-artifacts", vars })}`);
  mkdirSync(join(scratch, "bin"));
  const calls = join(scratch, "calls");
  writeFileSync(join(scratch, "bin/wrangler"), `#!/bin/sh\necho "$*" >> "${calls}"\nexit ${status}\n`);
  chmodSync(join(scratch, "bin/wrangler"), 0o755);
  const run = Bun.spawnSync([process.execPath, SCRIPT], { cwd: scratch, env: { ...process.env, PATH: `${join(scratch, "bin")}:${process.env.PATH}` } });
  return { status: run.exitCode, stderr: run.stderr.toString(), calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
}

test("applies the migrations by binding, then deploys with both hostnames as custom domains", () => {
  const result = deploy({ APP_ORIGIN: APP, CONTENT_ORIGIN: CONTENT });
  expect(result.status).toBe(0);
  expect(result.calls).toEqual(["d1 migrations apply DB --remote", "deploy --domain artifacts.example.com --domain artifacts-content.example.com"]);
});

test("refuses fewer than two hostnames, naming the fix, before it migrates anything", () => {
  const result = deploy({ APP_ORIGIN: APP, CONTENT_ORIGIN: "" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("CONTENT_ORIGIN is not set");
  expect(result.calls).toEqual([]);
});

test("names what to set for each origin a custom domain cannot be", () => {
  const refusals: [Record<string, string>, string][] = [
    [{ APP_ORIGIN: "", CONTENT_ORIGIN: "" }, "APP_ORIGIN is not set"],
    [{ APP_ORIGIN: APP, CONTENT_ORIGIN: "" }, "CONTENT_ORIGIN is not set"],
    [{ APP_ORIGIN: APP, CONTENT_ORIGIN: APP }, "are one host"],
    [{ APP_ORIGIN: "artifacts.example.com", CONTENT_ORIGIN: CONTENT }, "APP_ORIGIN must be an origin"],
    [{ APP_ORIGIN: APP, CONTENT_ORIGIN: "http://artifacts-content.example.com" }, "CONTENT_ORIGIN must be https"],
    [{ APP_ORIGIN: "https://artifacts.example.com:8443", CONTENT_ORIGIN: CONTENT }, "APP_ORIGIN must be https with no port"]
  ];
  for (const [vars, message] of refusals) {
    expect(() => customDomains(vars)).toThrow(message);
    expect(() => customDomains(vars)).toThrow("Set both in wrangler.jsonc's vars");
  }
});

test("deploys nothing when a migration fails", () => {
  const result = deploy({ APP_ORIGIN: APP, CONTENT_ORIGIN: CONTENT }, 1);
  expect(result.status).toBe(1);
  expect(result.calls).toEqual(["d1 migrations apply DB --remote"]);
});

/** What the Deploy to Cloudflare button reads at the package root, which is the public repository's. */
const read = (path: string) => readFileSync(join(PACKAGE, path), "utf8");
const wrangler = await readWranglerConfig(join(PACKAGE, "wrangler.jsonc"));
const secrets = read(".dev.vars.example")
  .split("\n")
  .filter((line) => line && !line.startsWith("#"))
  .map((line) => line.split("="));
const pkg = JSON.parse(read("package.json"));

test("the template serves only the two hostnames its deploy adds, over a database and a bucket bound by name", () => {
  expect(wrangler.routes).toBeUndefined();
  expect(wrangler.workers_dev).toBe(false);
  expect(wrangler.d1_databases).toEqual([{ binding: "DB", database_name: "string-artifacts", migrations_dir: "migrations" }]);
  expect(wrangler.r2_buckets).toEqual([{ binding: "BLOBS", bucket_name: "string-artifacts" }]);
  expect(wrangler.vars).toMatchObject({ APP_ORIGIN: "", CONTENT_ORIGIN: "" });
  expect(pkg.scripts.deploy).toBe("bun scripts/cloudflare_deploy.ts");
});

test("the button asks for each secret with no default, and describes every setting it asks for", () => {
  // Password sign-in, the default, needs no OAuth client, so the button asks for none.
  expect(secrets).toEqual([["SIGNING_KEY", ""]]);
  const asked = [...Object.keys(wrangler.vars), ...secrets.map(([name]) => name), "DB", "BLOBS", "BROWSER"];
  expect(secrets.filter(([name]) => name in wrangler.vars)).toEqual([]);
  expect(Object.keys(pkg.cloudflare.bindings).sort()).toEqual(asked.sort());
  for (const { description } of Object.values<{ description: string }>(pkg.cloudflare.bindings)) {
    // WHY: the dashboard shows these, where a link relative to the repository leads nowhere.
    expect(description).not.toMatch(/\]\((?!https:)/);
  }
});
