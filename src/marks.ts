import type { Caller } from "./auth";
import type { Config } from "./config";
import { oneOf } from "./errors";
import { eventStatement } from "./events";
import { statement } from "./store/store";

/** What a person or agent stars or subscribes to, for itself alone: an artifact or a project. */
export const MARKED_TYPES = ["artifact", "project"] as const;
export type MarkedType = (typeof MARKED_TYPES)[number];

export const parseMarkedType = (value: unknown): MarkedType => oneOf(MARKED_TYPES, value, "resource_type");

/** A table of such marks, one row per principal and resource, and the verbs of the events a change records. */
export type Marks = { table: "favorites" | "subscriptions"; on: string; off: string };

/**
 * Marks or unmarks a resource for the caller; doing it again changes nothing and records nothing, since the event's
 * guard runs before the write, as deleting's does, and reads whether the mark is there.
 */
export async function writeMark(config: Config, caller: Caller, marks: Marks, type: MarkedType, id: string, on: boolean): Promise<void> {
  const now = new Date().toISOString();
  const key = [caller.principal.id, type, id];
  const held = `EXISTS (SELECT 1 FROM ${marks.table} WHERE principal_id = ? AND resource_type = ? AND resource_id = ?)`;
  await config.store.batch([
    eventStatement(caller, `${type}.${on ? marks.on : marks.off}`, type === "artifact" ? id : null, type === "project" ? { project_id: id } : {}, now, {
      sql: on ? `NOT ${held}` : held,
      values: key
    }),
    on
      ? statement(
          `INSERT INTO ${marks.table} (principal_id, resource_type, resource_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (principal_id, resource_type, resource_id) DO NOTHING`,
          [...key, now]
        )
      : statement(`DELETE FROM ${marks.table} WHERE principal_id = ? AND resource_type = ? AND resource_id = ?`, key)
  ]);
}
