import type { Visibility } from "./artifacts";
import { forbidden, notEnabled } from "./errors";
import type { KeyScope } from "./identity";
import type { Store } from "./store/store";

/**
 * What an API key narrows its holder to, stored as JSON in api_keys.restrictions (migration 0010). A null
 * field sets no limit. scope = 'read' is the stored form of read_only, so a key made before 0010, or with
 * no restrictions, is read-only exactly when its scope says so.
 */
export type KeyRestrictions = {
  /** The tools it may call besides whoami, which every key may call. */
  tools: string[] | null;
  /** It calls no tool that changes anything. */
  read_only: boolean;
  /** The most visible a page it publishes, changes or brings back from the trash may be. */
  max_visibility: Visibility | null;
  /** A personal key's ceiling: these projects and everything inside them. */
  projects: string[] | null;
  /** A personal key's ceiling: these artifacts and nothing else, such as a job that only writes one page's data files; absent for no such limit. */
  artifacts?: string[];
  /** The changes it makes that wait for a person to approve them first (migration 0023). */
  review: ReviewKind[] | null;
};

/** What a key or a folder can ask a person to approve before it happens: see reviews.ts. */
export const REVIEW_KINDS = ["public", "org", "outside", "publish"] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

/** A new key's restrictions besides read_only, which its scope decides; review and artifacts only for a key that asks for them. */
export type KeyLimits = Omit<KeyRestrictions, "read_only" | "review" | "artifacts"> & { review?: ReviewKind[] | null; artifacts?: string[] | null };

/** Visibilities from least to most visible. */
export const OPENNESS: Record<Visibility, number> = { private: 0, org: 1, public: 2 };

export function restrictionsEnabled(store: Store): Promise<boolean> {
  return store.hasColumn("api_keys", "restrictions");
}

export async function assertRestrictionsEnabled(store: Store): Promise<void> {
  if (!(await restrictionsEnabled(store))) {
    throw notEnabled("Key restrictions are not enabled yet: this server's database is waiting for migration 0010_key_restrictions.sql");
  }
}

const unreadable = () => forbidden("This API key's restrictions cannot be read; ask its owner for a new key");

function names(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || !value.every((name) => typeof name === "string")) throw unreadable();
  return value;
}

const FIELDS = new Set(["tools", "read_only", "max_visibility", "projects", "artifacts", "review"]);

/**
 * A key's restrictions from its row. A stored value of another shape, or with a field this code does not
 * know, which newer code may have written, makes the key unusable, never less restricted.
 */
export function keyRestrictions(scope: KeyScope, stored: string | null | undefined): KeyRestrictions {
  let fields: unknown;
  try {
    fields = JSON.parse(stored ?? "{}");
  } catch {
    throw unreadable();
  }
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) throw unreadable();
  if (Object.keys(fields).some((field) => !FIELDS.has(field))) throw unreadable();
  const { tools, read_only, max_visibility, projects, artifacts, review } = fields as Record<string, unknown>;
  if (read_only !== undefined && typeof read_only !== "boolean") throw unreadable();
  if (max_visibility !== undefined && max_visibility !== null && !(typeof max_visibility === "string" && Object.hasOwn(OPENNESS, max_visibility))) throw unreadable();
  const kinds = names(review);
  if (kinds?.some((kind) => !(REVIEW_KINDS as readonly string[]).includes(kind))) throw unreadable();
  const reached = names(artifacts);
  return {
    tools: names(tools),
    read_only: scope === "read" || read_only === true,
    max_visibility: (max_visibility ?? null) as Visibility | null,
    projects: names(projects),
    ...(reached ? { artifacts: reached } : {}),
    review: kinds?.length ? (kinds as ReviewKind[]) : null
  };
}

/** What api_keys.restrictions stores for a key of `scope`, which also decides read_only, limited to `limits`. */
export function storedRestrictions(scope: KeyScope, limits: KeyLimits): string {
  // WHY: a key that asks for no review, or no artifacts, stores no such field, which code from before them still reads;
  // code from before artifacts refuses a key that has the field, rather than letting it reach more.
  const restrictions: Omit<KeyRestrictions, "review" | "artifacts"> & { review?: ReviewKind[]; artifacts?: string[] } = {
    tools: limits.tools,
    read_only: scope === "read",
    max_visibility: limits.max_visibility,
    projects: limits.projects,
    ...(limits.artifacts ? { artifacts: limits.artifacts } : {}),
    ...(limits.review?.length ? { review: limits.review } : {})
  };
  return JSON.stringify(restrictions);
}
