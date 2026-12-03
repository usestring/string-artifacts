import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");

/**
 * Each browser script, built from src/browser into one file with no imports, by where it is written: the public/ path it
 * is served from, or a module whose default export is the script, for a page that carries it inline.
 */
export const BROWSER_SCRIPTS = {
  "public/ui/viewer.js": "src/browser/viewer.ts",
  "public/ui/theme.js": "src/browser/theme.ts",
  "public/__annotate.js": "src/browser/annotate.ts",
  "public/ui/edit.js": "src/browser/edit_page.ts",
  "public/__edit.js": "src/browser/edit_frame.ts",
  "public/__state.js": "src/browser/state.ts",
  "public/__links.js": "src/browser/frame_links.ts",
  "src/mcp_viewer_script.ts": "src/browser/mcp_viewer.ts",
  "src/storage_script.ts": "src/browser/storage.ts"
} as const;

// WHY: the content host inlines this one into every HTML page it serves, so each byte is paid on every page load.
const MINIFIED = new Set<string>(["src/storage_script.ts"]);

export async function buildBrowserScripts(): Promise<Map<string, string>> {
  const built = new Map<string, string>();
  for (const [output, entry] of Object.entries(BROWSER_SCRIPTS)) {
    const result = await Bun.build({ entrypoints: [join(ROOT, entry)], root: ROOT, target: "browser", format: "iife", minify: MINIFIED.has(output) });
    if (!result.success) throw new AggregateError(result.logs, `could not build ${entry}`);
    const script = await result.outputs[0].text();
    const banner = `// Built from ${entry} by \`bun run build:browser\`; edit that file, not this one.\n`;
    if (!output.endsWith(".ts")) {
      built.set(output, `${banner}${script}`);
      continue;
    }
    if (/<\/script|<!--/i.test(script)) throw new Error(`${entry} holds "</script" or "<!--", which would break the <script> element it is inlined into`);
    built.set(output, `${banner}export default ${JSON.stringify(script)};\n`);
  }
  return built;
}

if (import.meta.main) {
  for (const [output, text] of await buildBrowserScripts()) await Bun.write(join(ROOT, output), text);
}
