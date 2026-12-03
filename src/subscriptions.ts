import type { Caller } from "./auth";
import type { Config } from "./config";
import { notEnabled } from "./errors";
import { writeMark, type MarkedType } from "./marks";
import { subtreeIDs } from "./projects";
import { statement, type Statement, type Value } from "./store/store";

export const SUBSCRIPTIONS_NOT_ENABLED = "Subscriptions are not enabled yet: this server's database is waiting for migration 0015_subscriptions.sql";

export function subscriptionsEnabled(config: Config): Promise<boolean> {
  return config.store.hasTable("subscriptions");
}

export async function assertSubscriptionsEnabled(config: Config): Promise<void> {
  if (!(await subscriptionsEnabled(config))) throw notEnabled(SUBSCRIPTIONS_NOT_ENABLED);
}

export type SubscriptionState = { resource_type: MarkedType; resource_id: string; subscribed: boolean };

/** Subscribes or unsubscribes the caller, who was authorized for it. */
export async function writeSubscription(config: Config, caller: Caller, type: MarkedType, id: string, subscribed: boolean): Promise<SubscriptionState> {
  await writeMark(config, caller, { table: "subscriptions", on: "subscribe", off: "unsubscribe" }, type, id, subscribed);
  return { resource_type: type, resource_id: id, subscribed };
}

/**
 * The write that subscribes whoever publishes a new artifact to it, unless its organization's auto_subscribe
 * setting is false; none before migration 0015. SQLite reads a JSON false as 0, Postgres as the text false.
 */
export async function subscribePublisher(config: Config, caller: Caller, organizationID: string | null, artifactID: string, now: string): Promise<Statement[]> {
  if (!(await subscriptionsEnabled(config))) return [];
  const setting = `CAST(${config.store.jsonValue("settings", "auto_subscribe", "text")} AS TEXT)`;
  return [
    statement(
      `INSERT INTO subscriptions (principal_id, resource_type, resource_id, created_at) SELECT ?, 'artifact', ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM organizations WHERE id = ? AND ${setting} IN ('0', 'false'))
       ON CONFLICT (principal_id, resource_type, resource_id) DO NOTHING`,
      [caller.principal.id, artifactID, now, organizationID]
    )
  ];
}

/** Whether `principalID` subscribes to the resource, for a page's Watch button; null before migration 0015. */
export async function subscriptionOf(config: Config, principalID: string, type: MarkedType, id: string): Promise<boolean | null> {
  if (!(await subscriptionsEnabled(config))) return null;
  const row = await config.store.first("SELECT 1 AS held FROM subscriptions WHERE principal_id = ? AND resource_type = ? AND resource_id = ?", [principalID, type, id]);
  return row !== null;
}

/**
 * True where `principalID` subscribes to the artifact whose id is in `column`, or to the project it is filed in
 * (`projectColumn`) or one above it. WHY: IN, not a correlated EXISTS, so the listing starts from the caller's
 * subscriptions instead of scanning every artifact.
 */
export function watchedSQL(column: string, projectColumn: string, principalID: string): { sql: string; values: Value[] } {
  const projects = subtreeIDs("SELECT resource_id, 1 FROM subscriptions WHERE principal_id = ? AND resource_type = 'project'");
  return {
    sql: `(${column} IN (SELECT resource_id FROM subscriptions WHERE principal_id = ? AND resource_type = 'artifact') OR ${projectColumn} IN (${projects}))`,
    values: [principalID, principalID]
  };
}
