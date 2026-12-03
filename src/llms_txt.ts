import { MAX_DOCUMENT_BYTES } from "./browser/messages";
import type { Config } from "./config";
import { formatBytes } from "./html";
import { mcpResource, oauthEnabled } from "./oauth/tokens";
import { UNCLAIMED_HOURS, UNCLAIMED_PATH } from "./unclaimed";

/**
 * What an agent new to this instance reads first, in the llms.txt format: what the service is, how to connect and
 * what it allows. Every address and number comes from this instance's own settings.
 */
export async function llmsTxt(config: Config): Promise<Response> {
  const app = config.appOrigin;
  const { keyless } = config;
  const oauth = (await oauthEnabled(config)) ? " or, from a client that connects with OAuth, no key at all" : "";
  const text = [
    "# String Artifacts",
    "",
    "> People and agents publish HTML pages here, each with its own link and a version for each publish. A page starts private; its owner shares it with people, a team or anyone with the link.",
    "",
    "## Connect",
    "",
    `- MCP: ${mcpResource(config)}, streamable HTTP, with the header \`Authorization: Bearer <key>\`${oauth}.`,
    `- REST: ${app}/api/v1, with the same header.`,
    `- Keys: a person makes one for an agent at ${app}/agents.`,
    ...(keyless.enabled
      ? [`- With no key: POST ${app}${UNCLAIMED_PATH} publishes a page that is nobody's until a signed-in person claims it, removed ${UNCLAIMED_HOURS} hours later unless one does.`]
      : []),
    "",
    "## Limits",
    "",
    `- A version holds at most ${config.limits.files} files and ${formatBytes(config.limits.bytes)}.`,
    ...(keyless.enabled ? [`- A page published with no key holds at most ${keyless.files} files and ${formatBytes(keyless.bytes)}.`] : []),
    `- A page's shared saved data holds at most ${config.state.documents} documents and ${formatBytes(config.state.bytes)}, and one document ${formatBytes(MAX_DOCUMENT_BYTES)}.`,
    `- A deleted page waits in its owner's trash for ${config.trashDays} days.`,
    "",
    "## Docs",
    "",
    `- [Connect an MCP client](${app}/mcp): each client's setup, opened in a browser`,
    `- [About](${app}/about): how pages, sharing and keys work here`,
    ""
  ].join("\n");
  return new Response(text, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" } });
}
