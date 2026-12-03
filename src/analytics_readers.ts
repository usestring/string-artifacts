import type { ResourceType } from "./access";
import { authorizeArtifact } from "./artifacts";
import type { Caller } from "./auth";
import type { Config } from "./config";
import { badRequest, notEnabled, notFound } from "./errors";
import { eventStatement } from "./events";
import { assertUser, displayName, type Principal } from "./identity";
import { authorizeProject } from "./projects";
import { findPrincipal, summarizePrincipal, type PrincipalRef, type PrincipalSummary } from "./sharing";
import { statement } from "./store/store";

export const ANALYTICS_READERS_NOT_ENABLED = "Sharing analytics is not enabled yet: this server's database is waiting for migration 0033_analytics_readers.sql";

export type AnalyticsResourceType = Exclude<ResourceType, "org">;

export type AnalyticsReader = { principal: PrincipalSummary; granted_by: string; created_at: string };

export type AnalyticsSharing = { resource_type: AnalyticsResourceType; resource_id: string; readers: AnalyticsReader[] };

export function analyticsReadersEnabled(config: Config): Promise<boolean> {
  return config.store.hasTable("analytics_readers");
}

type ReaderRow = {
  principal_id: string;
  principal_kind: Principal["kind"];
  principal_name: string;
  principal_email: string | null;
  granted_by_name: string | null;
  granted_by_email: string | null;
  granted_by: string;
  created_at: string;
};

/** Whom the owner let read a resource's analytics, first shared first, for a caller already authorized as its owner. */
export async function analyticsReaders(config: Config, type: AnalyticsResourceType, id: string): Promise<AnalyticsReader[]> {
  if (!(await analyticsReadersEnabled(config))) return [];
  const rows = await config.store.query<ReaderRow>(
    `SELECT r.principal_id, p.kind AS principal_kind, p.name AS principal_name, p.email AS principal_email,
       r.granted_by, b.name AS granted_by_name, b.email AS granted_by_email, r.created_at
     FROM analytics_readers r JOIN principals p ON p.id = r.principal_id LEFT JOIN principals b ON b.id = r.granted_by
     WHERE r.resource_type = ? AND r.resource_id = ? ORDER BY r.created_at, r.principal_id`,
    [type, id]
  );
  return rows.map((row) => ({
    principal: summarizePrincipal({ id: row.principal_id, kind: row.principal_kind, name: row.principal_name, email: row.principal_email }),
    granted_by: displayName(row.granted_by_name, row.granted_by_email, row.granted_by),
    created_at: row.created_at
  }));
}

async function authorizeOwner(config: Config, caller: Caller, type: AnalyticsResourceType, id: string): Promise<void> {
  if (type === "artifact") await authorizeArtifact(config, caller, "share_analytics", id);
  else await authorizeProject(config, caller, "share_analytics", id);
}

/** Whom the owner let read a resource's analytics, for its owner. */
export async function listAnalyticsSharing(config: Config, caller: Caller, type: AnalyticsResourceType, id: string): Promise<AnalyticsSharing> {
  if (!(await analyticsReadersEnabled(config))) throw notEnabled(ANALYTICS_READERS_NOT_ENABLED);
  await authorizeOwner(config, caller, type, id);
  return { resource_type: type, resource_id: id, readers: await analyticsReaders(config, type, id) };
}

export type ShareAnalyticsInput = { resourceType: AnalyticsResourceType; resourceID: string; principal: PrincipalRef; allowed: boolean };

/**
 * Lets a person or an agent read a resource's analytics, or stops letting them; only its owner may. They still need
 * to see the resource to read them, and this gives them no role on it. A person named by an email who has never
 * signed in is made, as sharing does.
 */
export async function shareAnalytics(config: Config, caller: Caller, input: ShareAnalyticsInput): Promise<AnalyticsSharing> {
  if (!(await analyticsReadersEnabled(config))) throw notEnabled(ANALYTICS_READERS_NOT_ENABLED);
  await authorizeOwner(config, caller, input.resourceType, input.resourceID);
  const now = new Date().toISOString();
  const found = await findPrincipal(config, input.principal);
  const reader = found ?? (input.allowed && "email" in input.principal ? await assertUser(config.store, input.principal.email, "", now) : null);
  const result = { resource_type: input.resourceType, resource_id: input.resourceID };
  if (!reader) {
    if (input.allowed) throw notFound("principal");
    return { ...result, readers: await analyticsReaders(config, input.resourceType, input.resourceID) };
  }
  if (reader.id === caller.principal.id) throw badRequest("You already see the analytics of what you own");
  const artifactID = input.resourceType === "artifact" ? input.resourceID : null;
  const detail = { resource_type: input.resourceType, resource_id: input.resourceID, principal_id: reader.id };
  const write = input.allowed
    ? statement(
        "INSERT INTO analytics_readers (resource_type, resource_id, principal_id, granted_by, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (resource_type, resource_id, principal_id) DO NOTHING",
        [input.resourceType, input.resourceID, reader.id, caller.principal.id, now]
      )
    : statement("DELETE FROM analytics_readers WHERE resource_type = ? AND resource_id = ? AND principal_id = ?", [input.resourceType, input.resourceID, reader.id]);
  const [written] = await config.store.batch([write]);
  if (written.changes > 0) await config.store.batch([eventStatement(caller, input.allowed ? "analytics.share" : "analytics.unshare", artifactID, detail, now)]);
  return { ...result, readers: await analyticsReaders(config, input.resourceType, input.resourceID) };
}
