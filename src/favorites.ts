import type { Caller } from "./auth";
import type { Config } from "./config";
import { notEnabled } from "./errors";
import { writeMark, type MarkedType } from "./marks";
import type { Value } from "./store/store";

export function favoritesEnabled(config: Config): Promise<boolean> {
  return config.store.hasTable("favorites");
}

export async function assertFavoritesEnabled(config: Config): Promise<void> {
  if (!(await favoritesEnabled(config))) {
    throw notEnabled("Favorites are not enabled yet: this server's database is waiting for migration 0012_favorites.sql");
  }
}

/**
 * True where `principalID` starred the `type` whose id is in `column`. WHY: IN, not a correlated EXISTS,
 * so a favorites listing starts from the caller's stars instead of scanning every artifact.
 */
export function starredSQL(type: MarkedType, column: string, principalID: string): { sql: string; values: Value[] } {
  return {
    sql: `${column} IN (SELECT f.resource_id FROM favorites f WHERE f.principal_id = ? AND f.resource_type = '${type}')`,
    values: [principalID]
  };
}

/** The `favorite` column for a select, when there is a viewer and the table exists. */
export async function starColumn(config: Config, type: MarkedType, column: string, viewerID: string | null): Promise<{ sql: string; values: Value[] } | null> {
  if (viewerID === null || !(await favoritesEnabled(config))) return null;
  const starred = starredSQL(type, column, viewerID);
  return { sql: `${starred.sql} AS favorite`, values: starred.values };
}

export type FavoriteState = { resource_type: MarkedType; resource_id: string; favorite: boolean };

/** Stars or unstars a resource for the caller, who was authorized for it. */
export async function writeFavorite(config: Config, caller: Caller, type: MarkedType, id: string, favorite: boolean): Promise<FavoriteState> {
  await writeMark(config, caller, { table: "favorites", on: "favorite", off: "unfavorite" }, type, id, favorite);
  return { resource_type: type, resource_id: id, favorite };
}
