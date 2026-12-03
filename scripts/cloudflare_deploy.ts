// `bun run deploy`, which the Deploy to Cloudflare button's builds run too. It refuses a wrangler.jsonc that does not
// name two hostnames, then applies the migrations D1 lacks and deploys with both hostnames as custom domains.
//
//   bun run deploy
import ts from "typescript";

import { originsProblem } from "../src/config";

/** The Wrangler file at `path`, comments allowed as Wrangler allows them. */
export async function readWranglerConfig(path: string): Promise<Record<string, any>> {
  const { config, error } = ts.parseConfigFileTextToJson(path, await Bun.file(path).text());
  if (error) throw new Error(`${path}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`);
  return config;
}

/** The hosts APP_ORIGIN and CONTENT_ORIGIN name, to attach as custom domains, or an error saying what to set. */
export function customDomains(vars: Record<string, unknown>): string[] {
  const origins = { APP_ORIGIN: String(vars.APP_ORIGIN ?? ""), CONTENT_ORIGIN: String(vars.CONTENT_ORIGIN ?? "") };
  const problem =
    originsProblem(origins) ??
    Object.entries(origins)
      .map(([name, origin]) => new URL(origin).protocol !== "https:" || new URL(origin).port ? `${name} must be https with no port, as a custom domain is.` : null)
      .find(Boolean);
  if (problem) {
    throw new Error(`${problem}\nSet both in wrangler.jsonc's vars, as hostnames on a zone in this Cloudflare account, and deploy again: the deploy adds them as custom domains.`);
  }
  return Object.values(origins).map((origin) => new URL(origin).hostname);
}

function wrangler(...args: string[]): void {
  const { exitCode } = Bun.spawnSync(["wrangler", ...args], { stdio: ["inherit", "inherit", "inherit"] });
  if (exitCode !== 0) process.exit(exitCode ?? 1);
}

if (import.meta.main) {
  let domains: string[];
  try {
    domains = customDomains((await readWranglerConfig("wrangler.jsonc")).vars ?? {});
  } catch (refusal) {
    console.error((refusal as Error).message);
    process.exit(1);
  }
  wrangler("d1", "migrations", "apply", "DB", "--remote");
  wrangler("deploy", ...domains.flatMap((domain) => ["--domain", domain]));
}
