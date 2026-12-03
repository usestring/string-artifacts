import { authorizeArtifact, getLiveArtifact, type Through } from "./artifacts";
import { eventStatement } from "./events";
import { EMAIL, type Caller } from "./auth";
import type { Config } from "./config";
import { hmacSign, randomID } from "./crypto_helpers";
import { badRequest, forbidden, notFound, tooManyRequests } from "./errors";
import { CARD_FETCHERS } from "./previews";
import { abuseControlsMigrated } from "./quotas";
import { statement } from "./store/store";

export const NO_INDEX = "noindex, nofollow";

/**
 * Nothing is indexed: every crawler is refused on both hosts, and every page says noindex. On the app host the
 * fetchers that make link cards may read a page's address, a share link, its picture and oEmbed, which show nothing
 * of a page that does not open for anyone. Any agent may read its llms.txt there, as fetch tools that obey robots.txt
 * would otherwise refuse the one file written for them.
 */
export function robotsTxt(host: "app" | "content"): Response {
  const cards = CARD_FETCHERS.map((agent) => `User-agent: ${agent}\n`).join("") + "Allow: /a/\nAllow: /s/\nAllow: /oembed\nAllow: /thumbnails/\nDisallow: /\n\n";
  return new Response(`${host === "app" ? cards : ""}User-agent: *\n${host === "app" ? "Allow: /llms.txt\n" : ""}Disallow: /\n`, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=86400" }
  });
}

const MAX_REASON = 2000;
const MAX_TAKEDOWN_REASON = 500;

/** Keyed, so the stored hash of an address cannot be reversed by hashing every IPv4 address. */
export async function addressHash(config: Config, request: Request): Promise<string> {
  return hmacSign(config.signingKey, `address:${request.headers.get("cf-connecting-ip") ?? "unknown"}`);
}

export type ReportInput = { reason: string; email: string };

/** The hash of the reporter's address, once their network is within the reports a minute it may send. */
export async function reporterAddress(config: Config, request: Request): Promise<string> {
  const ipHash = await addressHash(config, request);
  if (!(await config.rateLimits.abuse_reports.limit(ipHash))) throw tooManyRequests("Too many reports from your network; wait a minute and try again");
  return ipHash;
}

/** A report's reason and email, trimmed, once they fit; an empty email is null. */
export function checkedReport(input: ReportInput): { reason: string; email: string | null } {
  const reason = input.reason.trim();
  const email = input.email.trim().toLowerCase();
  if (!reason || reason.length > MAX_REASON) throw badRequest(`Say what is wrong with this page in up to ${MAX_REASON} characters`);
  if (email && (email.length > 254 || !EMAIL.test(email))) throw badRequest("That email address does not look right; leave it empty to report without one");
  return { reason, email: email || null };
}

/** Anyone who can open the artifact can report it, signed in or not, and so can someone it opened for `through` its share link. */
export async function createReport(config: Config, request: Request, caller: Caller | null, artifactID: string, input: ReportInput, through?: Through): Promise<void> {
  if (!(await abuseControlsMigrated(config))) throw notFound();
  const ipHash = await reporterAddress(config, request);
  await authorizeArtifact(config, caller, "read", artifactID, { through });
  const { reason, email } = checkedReport(input);
  await config.store.run("INSERT INTO abuse_reports (id, artifact_id, reason, reporter_email, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
    randomID("rep"),
    artifactID,
    reason,
    email,
    ipHash,
    new Date().toISOString()
  ]);
}

export type OpenReport = {
  id: string;
  artifact_id: string;
  reason: string;
  reporter_email: string | null;
  created_at: string;
  title: string;
  visibility: string;
  owner: string;
  taken_down_at: string | null;
};

export async function listOpenReports(config: Config): Promise<OpenReport[]> {
  return config.store.query<OpenReport>(
    `SELECT r.id, r.artifact_id, r.reason, r.reporter_email, r.created_at, a.title, a.visibility, COALESCE(o.email, o.name) AS owner, a.taken_down_at
     FROM abuse_reports r JOIN artifacts a ON a.id = r.artifact_id JOIN principals o ON o.id = a.owner_id
     WHERE r.handled_at IS NULL AND a.deleted_at IS NULL ORDER BY r.created_at DESC LIMIT 100`
  );
}

export async function dismissReport(config: Config, caller: Caller, reportID: string): Promise<void> {
  assertAdmin(caller);
  await config.store.run("UPDATE abuse_reports SET handled_at = ?, handled_by = ?, outcome = 'dismissed' WHERE id = ? AND handled_at IS NULL", [
    new Date().toISOString(),
    caller.principal.id,
    reportID
  ]);
}

export type TakenDown = { id: string; title: string; owner: string; taken_down_at: string; takedown_reason: string | null };

export async function listTakenDown(config: Config): Promise<TakenDown[]> {
  return config.store.query<TakenDown>(
    `SELECT a.id, a.title, COALESCE(o.email, o.name) AS owner, a.taken_down_at, a.takedown_reason
     FROM artifacts a JOIN principals o ON o.id = a.owner_id
     WHERE a.taken_down_at IS NOT NULL AND a.deleted_at IS NULL ORDER BY a.taken_down_at DESC LIMIT 100`
  );
}

/** `doing` names what only admins do, for the refusal. */
export function assertAdmin(caller: Caller, doing = "take artifacts down"): void {
  if (!caller.isAdmin) throw forbidden(`Only admins, from a browser session, ${doing}`);
}

async function assertCanModerate(config: Config, caller: Caller, artifactID: string): Promise<void> {
  assertAdmin(caller);
  if (!(await abuseControlsMigrated(config))) throw badRequest("Takedowns start once migration 0008_abuse.sql is applied");
  if (!(await getLiveArtifact(config, artifactID))) throw notFound();
}

/** Closes the artifact's open reports as taken down, so the admin page stops listing them. */
export async function takeDown(config: Config, caller: Caller, artifactID: string, reason: string): Promise<void> {
  await assertCanModerate(config, caller, artifactID);
  const trimmed = reason.trim();
  if (!trimmed || trimmed.length > MAX_TAKEDOWN_REASON) throw badRequest(`Give the owner a reason of up to ${MAX_TAKEDOWN_REASON} characters`);
  const now = new Date().toISOString();
  await config.store.batch([
    statement("UPDATE artifacts SET taken_down_at = ?, takedown_reason = ? WHERE id = ?", [now, trimmed, artifactID]),
    statement("UPDATE abuse_reports SET handled_at = ?, handled_by = ?, outcome = 'taken_down' WHERE artifact_id = ? AND handled_at IS NULL", [
      now,
      caller.principal.id,
      artifactID
    ]),
    eventStatement(caller, "artifact.takedown", artifactID, { reason: trimmed }, now)
  ]);
}

export async function reinstate(config: Config, caller: Caller, artifactID: string): Promise<void> {
  await assertCanModerate(config, caller, artifactID);
  const now = new Date().toISOString();
  await config.store.batch([
    statement("UPDATE artifacts SET taken_down_at = NULL, takedown_reason = NULL WHERE id = ?", [artifactID]),
    eventStatement(caller, "artifact.reinstate", artifactID, {}, now)
  ]);
}
