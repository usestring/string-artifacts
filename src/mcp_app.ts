import type { Config } from "./config";
import { CDN_ORIGINS, FONT_ORIGINS, frameAncestors } from "./content";
import { escapeHTML } from "./html";
import VIEWER_SCRIPT from "./mcp_viewer_script";

/**
 * MCP Apps (modelcontextprotocol/ext-apps, stable 2026-01-26): one predeclared view, the viewer, which a host renders
 * in its own sandbox for read_artifact and publish_artifact. It frames the view link in the result's _meta, so the page
 * runs on the content origin under that origin's own policy, and it never holds a key.
 */
export const UI_EXTENSION = "io.modelcontextprotocol/ui";
export const VIEWER_URI = "ui://string-artifacts/viewer";
const MIME_TYPE = "text/html;profile=mcp-app";

/** What points a host at the viewer: ui.resourceUri, and the flat key that hosts read before it. */
export const VIEWER_TOOL_META = { ui: { resourceUri: VIEWER_URI }, "ui/resourceUri": VIEWER_URI };

/**
 * The viewer frames the content origin. Where it cannot, as in ChatGPT, it fetches the page and shows it in a srcdoc
 * frame instead, which keeps the viewer's policy, so that also reaches what a page may load and fetch.
 */
function viewerMeta(config: Config) {
  const content = [config.contentOrigin];
  return {
    ui: {
      csp: {
        frameDomains: content,
        connectDomains: [...content, ...CDN_ORIGINS],
        resourceDomains: [...content, ...CDN_ORIGINS, ...FONT_ORIGINS],
        baseUriDomains: content
      },
      prefersBorder: true
    }
  };
}

export function viewerResource(config: Config) {
  return {
    uri: VIEWER_URI,
    name: "viewer",
    title: "String Artifacts",
    description: "Shows the artifact read_artifact or publish_artifact returned.",
    mimeType: MIME_TYPE,
    _meta: viewerMeta(config)
  };
}

export function readViewer(config: Config) {
  return { contents: [{ uri: VIEWER_URI, mimeType: MIME_TYPE, text: viewerHTML(config), _meta: viewerMeta(config) }] };
}

const STYLE = `
:root { color-scheme: light dark; }
html, body { margin: 0; }
body { display: flex; flex-direction: column; font: var(--font-text-sm-size, 14px)/1.4 var(--font-sans, system-ui, sans-serif); color: var(--color-text-primary, CanvasText); background: var(--color-background-primary, Canvas); }
body.fill { height: 100vh; }
header { flex: none; display: flex; align-items: baseline; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--color-border-primary, rgb(128 128 128 / 0.3)); }
.title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: var(--font-weight-semibold, 600); }
.version { color: var(--color-text-secondary, GrayText); }
.open { margin-left: auto; white-space: nowrap; color: var(--color-text-info, LinkText); }
iframe { display: block; width: 100%; flex: 0 1 560px; min-height: 160px; border: 0; background: #fff; }
body.fill iframe { flex: 1 1 auto; }
.status { flex: none; margin: 12px; color: var(--color-text-secondary, GrayText); }`;

function viewerHTML(config: Config): string {
  const origins = `data-app-origin="${escapeHTML(config.appOrigin)}" data-content-origin="${escapeHTML(config.contentOrigin)}"`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>String Artifacts</title>
<style>${STYLE}
</style>
</head>
<body ${origins} data-frame-ancestors="${escapeHTML(frameAncestors(config).join(" "))}">
<header><span class="title"></span><span class="version"></span><a class="open" target="_blank" rel="noopener noreferrer" hidden>Open in String Artifacts</a></header>
<p class="status">Loading…</p>
<script>${VIEWER_SCRIPT}</script>
</body>
</html>`;
}
