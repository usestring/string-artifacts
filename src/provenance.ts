import { badRequest } from "./errors";
import { MAX_URL } from "./network";

/** How a request reached the service. The server records it; a caller never supplies it. */
export type Surface = "browser" | "rest" | "mcp";

/** What a publisher declared about how a version was made, and what an import recorded. Informational: it never decides access. */
export type Provenance = {
  agent?: string;
  channel?: string;
  conversation_url?: string;
  session_id?: string;
  model?: string;
  source_url?: string;
  /** Recorded by the service when it imports a page, never declared: the address it fetched after redirects, and when. */
  fetched_url?: string;
  fetched_at?: string;
};

type Recorded = "fetched_url" | "fetched_at";
type Field = Exclude<keyof Provenance, Recorded>;
type Rule = { max: number; shape?: "slug" | "https" | "time" };

const RULES: Record<Field, Rule> = {
  agent: { max: 40, shape: "slug" },
  channel: { max: 40, shape: "slug" },
  conversation_url: { max: 500, shape: "https" },
  session_id: { max: 200 },
  model: { max: 100 },
  source_url: { max: 500, shape: "https" }
};
/** What an import records beside what its caller declared, which only an organization import brings back as it was. */
const RECORDED: Record<Recorded, Rule> = {
  fetched_url: { max: MAX_URL, shape: "https" },
  fetched_at: { max: 30, shape: "time" }
};
const MAX_BYTES = 2048;
const SLUG = /^[a-z0-9-]+$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
export const CONTROL = /[\u0000-\u001f\u007f]/;

function isHTTPS(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * The publish argument `provenance`: absent, or an object of the known fields, each checked. Anything else is a 400.
 * `recorded` also takes what an import recorded, for an organization import bringing back a version as it was.
 */
export function parseProvenance(value: unknown, recorded = false): Provenance | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw badRequest("provenance must be an object");
  const provenance: Provenance = {};
  for (const [key, field] of Object.entries(value)) {
    const rule = Object.hasOwn(RULES, key) ? RULES[key as Field] : recorded && Object.hasOwn(RECORDED, key) ? RECORDED[key as Recorded] : null;
    if (!rule) throw badRequest(`provenance.${key} is not a field; use ${Object.keys(RULES).join(", ")}`);
    if (typeof field !== "string" || field === "" || field.length > rule.max || CONTROL.test(field)) {
      throw badRequest(`provenance.${key} must be text of 1 to ${rule.max} characters`);
    }
    if (rule.shape === "slug" && !SLUG.test(field)) throw badRequest(`provenance.${key} may hold only lowercase letters, digits and dashes`);
    if (rule.shape === "https" && !isHTTPS(field)) throw badRequest(`provenance.${key} must be an https URL`);
    if (rule.shape === "time" && !TIME.test(field)) throw badRequest(`provenance.${key} must be a UTC time such as 2026-12-03T10:57:00Z`);
    provenance[key as keyof Provenance] = field;
  }
  // WHY: the 2 KB bounds what a publisher declares; an import's record holds a URL of up to MAX_URL characters of its own.
  const declared = Object.fromEntries(Object.entries(provenance).filter(([key]) => Object.hasOwn(RULES, key)));
  if (new TextEncoder().encode(JSON.stringify(declared)).length > MAX_BYTES) {
    throw badRequest(`provenance is over ${MAX_BYTES} bytes`);
  }
  return provenance;
}

/** A stored declaration, or null for a version from before provenance was recorded or one that declared none. */
export function readStoredProvenance(stored: string | null | undefined): Provenance | null {
  if (!stored) return null;
  try {
    return JSON.parse(stored) as Provenance;
  } catch {
    return null;
  }
}

const BUILT_IN_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  "claude-import": "Imported from Claude",
  codex: "Codex",
  "gate-inbox": "Gate Inbox"
};

/** Who made a version, safe for anyone who can see it: the agent and its label, "claude-code" as "Claude Code". */
export type MadeBy = { agent: string; label: string };

/** Any agent without a built-in label goes by its own name. */
export function madeBy(provenance: Provenance | null): MadeBy | null {
  const agent = provenance?.agent;
  if (!agent) return null;
  const label = Object.hasOwn(BUILT_IN_LABELS, agent) ? BUILT_IN_LABELS[agent] : agent.startsWith("gate-inbox-") ? "Gate Inbox" : agent;
  return { agent, label };
}

export const SURFACE_LABELS: Record<Surface, string> = { browser: "in the browser", rest: "through the REST API", mcp: "through MCP" };

/** The line everyone who can see a version gets: "Made by Claude Code through MCP". */
export function madeLine(version: { surface: Surface | null; made_by: MadeBy | null }): string {
  const how = version.surface ? SURFACE_LABELS[version.surface] : "";
  if (!version.made_by) return how ? `Published ${how}` : "";
  // An import's label already says what happened.
  const who = version.made_by.agent === "claude-import" ? version.made_by.label : `Made by ${version.made_by.label}`;
  return how ? `${who} ${how}` : who;
}
