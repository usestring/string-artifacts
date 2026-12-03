import { transform } from "sucrase";

import type { UploadFile } from "./artifacts";
import { getBase64Decoded } from "./crypto_helpers";
import { badRequest } from "./errors";

const COMPONENT = /\.(jsx|tsx)$/;
const CDN = "https://cdn.jsdelivr.net/npm";
const REACT = "18.3.1";
const TAILWIND = "4.3.4";

/**
 * What a component may import: React, and the libraries Claude's artifacts are written against, each an exact
 * version's jsDelivr +esm build, which jsDelivr serves as immutable. A `defaultOnly` build is CommonJS whose module
 * has a default export alone, so the compiled component takes its namespace and names from that default.
 */
const MODULES: Record<string, { url: string; defaultOnly?: true }> = {
  react: { url: `${CDN}/react@${REACT}/+esm` },
  "react/jsx-runtime": { url: `${CDN}/react@${REACT}/jsx-runtime/+esm` },
  "react-dom": { url: `${CDN}/react-dom@${REACT}/+esm` },
  "react-dom/client": { url: `${CDN}/react-dom@${REACT}/client/+esm` },
  // WHY: the lucide-react and three versions Claude's artifact runtime documents, so the icons and APIs its code uses exist.
  "lucide-react": { url: `${CDN}/lucide-react@0.263.1/+esm` },
  three: { url: `${CDN}/three@0.128.0/+esm` },
  recharts: { url: `${CDN}/recharts@2.13.3/+esm` },
  // WHY: lodash's own build has a default export alone; lodash-es also exports each function by name.
  lodash: { url: `${CDN}/lodash-es@4.18.1/+esm` },
  d3: { url: `${CDN}/d3@7.9.0/+esm` },
  mathjs: { url: `${CDN}/mathjs@15.2.0/+esm` },
  papaparse: { url: `${CDN}/papaparse@5.7.0/+esm`, defaultOnly: true },
  xlsx: { url: `${CDN}/xlsx@0.18.5/+esm` },
  "chart.js": { url: `${CDN}/chart.js@4.6.1/+esm` },
  "chart.js/auto": { url: `${CDN}/chart.js@4.6.1/auto/+esm` },
  plotly: { url: `${CDN}/plotly.js-dist-min@3.7.0/+esm`, defaultOnly: true },
  tone: { url: `${CDN}/tone@15.1.22/+esm` },
  // WHY: mammoth's main entry needs Node; its browser bundle has the same API.
  mammoth: { url: `${CDN}/mammoth@1.13.0/mammoth.browser.min.js/+esm` }
};

/** The React builds lucide-react's and recharts' CDN builds import, pointed at the page's: two copies of React cannot share hooks. */
const REMAPS = {
  [`${CDN}/react@18.2.0/`]: `${CDN}/react@${REACT}/`,
  [`${CDN}/react-dom@18.2.0/`]: `${CDN}/react-dom@${REACT}/`
};

const IMPORT_MAP = JSON.stringify({ imports: { ...Object.fromEntries(Object.entries(MODULES).map(([name, module]) => [name, module.url])), ...REMAPS } });

/** Import and re-export statements, which start a line or follow a semicolon, and dynamic import(). */
const IMPORTED = /(?:(?:^|;)\s*(?:import|export)\b[^;"'`]*?\bfrom\s*|(?:^|;)\s*import\s*|\bimport\s*\(\s*)(["'])([^"'\n]+)\1/gm;
/** A static import with what it binds, its quote and its specifier. */
const IMPORT_STATEMENT = /(^|;)(\s*)import\s+([^;"'`]+?)\s+from\s*(["'])([^"'\n]+)\4/gm;
/** What an import binds: a default name, then a namespace or a list of names. */
const BINDINGS = /^(?:([\w$]+)\s*(?:,\s*)?)?(?:\*\s*as\s+([\w$]+)|\{([^}]*)\})?$/;
const DEFAULT_EXPORT = /\bexport\s+default\b|\bexport\s*\{[^}]*\bas\s+default\b/;

/**
 * A publish of one React component and no `entry` page becomes a page: the .jsx or .tsx file is compiled to
 * JavaScript beside an `entry` that loads React from jsDelivr and mounts the file's default export. Anything else
 * is returned as it came.
 */
export function buildComponent(files: UploadFile[], entry: string): UploadFile[] {
  if (files.some((file) => file.path === entry)) return files;
  const components = files.filter((file) => COMPONENT.test(file.path));
  if (components.length !== 1) return files;
  const source = components[0]!;
  const script = source.path.replace(COMPONENT, ".js");
  if (files.some((file) => file.path === script)) throw badRequest(`"${source.path}" compiles to ${script}, which the publish already has`);
  const code = compile(source.path, textOf(source));
  const name = script.split("/").pop()!;
  return [
    ...files.filter((file) => file !== source),
    { path: script, content: code },
    { path: entry, content: pageFor(script, name.replace(/\.js$/, "")) }
  ];
}

function textOf(file: UploadFile): string {
  if ("bytes" in file) return new TextDecoder().decode(file.bytes);
  if (file.encoding !== "base64") return file.content;
  const bytes = getBase64Decoded(file.content);
  if (!bytes) throw badRequest(`"${file.path}" is not valid base64`);
  return new TextDecoder().decode(bytes);
}

function compile(path: string, source: string): string {
  let code: string;
  try {
    code = transform(source, {
      transforms: path.endsWith(".tsx") ? ["jsx", "typescript"] : ["jsx"],
      jsxRuntime: "automatic",
      production: true,
      disableESTransforms: true,
      filePath: path
    }).code;
  } catch (error) {
    throw badRequest(`"${path}" does not compile: ${error instanceof Error ? error.message : String(error)}`);
  }
  const refused = [...new Set([...code.matchAll(IMPORTED)].map((match) => match[2]!))].filter((specifier) => !(specifier in MODULES));
  if (refused.length > 0) {
    throw badRequest(
      `"${path}" imports ${refused.join(", ")}; a component may import only ${Object.keys(MODULES).join(", ")}. Inline the rest, or publish a built page with files`
    );
  }
  if (!DEFAULT_EXPORT.test(code)) throw badRequest(`"${path}" has no default export; export the component to show as default`);
  return fromDefaults(code);
}

/** Imports from a default-only build, read as a bundler reads CommonJS: the namespace is the default, and each name a property of it. */
function fromDefaults(code: string): string {
  return code.replace(IMPORT_STATEMENT, (statement, before: string, space: string, clause: string, quote: string, specifier: string) => {
    const bound = MODULES[specifier]?.defaultOnly ? clause.trim().match(BINDINGS) : null;
    if (!bound) return statement;
    const [, name, namespace, named] = bound;
    const local = name ?? namespace ?? `__${specifier.replace(/\W/g, "_")}`;
    const bindings = name && namespace ? [`const ${namespace} = ${name}`] : [];
    for (const item of (named ?? "").split(",").map((entry) => entry.trim()).filter(Boolean)) {
      const [imported, alias = imported] = item.split(/\s+as\s+/);
      bindings.push(imported === "default" ? `const ${alias} = ${local}` : `const { ${imported}: ${alias} } = ${local}`);
    }
    return `${before}${space}import ${local} from ${quote}${specifier}${quote}${bindings.map((binding) => `; ${binding}`).join("")}`;
  });
}

function pageFor(script: string, title: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title.replace(/[<&]/g, "")}</title>
<script type="importmap">${IMPORT_MAP}</script>
<script src="${CDN}/@tailwindcss/browser@${TAILWIND}"></script>
</head>
<body>
<div id="root"></div>
<script type="module">
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import Component from "./${script}";
createRoot(document.getElementById("root")).render(createElement(Component));
</script>
</body>
</html>
`;
}
