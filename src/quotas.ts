import { recordsTrash } from "./artifacts";
import { eventStatement } from "./events";
import type { Caller } from "./auth";
import type { Config } from "./config";
import { badRequest, tooLarge } from "./errors";
import { formatBytes } from "./html";
import { oauthEnabled } from "./oauth/tokens";
import { reviewsEnabled } from "./reviews";
import { StoreRateLimiter } from "./rate_limit";
import { statement, type Statement } from "./store/store";

const DAY_MS = 86_400_000;

export type Usage = { artifacts: number; bytes: number };
export type OrganizationQuota = { bytes: number; artifacts: number };

/** Migration 0008 adds every table and column of reports, takedowns and quotas at once. */
export function abuseControlsMigrated(config: Config): Promise<boolean> {
  return config.store.hasTable("abuse_reports");
}

/** The longest an OAuth connection made by someone in `organizationID` may last, in days; null for no limit. Needs migration 0020. */
export async function connectionCap(config: Config, organizationID: string | null): Promise<number | null> {
  const row = organizationID
    ? await config.store.first<{ max_connection_days: number | null }>("SELECT max_connection_days FROM organization_settings WHERE organization_id = ?", [organizationID])
    : null;
  return row?.max_connection_days ?? config.maxConnectionDays;
}

export async function organizationQuota(config: Config, organizationID: string | null): Promise<OrganizationQuota> {
  const row = organizationID
    ? await config.store.first<{ quota_bytes: number | null; quota_artifacts: number | null }>(
        "SELECT quota_bytes, quota_artifacts FROM organization_settings WHERE organization_id = ?",
        [organizationID]
      )
    : null;
  return { bytes: row?.quota_bytes ?? config.quotas.bytes, artifacts: row?.quota_artifacts ?? config.quotas.artifacts };
}

// Each upload once: a restored version points at an earlier version's files rather than copying them.
const UPLOADS = "(SELECT artifact_id, blob_prefix, MAX(bytes) AS bytes FROM versions GROUP BY artifact_id, blob_prefix)";

/** Files stay in storage until the purge job removes them, so the trash counts until then. */
async function storedClause(config: Config): Promise<string> {
  return (await recordsTrash(config.store)) ? "a.purged_at IS NULL" : "a.deleted_at IS NULL";
}

/**
 * Counted from the rows on every call rather than kept as counters, so a purged artifact or one that
 * moved organization never leaves a count behind. With no organization the owner is the unit.
 */
export async function usageOf(config: Config, organizationID: string | null, ownerID: string): Promise<Usage> {
  const scope = organizationID ? "a.organization_id = ?" : "a.organization_id IS NULL AND a.owner_id = ?";
  const row = await config.store.first<Usage>(
    `SELECT COUNT(DISTINCT a.id) AS artifacts, COALESCE(SUM(u.bytes), 0) AS bytes
     FROM artifacts a JOIN ${UPLOADS} u ON u.artifact_id = a.id WHERE ${await storedClause(config)} AND ${scope}`,
    [organizationID ?? ownerID]
  );
  return { artifacts: row?.artifacts ?? 0, bytes: row?.bytes ?? 0 };
}

/** The bytes of the files changes waiting for review hold of their own, but `releasing`'s, which its approval publishes. */
async function heldBytes(config: Config, organizationID: string | null, ownerID: string, releasing: string | undefined): Promise<number> {
  if (!(await reviewsEnabled(config))) return 0;
  const scope = organizationID ? "organization_id = ?" : "organization_id IS NULL AND requested_by = ?";
  const row = await config.store.first<{ bytes: number }>(`SELECT COALESCE(SUM(bytes), 0) AS bytes FROM review_requests WHERE status = 'pending' AND ${scope} AND id <> ?`, [
    organizationID ?? ownerID,
    releasing ?? ""
  ]);
  return Number(row?.bytes ?? 0);
}

/**
 * Returns what spends the key's daily publishes, for the publish's own batch, so a publish that
 * fails after this check spends nothing. Each new artifact is a publish, so a project fork spends one
 * for every artifact it copies. The files of changes waiting for review count against storage too;
 * `releasing` is the request whose approval this publish is.
 */
export async function assertWithinQuotas(
  config: Config,
  caller: Caller,
  publish: { organizationID: string | null; bytes: number; newArtifacts: number; releasing?: string }
): Promise<Statement[]> {
  if (!(await abuseControlsMigrated(config))) return [];
  const [quota, stored, held] = await Promise.all([
    organizationQuota(config, publish.organizationID),
    usageOf(config, publish.organizationID, caller.principal.id),
    heldBytes(config, publish.organizationID, caller.principal.id, publish.releasing)
  ]);
  const usage = { ...stored, bytes: stored.bytes + held };
  const who = publish.organizationID ? "This team" : `${caller.principal.email ?? caller.principal.name}`;
  if (publish.newArtifacts > 0 && usage.artifacts + publish.newArtifacts > quota.artifacts) {
    const room =
      usage.artifacts >= quota.artifacts
        ? `has reached its quota of ${quota.artifacts} artifacts`
        : `has ${usage.artifacts} of its ${quota.artifacts} artifacts, so ${publish.newArtifacts} more do not fit`;
    throw tooLarge(`${who} ${room} (quota_artifacts); delete some now (not just to the trash) or ask an admin to raise it`);
  }
  if (usage.bytes + publish.bytes > quota.bytes) {
    throw tooLarge(
      `${who} has ${formatBytes(usage.bytes)} of its ${formatBytes(quota.bytes)} quota (quota_bytes), so ${formatBytes(publish.bytes)} more does not fit; delete some now (not just to the trash) or ask an admin to raise it`
    );
  }
  if (!caller.key) return [];
  const perDay = caller.key.quotaPublishesPerDay ?? config.quotas.publishesPerDay;
  const daily = new StoreRateLimiter(config.store, "publishes_per_day", perDay, DAY_MS);
  const publishes = Math.max(1, publish.newArtifacts);
  if (!(await daily.allows(caller.key.id, publishes))) {
    throw tooLarge(
      publishes === 1
        ? `This API key has used its quota of ${perDay} publishes a day (quota_publishes_per_day); try again later or ask an admin to raise it`
        : `This API key's quota of ${perDay} publishes a day (quota_publishes_per_day) has no room left today for the ${publishes} this makes; try again later or ask an admin to raise it`
    );
  }
  return [daily.take(caller.key.id, publishes)];
}

export type OrganizationUsage = Usage & { organization_id: string; quota_bytes: number | null; quota_artifacts: number | null; max_connection_days: number | null };

/**
 * Every organization with artifacts or an override, the largest first; once OAuth is on, every one with members
 * too, since its people connect apps whether or not it publishes. Migration 0020 comes after 0011's organizations.
 */
export async function listOrganizationUsage(config: Config): Promise<OrganizationUsage[]> {
  const [stored, caps] = await Promise.all([storedClause(config), oauthEnabled(config)]);
  return config.store.query<OrganizationUsage>(
    `SELECT u.organization_id, COALESCE(n.artifacts, 0) AS artifacts, COALESCE(n.bytes, 0) AS bytes, s.quota_bytes, s.quota_artifacts,
       ${caps ? "s.max_connection_days" : "NULL AS max_connection_days"}
     FROM (SELECT a.organization_id FROM artifacts a WHERE a.organization_id IS NOT NULL AND ${stored}
           UNION SELECT organization_id FROM organization_settings${caps ? " UNION SELECT id FROM organizations" : ""}) u
     LEFT JOIN (SELECT a.organization_id, COUNT(DISTINCT a.id) AS artifacts, SUM(u.bytes) AS bytes
                FROM artifacts a JOIN ${UPLOADS} u ON u.artifact_id = a.id WHERE ${stored} GROUP BY a.organization_id) n
       ON n.organization_id = u.organization_id
     LEFT JOIN organization_settings s ON s.organization_id = u.organization_id
     ORDER BY COALESCE(n.bytes, 0) DESC LIMIT 200`
  );
}

/** null clears an override back to the default; with every one cleared the row goes. maxConnectionDays needs migration 0020. */
export async function setOrganizationQuota(
  config: Config,
  caller: Caller,
  organizationID: string,
  quota: { bytes: number | null; artifacts: number | null; maxConnectionDays?: number | null }
): Promise<void> {
  const now = new Date().toISOString();
  const columns: Record<string, number | null> = {
    quota_bytes: quota.bytes,
    quota_artifacts: quota.artifacts,
    ...(quota.maxConnectionDays === undefined ? {} : { max_connection_days: quota.maxConnectionDays })
  };
  const names = Object.keys(columns);
  const write = Object.values(columns).every((value) => value === null)
    ? statement("DELETE FROM organization_settings WHERE organization_id = ?", [organizationID])
    : statement(
        `INSERT INTO organization_settings (organization_id, ${names.join(", ")}, updated_by, updated_at) VALUES (?, ${names.map(() => "?").join(", ")}, ?, ?)
         ON CONFLICT (organization_id) DO UPDATE SET ${names.map((name) => `${name} = excluded.${name}`).join(", ")},
           updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        [organizationID, ...Object.values(columns), caller.principal.id, now]
      );
  await config.store.batch([write, eventStatement(caller, "organization.quota", null, { organization_id: organizationID, ...columns }, now)]);
}

export async function setKeyQuota(config: Config, caller: Caller, keyID: string, perDay: number | null): Promise<void> {
  if (!(await config.store.first("SELECT id FROM api_keys WHERE id = ?", [keyID]))) throw badRequest("Pick a key from the list");
  const now = new Date().toISOString();
  await config.store.batch([
    statement("UPDATE api_keys SET quota_publishes_per_day = ? WHERE id = ?", [perDay, keyID]),
    eventStatement(caller, "key.quota", null, { key_id: keyID, quota_publishes_per_day: perDay }, now)
  ]);
}
