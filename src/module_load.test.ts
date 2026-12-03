import { expect, test } from "bun:test";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
// The browser scripts run in a page, and the preload only under bun test.
const SKIPPED = /^src\/browser\/|^src\/testing\/preload\.ts$/;
const AT_ONCE = 8;

/** Whatever `path` throws when it is the first module a fresh process loads; empty when it loads. */
async function loadAlone(path: string): Promise<string> {
  const child = Bun.spawn([process.execPath, "-e", `await import(${JSON.stringify(`./${path}`)})`], { cwd: ROOT, stdout: "ignore", stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return code === 0 ? "" : (stderr.match(/^\w*Error:.*$/m)?.[0] ?? stderr.trim());
}

// WHY: an import cycle that reads a binding at load time throws only for some load orders, and the suite and the
// Worker bundle each settle on one, so every module has to load first on its own.
test("every module loads on its own, first", async () => {
  const paths = [...new Bun.Glob("src/**/*.ts").scanSync(ROOT)].filter((path) => !path.endsWith(".test.ts") && !SKIPPED.test(path)).sort();
  expect(paths.length).toBeGreaterThan(50);
  const failures: string[] = [];
  for (let start = 0; start < paths.length; start += AT_ONCE) {
    const batch = paths.slice(start, start + AT_ONCE);
    const errors = await Promise.all(batch.map(loadAlone));
    for (const [index, path] of batch.entries()) if (errors[index]) failures.push(`${path}: ${errors[index]}`);
  }
  expect(failures).toEqual([]);
}, 120_000);
