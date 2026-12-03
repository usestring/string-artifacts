import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { buildBrowserScripts } from "./build";

test("public/ holds the browser scripts as bun run build:browser makes them from src/browser", async () => {
  for (const [output, text] of await buildBrowserScripts()) {
    expect({ output, fresh: readFileSync(join(import.meta.dirname, "..", "..", output), "utf8") === text }).toEqual({ output, fresh: true });
  }
});
