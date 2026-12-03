import { accessTo, heldGrants, refuse } from "./access";
import { artifactResource, getLiveArtifacts } from "./artifacts";
import { viewerOf, type Caller } from "./auth";
import type { Config } from "./config";
import { badRequest, conflict, notFound } from "./errors";
import { eventStatement } from "./events";
import { AGENT_LIVE_KEYS, getPrincipal, mintAgentKey, mintKey, type NewKey, type Principal } from "./identity";
import { getLiveProjects, projectResource } from "./projects";
import { CONTROL } from "./provenance";
import { assertRestrictionsEnabled, type KeyLimits } from "./restrictions";
import { assertReviewsEnabled } from "./reviews";
import { statement, type Statement } from "./store/store";

/** The most projects, and artifacts, one key may be limited to. */
export const MAX_KEY_PROJECTS = 25;
export const MAX_KEY_ARTIFACTS = 25;

const MAX_KEY_NAME = 100;

/** A key's name, trimmed: 1 to MAX_KEY_NAME characters, with no control characters. */
export function keyName(value: string): string {
  const name = value.trim();
  if (!name || name.length > MAX_KEY_NAME || CONTROL.test(name)) throw badRequest(`A key's name is 1 to ${MAX_KEY_NAME} characters, with no control characters`);
  return name;
}

/** Whose a key is: anyone, or an agent known only by its id, since an agent's events name it and nothing else. */
export type KeyHolder = Principal | { id: string; kind: "agent" };

/**
 * The event of a key made or revoked, written only once the write it records has happened. It is about the
 * key's holder, in the organization the key acts in: an agent's own, or the one its person or service acts in.
 */
export function keyEvent(
  config: Config,
  caller: Caller,
  action: "key.create" | "key.revoke",
  key: { id: string; name: string },
  holder: KeyHolder,
  now: string,
  detail: Record<string, unknown> = {}
): Statement {
  const about = holder.kind === "agent" ? { agent_id: holder.id } : { principal_id: holder.id, organization_id: viewerOf(config, holder, holder.organization_id).organizationID };
  const done =
    action === "key.create"
      ? { sql: "EXISTS (SELECT 1 FROM api_keys WHERE id = ?)", values: [key.id] }
      : { sql: "EXISTS (SELECT 1 FROM api_keys WHERE id = ? AND revoked_at = ?)", values: [key.id, now] };
  return eventStatement(caller, action, null, { api_key_id: key.id, name: key.name, ...about, ...detail }, now, done);
}

/**
 * The limits to mint a key with, checked before anything is written. A key that acts as its maker may be
 * limited to folders and artifacts they can see; any other key leaves both out, since its holder's roles are its limit.
 */
export async function keyLimitsFor(config: Config, caller: Caller, limits: KeyLimits | undefined, actsAsMaker: boolean): Promise<KeyLimits | undefined> {
  if (!limits) return undefined;
  await assertRestrictionsEnabled(config.store);
  if (limits.review) await assertReviewsEnabled(config);
  if (!actsAsMaker) return { ...limits, projects: null, ...(limits.artifacts === undefined ? {} : { artifacts: null }) };
  if (!limits.projects && !limits.artifacts) return { ...limits, projects: null };
  const asked = { projects: limits.projects ?? [], artifacts: limits.artifacts ?? [] };
  const [projects, artifacts, grants] = await Promise.all([getLiveProjects(config, asked.projects), getLiveArtifacts(config, asked.artifacts), heldGrants(config, caller)]);
  const seen = new Set(projects.filter((project) => accessTo(caller, projectResource(project), grants)).map((project) => project.id));
  const unseen = asked.projects.filter((id) => !seen.has(id));
  if (unseen.length > 0) await refuse(config, caller, "key.create", notFound("project"), { projects: unseen });
  const opened = new Set(artifacts.filter((artifact) => accessTo(caller, artifactResource(artifact), grants)).map((artifact) => artifact.id));
  const unopened = asked.artifacts.filter((id) => !opened.has(id));
  if (unopened.length > 0) await refuse(config, caller, "key.create", notFound("artifact"), { artifacts: unopened });
  return { ...limits, projects: limits.projects ?? null };
}

/** What a new key may do, as its key.create event records it: its scope, and its restrictions when it has any. */
const keyDetail = (key: NewKey) => ({ scope: key.scope, ...(key.limits ? { restrictions: key.limits } : {}) });

/** mintKey, recording the key's creation in the same write. */
export function mintRecordedKey(config: Config, caller: Caller, holder: Principal, key: NewKey, now: string): Promise<{ id: string; secret: string }> {
  const detail = { ...keyDetail(key), ...(key.canActAs ? { can_act_as: true } : {}) };
  return mintKey(config.store, key, now, (id) => [keyEvent(config, caller, "key.create", { id, name: key.name }, holder, now, detail)]);
}

/** A key for `agent`, recorded in the same write: refused while the agent is disabled or holds AGENT_LIVE_KEYS live keys. */
export async function mintKeyForAgent(
  config: Config,
  caller: Caller,
  agent: Pick<Principal, "id" | "name" | "disabled_at">,
  key: Omit<NewKey, "principalID">,
  now: string
): Promise<{ id: string; secret: string }> {
  if (agent.disabled_at) throw badRequest(`"${agent.name}" is disabled; make a new agent instead`);
  const recorded = { ...key, principalID: agent.id };
  const minted = await mintAgentKey(config.store, recorded, now, (id) => [keyEvent(config, caller, "key.create", { id, name: key.name }, { id: agent.id, kind: "agent" }, now, keyDetail(recorded))]);
  if (!minted) throw conflict(`"${agent.name}" already holds ${AGENT_LIVE_KEYS} live keys; revoke one first`);
  return minted;
}

/** The writes that revoke a live key and record it. */
export function revokeKeyStatements(
  config: Config,
  caller: Caller,
  key: { id: string; name: string },
  holder: KeyHolder,
  now: string,
  detail: Record<string, unknown> = {}
): Statement[] {
  return [statement("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [now, key.id]), keyEvent(config, caller, "key.revoke", key, holder, now, detail)];
}

/** Revokes a live key, only one `holderID` holds unless that is null (an admin revoking anyone's), and records it; false when there was none. */
export async function revokeKey(config: Config, caller: Caller, keyID: string, holderID: string | null): Promise<boolean> {
  const key = await config.store.first<{ id: string; name: string; principal_id: string }>(
    `SELECT id, name, principal_id FROM api_keys WHERE id = ? AND revoked_at IS NULL${holderID === null ? "" : " AND principal_id = ?"}`,
    holderID === null ? [keyID] : [keyID, holderID]
  );
  const holder = key && (await getPrincipal(config.store, key.principal_id));
  if (!key || !holder) return false;
  await config.store.batch(revokeKeyStatements(config, caller, key, holder, new Date().toISOString()));
  return true;
}
