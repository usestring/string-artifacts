import { PURGE_VIEWS } from "./analytics";
import type { Config } from "./config";
import { NOTIFY } from "./notifications";
import { PRUNE_DEVICE_CODES } from "./oauth/device";
import { PRUNE_OAUTH } from "./oauth/tokens";
import { EXPORTS } from "./org_export";
import { IMPORTS } from "./org_import";
import { PURGE_PAGE_ERRORS } from "./page_errors";
import { PURGE_TRASH } from "./purge";
import { INDEX_TEXT } from "./search";
import { RENDER_THUMBNAILS } from "./thumbnails";
import { PURGE_UNCLAIMED } from "./unclaimed";
import { FLUSH_VIEWS } from "./views";
import { DELIVER_WEBHOOKS } from "./webhooks/deliver";

/**
 * One kind of background work. It gets `now` as its clock and stops starting new units of work once
 * `deadline` (epoch milliseconds) passes, so it cannot starve the jobs after it.
 */
export type Job = {
  name: string;
  budgetMs: number;
  run(config: Config, now: Date, deadline: number): Promise<Record<string, unknown>>;
};

// WHY: webhooks and notifications first, since they are what runs every minute for; the others are upkeep, and
// pictures last, as the slowest.
const JOBS: Job[] = [DELIVER_WEBHOOKS, NOTIFY, PURGE_TRASH, PURGE_UNCLAIMED, INDEX_TEXT, PRUNE_OAUTH, PRUNE_DEVICE_CODES, EXPORTS, IMPORTS, FLUSH_VIEWS, PURGE_VIEWS, PURGE_PAGE_ERRORS, RENDER_THUMBNAILS];

/**
 * The background work the Cron Trigger in wrangler.jsonc runs every minute; a server runtime calls
 * the same function on a timer. Jobs run one after another, each within its own time budget,
 * and one that fails is logged without stopping the rest.
 */
export async function runJobs(config: Config, now: Date, jobs: Job[] = JOBS): Promise<Record<string, Record<string, unknown>>> {
  const results: Record<string, Record<string, unknown>> = {};
  for (const job of jobs) {
    const started = Date.now();
    try {
      results[job.name] = await job.run(config, now, started + job.budgetMs);
      console.log(JSON.stringify({ message: "job finished", job: job.name, ms: Date.now() - started, ...results[job.name] }));
    } catch (error) {
      const message = error instanceof Error ? error.stack ?? error.message : String(error);
      results[job.name] = { error: message };
      console.error(JSON.stringify({ message: "job failed", job: job.name, error: message }));
    }
  }
  return results;
}
