import type { Job } from "./jobs";
import { insertRows, statement, type Store } from "./store/store";
import { DAY_MS } from "./time";

export function recordsViews(store: Store): Promise<boolean> {
  return store.hasTable("views");
}

export const ANALYTICS_NOT_ENABLED = "Analytics are not enabled yet: this server's database is waiting for migration 0018_views.sql";

/** Where the last `days` days in UTC start, today included, as the pages count them. */
export const daysSince = (days: number, now = Date.now()) => new Date(Math.floor(now / DAY_MS) * DAY_MS - (days - 1) * DAY_MS).toISOString();

/** The days a gallery row's views and the Most viewed order count, as the Analytics menus do. */
export const LISTED_DAYS = 30;

/** The most a view's beacon can add up to: the 24 hours its view token lasts, and a generous number of clicks. */
export const MAX_DURATION_MS = 24 * 3600 * 1000;
export const MAX_CLICKS = 100_000;
export const MAX_LINKS = 50;

export type LinkClick = { href: string; text: string; count: number };

/** What a page's beacon adds to its view: time visible, clicks, and the links clicked to other hosts. */
export type Beacon = { durationMs: number; clicks: number; links: { href: string; text: string }[] };

const VIEW_COLUMNS = ["id", "artifact_id", "version", "viewer_id", "anon_hash", "at", "referrer_host", "ua_family"] as const;

/** One page view, as the views table holds it once written. */
export type ViewRow = {
  id: string;
  artifact_id: string;
  version: number;
  viewer_id: string | null;
  anon_hash: string | null;
  at: string;
  referrer_host: string | null;
  ua_family: string;
};

/** A beacon for a view, and how often it was tried while its view was not written yet. */
export type BeaconWrite = { viewID: string; artifactID: string; beacon: Beacon; tries?: number };
export type ViewWrite = { view: ViewRow } | BeaconWrite;

/**
 * Where views and beacons wait on their way to the views table, so recording one never holds up a page: written
 * as they come, together in batches from one process, or through a Redis list that every replica drains.
 */
export interface ViewQueue {
  /** Takes a view or a beacon; settles once it is written or given up on, and never rejects, for waitUntil. */
  add(write: ViewWrite): Promise<void>;
  /** Writes what is waiting now; how many it took. */
  flush(): Promise<number>;
}

/** A beacon whose view is not written yet is tried this many times more, a second apart. */
export const BEACON_RETRIES = 2;
export const RETRY_MS = 1_000;

/** Waiting writes past this many are dropped, so a database that stays down cannot fill the memory. */
const MAX_WAITING = 10_000;

/** `recorded` with `clicked` counted in: one entry per address, at most MAX_LINKS of them. */
export function mergeLinks(recorded: LinkClick[], clicked: Beacon["links"]): LinkClick[] {
  const merged = recorded.map((link) => ({ ...link }));
  for (const link of clicked) {
    const known = merged.find((entry) => entry.href === link.href);
    if (known) known.count = Math.min(known.count + 1, MAX_CLICKS);
    else if (merged.length < MAX_LINKS) merged.push({ ...link, count: 1 });
  }
  return merged;
}

const ADD = `duration_ms = CASE WHEN COALESCE(duration_ms, 0) + ? > ${MAX_DURATION_MS} THEN ${MAX_DURATION_MS} ELSE COALESCE(duration_ms, 0) + ? END,
  clicks = CASE WHEN clicks + ? > ${MAX_CLICKS} THEN ${MAX_CLICKS} ELSE clicks + ? END`;

const added = (beacon: Beacon) => [beacon.durationMs, beacon.durationMs, beacon.clicks, beacon.clicks];

/** The beacons of each view added together, their links in the order they came; every field stays within its cap. */
function combined(writes: BeaconWrite[]): BeaconWrite[] {
  const byView = new Map<string, BeaconWrite>();
  for (const write of writes) {
    const key = `${write.artifactID}/${write.viewID}`;
    const seen = byView.get(key);
    if (!seen) {
      byView.set(key, write);
      continue;
    }
    const beacon = {
      durationMs: Math.min(seen.beacon.durationMs + write.beacon.durationMs, MAX_DURATION_MS),
      clicks: Math.min(seen.beacon.clicks + write.beacon.clicks, MAX_CLICKS),
      links: [...seen.beacon.links, ...write.beacon.links]
    };
    byView.set(key, { ...seen, beacon, tries: Math.max(seen.tries ?? 0, write.tries ?? 0) });
  }
  return [...byView.values()];
}

/**
 * Adds a beacon's links to its view. They are merged in code, so the write applies only to the links it read and is
 * tried again when another write got in first. False when the view is not written yet.
 */
async function addWithLinks(store: Store, { viewID, artifactID, beacon }: BeaconWrite): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await store.first<{ link_clicks: string | null }>("SELECT link_clicks FROM views WHERE id = ? AND artifact_id = ?", [
      viewID,
      artifactID
    ]);
    if (!row) return false;
    const links = mergeLinks(row.link_clicks ? (JSON.parse(row.link_clicks) as LinkClick[]) : [], beacon.links);
    const { changes } = await store.run(
      `UPDATE views SET ${ADD}, link_clicks = ? WHERE id = ? AND artifact_id = ? AND COALESCE(link_clicks, '') = ?`,
      [...added(beacon), JSON.stringify(links), viewID, artifactID, row.link_clicks ?? ""]
    );
    if (changes > 0) return true;
  }
  console.error(JSON.stringify({ message: "beacon not recorded: its view kept changing", view_id: viewID }));
  return true;
}

/**
 * Writes views and beacons: the views first, so a beacon for one in the same batch finds it, and each view once,
 * however often it comes. Returns the beacons whose view is not written yet.
 */
export async function writeViews(store: Store, writes: ViewWrite[]): Promise<BeaconWrite[]> {
  const rows = writes.flatMap((write) => ("view" in write ? [VIEW_COLUMNS.map((column) => write.view[column])] : []));
  if (rows.length > 0) await store.batch(insertRows("views", VIEW_COLUMNS, rows, " ON CONFLICT (id) DO NOTHING"));
  const beacons = combined(writes.filter((write): write is BeaconWrite => !("view" in write)));
  const unmatched: BeaconWrite[] = [];
  const counts = beacons.filter((write) => write.beacon.links.length === 0);
  if (counts.length > 0) {
    const results = await store.batch(
      counts.map((write) =>
        statement(`UPDATE views SET ${ADD} WHERE id = ? AND artifact_id = ?`, [...added(write.beacon), write.viewID, write.artifactID])
      )
    );
    results.forEach((result, index) => result.changes === 0 && unmatched.push(counts[index]));
  }
  for (const write of beacons.filter((write) => write.beacon.links.length > 0))
    if (!(await addWithLinks(store, write))) unmatched.push(write);
  return unmatched;
}

/** The beacons in `unmatched` that may be tried again, each counted as one more try. */
export const retryable = (unmatched: BeaconWrite[]): BeaconWrite[] =>
  unmatched.filter((write) => (write.tries ?? 0) < BEACON_RETRIES).map((write) => ({ ...write, tries: (write.tries ?? 0) + 1 }));

/** A failed write costs only analytics, so it is logged and the pages go on. */
export function viewsNotWritten(count: number, error: unknown): void {
  console.error(JSON.stringify({ message: "views not recorded", count, error: error instanceof Error ? error.message : String(error) }));
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Writes each view and beacon as it comes: CACHE_DRIVER=none. */
export class DirectViews implements ViewQueue {
  constructor(private readonly store: Store) {}

  async add(write: ViewWrite): Promise<void> {
    try {
      await writeViews(this.store, [write]);
    } catch (error) {
      viewsNotWritten(1, error);
    }
  }

  async flush(): Promise<number> {
    return 0;
  }
}

/**
 * Holds the views and beacons that arrive within `windowMs` and writes them together, so a busy server writes a batch
 * where it would write a row per page view. A Worker waits no window, so a write leaves the response's way and joins
 * whatever else its isolate has waiting.
 */
export class BufferedViews implements ViewQueue {
  private waiting: ViewWrite[] = [];
  private written: Promise<number> | null = null;

  constructor(
    private readonly store: Store,
    private readonly windowMs: number
  ) {}

  add(write: ViewWrite): Promise<void> {
    if (this.waiting.length >= MAX_WAITING) {
      viewsNotWritten(1, new Error(`${MAX_WAITING} writes are already waiting`));
      return Promise.resolve();
    }
    this.waiting.push(write);
    this.written ??= sleep(this.windowMs).then(() => {
      this.written = null;
      return this.flush();
    });
    return this.written.then(() => {});
  }

  async flush(): Promise<number> {
    let writes = this.waiting.splice(0);
    const taken = writes.length;
    while (writes.length > 0) {
      try {
        writes = retryable(await writeViews(this.store, writes));
      } catch (error) {
        viewsNotWritten(writes.length, error);
        break;
      }
      // WHY: a beacon can come before its view is written, when another isolate or replica took the view.
      if (writes.length > 0) await sleep(RETRY_MS);
    }
    return taken;
  }
}

/** Writes what waits in the view queue: beacons to try again, and what a replica queued in Redis and did not drain. */
export const FLUSH_VIEWS: Job = { name: "flush-views", budgetMs: 30_000, run: async (config) => ({ written: await config.views.flush() }) };
